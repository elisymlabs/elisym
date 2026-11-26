// cspell:ignore EtWTRABZaYq6iMfeYKouRu166VU2xqa1 4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU
import {
  KIND_CATALOG_AUTH,
  KIND_CONFIG,
  KIND_CONFIG_DELEGATION,
  buildConfigDelegation,
  buildConfigEvent,
} from '@elisym/askr';
import {
  buildProductEvent,
  buildStoreAuthEvent,
  buildStoreRevocationEvent,
} from '@elisym/commerce';
import type { NostrEvent } from 'nostr-tools';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { describe, expect, it } from 'vitest';
import { buildStoreCatalog, keyFilters, ownerFilters } from '../src/worker/catalog';
import { NOW, ORIGIN, type SyntheticStore, syntheticStore } from './fixtures';

const STORE_AUTH_KIND = 30490;

function storeAuthOf(store: SyntheticStore): NostrEvent {
  return finalizeEvent(
    {
      kind: STORE_AUTH_KIND,
      created_at: NOW - 100,
      tags: [
        ['d', store.catalogKey],
        ['p', store.catalogKey],
        ['mode', 'hosted'],
      ],
      content: '',
    },
    store.ownerSecret,
  );
}

function withPaycoreSource(store: SyntheticStore): NostrEvent[] {
  return store.events.map((event) =>
    event.kind === KIND_CONFIG
      ? finalizeEvent(
          {
            kind: event.kind,
            created_at: event.created_at,
            tags: event.tags.map((tag) => (tag[0] === 'source' ? ['source', 'paycore'] : tag)),
            content: event.content,
          },
          store.ownerSecret,
        )
      : event,
  );
}

describe('a PayCore store as a catalog source on the server', () => {
  it("asks the relay for the owner's 30490s with the rest of the authority, the keys' never", () => {
    const store = syntheticStore();
    expect(ownerFilters(store.owner)).toEqual([
      {
        kinds: [KIND_CONFIG, KIND_CATALOG_AUTH, STORE_AUTH_KIND, 5, KIND_CONFIG_DELEGATION, 10133],
        authors: [store.owner],
      },
    ]);
    const keyKinds = keyFilters(new Set([store.catalogKey]), store.catalogKey).flatMap(
      (filter) => filter.kinds ?? [],
    );
    expect(keyKinds).not.toContain(STORE_AUTH_KIND);
  });

  it('a config naming a paycore source builds no catalog, without throwing', () => {
    const store = syntheticStore();
    const events = [...withPaycoreSource(store), storeAuthOf(store)];
    expect(() => buildStoreCatalog(events, store.owner, store.assistantSecret, NOW)).not.toThrow();
    expect(buildStoreCatalog(events, store.owner, store.assistantSecret, NOW)).toBeUndefined();
    expect(
      buildStoreCatalog(store.events, store.owner, store.assistantSecret, NOW)?.items.size,
    ).toBe(2);
  });

  it('a 30490 alone makes the key a writer of the owner catalog: its products, never its policies', () => {
    const store = syntheticStore();
    const events = [
      ...store.events.filter((event) => event.kind !== KIND_CATALOG_AUTH),
      storeAuthOf(store),
    ];
    const catalog = buildStoreCatalog(events, store.owner, store.assistantSecret, NOW);
    expect(catalog?.items.size).toBe(2);
    expect(catalog?.policies).toEqual([]);
  });

  it('a listing of the catalog key that carries payment terms is shown, payable in the owner coins only with an active 30490', () => {
    const store = syntheticStore();
    const paid = paidListingOf(store);
    const without = buildStoreCatalog(
      [...store.events, paid],
      store.owner,
      store.assistantSecret,
      NOW,
    );
    expect(without?.items.size).toBe(3);
    expect(without?.items.get('paid')?.payable).toBeUndefined();
    const noCoins = buildStoreCatalog(
      [...store.events, paid, storeAuthOf(store)],
      store.owner,
      store.assistantSecret,
      NOW,
    );
    expect(noCoins?.items.get('paid')?.payable).toBeUndefined();
    const withAuth = buildStoreCatalog(
      [...store.events, paid, storeAuthOf(store), paytoOf(store)],
      store.owner,
      store.assistantSecret,
      NOW,
    );
    expect(withAuth?.items.get('paid')?.payable?.network).toBe('devnet');
    // A listing without `accept` is paid in every coin of the owner's 10133 (owner catalog).
    const unpaid = [...(withAuth?.items.values() ?? [])].filter((item) => item.d !== 'paid');
    expect(unpaid.length).toBe(2);
    expect(unpaid.every((item) => item.payable?.network === 'devnet')).toBe(true);
  });

  it('a 30490 that expires later gives Buy now', () => {
    const store = syntheticStore();
    const later = finalizeEvent(
      buildStoreAuthEvent({
        storePubkey: store.catalogKey,
        mode: 'hosted',
        createdAt: NOW - 50,
        expiresAt: NOW + 100,
      }),
      store.ownerSecret,
    );
    const catalog = buildStoreCatalog(
      [...store.events, paidListingOf(store), later, paytoOf(store)],
      store.owner,
      store.assistantSecret,
      NOW,
    );
    expect(catalog?.items.get('paid')?.payable?.network).toBe('devnet');
  });

  it('a 30490 revocation, deletion or expiry removes Buy, never the product', () => {
    const store = syntheticStore();
    const base = [...store.events, paidListingOf(store), storeAuthOf(store)];
    const revocation = finalizeEvent(
      buildStoreRevocationEvent(store.catalogKey, NOW - 10),
      store.ownerSecret,
    );
    const deletion = finalizeEvent(
      {
        kind: 5,
        created_at: NOW - 10,
        tags: [['a', `${STORE_AUTH_KIND}:${store.owner}:${store.catalogKey}`]],
        content: '',
      },
      store.ownerSecret,
    );
    for (const ending of [revocation, deletion]) {
      const catalog = buildStoreCatalog([...base, ending], store.owner, store.assistantSecret, NOW);
      expect(catalog?.items.get('paid')).toBeDefined();
      expect(catalog?.items.get('paid')?.payable).toBeUndefined();
    }
    const expired = finalizeEvent(
      buildStoreAuthEvent({
        storePubkey: store.catalogKey,
        mode: 'hosted',
        createdAt: NOW - 50,
        expiresAt: NOW - 1,
      }),
      store.ownerSecret,
    );
    const lapsed = buildStoreCatalog(
      [...store.events, paidListingOf(store), expired],
      store.owner,
      store.assistantSecret,
      NOW,
    );
    expect(lapsed?.items.get('paid')).toBeDefined();
    expect(lapsed?.items.get('paid')?.payable).toBeUndefined();
  });

  it("a config a delegate signed sells through the owner's 30490, never the delegate's", () => {
    const store = syntheticStore();
    const delegateSecret = generateSecretKey();
    const delegate = getPublicKey(delegateSecret);
    const delegated = [
      ...store.events,
      paidListingOf(store),
      paytoOf(store),
      finalizeEvent(
        buildConfigDelegation({ key: delegate, createdAt: NOW - 90 }),
        store.ownerSecret,
      ),
      finalizeEvent(
        buildConfigEvent(
          {
            assistant: store.assistant,
            origins: [ORIGIN],
            name: 'Delegated Shop',
            language: 'en',
            currency: 'USD',
            source: { kind: 'catalog' },
            catalogKey: store.catalogKey,
            private: { voice: 'v', instructions: 'from the delegate', notes: '' },
            createdAt: NOW - 10,
          },
          delegateSecret,
        ),
        delegateSecret,
      ),
    ];
    const owners = buildStoreCatalog(
      [...delegated, storeAuthOf(store)],
      store.owner,
      store.assistantSecret,
      NOW,
    );
    expect(owners?.config.name).toBe('Delegated Shop');
    expect(owners?.items.get('paid')?.payable?.network).toBe('devnet');
    const delegates = finalizeEvent(
      buildStoreAuthEvent({ storePubkey: store.catalogKey, mode: 'hosted', createdAt: NOW - 50 }),
      delegateSecret,
    );
    const notOwners = buildStoreCatalog(
      [...delegated, delegates],
      store.owner,
      store.assistantSecret,
      NOW,
    );
    expect(notOwners?.config.name).toBe('Delegated Shop');
    expect(notOwners?.items.has('paid')).toBe(true);
    expect(notOwners?.items.get('paid')?.payable).toBeUndefined();
  });

  it('a 30490 signed by someone else, or for another key, gives no Buy', () => {
    const store = syntheticStore();
    const stranger = generateSecretKey();
    const foreign = finalizeEvent(
      buildStoreAuthEvent({ storePubkey: store.catalogKey, mode: 'hosted', createdAt: NOW - 50 }),
      stranger,
    );
    const otherKey = finalizeEvent(
      buildStoreAuthEvent({
        storePubkey: getPublicKey(generateSecretKey()),
        mode: 'hosted',
        createdAt: NOW - 50,
      }),
      store.ownerSecret,
    );
    for (const auth of [foreign, otherKey]) {
      const catalog = buildStoreCatalog(
        [...store.events, paidListingOf(store), auth],
        store.owner,
        store.assistantSecret,
        NOW,
      );
      expect(catalog?.items.get('paid')?.payable).toBeUndefined();
    }
  });
});

function paidListingOf(store: SyntheticStore): NostrEvent {
  return finalizeEvent(
    buildProductEvent({
      d: 'paid',
      title: 'Paid',
      description: '',
      price: { amount: '5', currency: 'USD' },
      accept: [
        'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1/token:4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
      ],
      createdAt: NOW - 50,
    }),
    store.catalogSecret,
  );
}

/** The owner's payout list (10133) naming the devnet USDC coin: what a payable listing is paid in. */
function paytoOf(store: SyntheticStore): NostrEvent {
  return finalizeEvent(
    {
      kind: 10133,
      created_at: NOW - 100,
      tags: [
        [
          'accept',
          'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1/token:4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
        ],
      ],
      content: '',
    },
    store.ownerSecret,
  );
}
