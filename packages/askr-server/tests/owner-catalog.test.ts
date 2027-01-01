import { createHash } from 'node:crypto';
import { ASKR_RELAYS, MIRROR_RELAYS, buildConfigEvent, buildCatalogAuth } from '@elisym/askr';
import { buildStoreAuthEvent, decodeProductNaddr } from '@elisym/commerce';
import type { NostrEvent } from 'nostr-tools';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { describe, expect, it } from 'vitest';
import {
  OWNER_CATALOG_VECTORS,
  VECTOR_NOW,
  expectedCard,
} from '../../askr/tests/shared/owner-catalog-vectors';
import { mirrorRelaysFromEnv } from '../src/config';
import { isCatalogAuthority } from '../src/publisher';
import { buildStoreCatalog, listedAddress } from '../src/worker/catalog';
import { ORIGIN } from './fixtures';

/** The fixture keys, derived as `owner-catalog.gen.ts` derives them. */
function fixtureSecret(label: string): Uint8Array {
  return new Uint8Array(
    createHash('sha256').update(`elisym-owner-catalog-fixture:${label}`).digest(),
  );
}

const OWNER_SECRETS = ['owner', 'other-owner'].map((label) => fixtureSecret(label));
const K = getPublicKey(fixtureSecret('k'));

function ownerSecretOf(owner: string): Uint8Array {
  const secret = OWNER_SECRETS.find((candidate) => getPublicKey(candidate) === owner);
  if (secret === undefined) {
    throw new Error(`no fixture secret for ${owner}`);
  }
  return secret;
}

/** A store config (30496) of the vector's owner naming this assistant, its catalog key the preferred store. */
function configOf(owner: string, assistant: string, catalogKey: string): NostrEvent {
  const secret = ownerSecretOf(owner);
  return finalizeEvent(
    buildConfigEvent(
      {
        assistant,
        origins: [ORIGIN],
        name: 'Vector Shop',
        language: 'en',
        currency: 'USD',
        source: { kind: 'catalog' },
        catalogKey,
        createdAt: VECTOR_NOW - 5000,
      },
      secret,
    ),
    secret,
  );
}

function currencyOf(
  vector: (typeof OWNER_CATALOG_VECTORS)[number],
  id: string,
): string | undefined {
  return vector.events
    .find((event) => event.id === id)
    ?.tags.find((tag) => tag[0] === 'price')?.[2];
}

describe('buildStoreCatalog: the shared owner-catalog vectors', () => {
  it.each(OWNER_CATALOG_VECTORS.map((vector) => [vector.name, vector] as const))(
    '%s',
    (_name, vector) => {
      const assistantSecret = generateSecretKey();
      const events = [
        ...vector.events,
        configOf(vector.owner, getPublicKey(assistantSecret), vector.expect.preferredStore ?? K),
      ];
      const catalog = buildStoreCatalog(events, vector.owner, assistantSecret, VECTOR_NOW);
      expect(catalog).toBeDefined();
      if (!Array.isArray(vector.expect.writers)) {
        expect(catalog?.items.size).toBe(0);
        return;
      }
      const card = expectedCard(vector);
      if (card === undefined) {
        return;
      }
      const item = catalog?.items.get(vector.d);
      const listing = vector.expect.listing;
      // D4: a store indexes only its own currency's products.
      if (!card.shown || (listing && currencyOf(vector, listing.id) !== 'USD')) {
        expect(item).toBeUndefined();
        return;
      }
      expect(item?.author).toBe(card.author);
      if (card.payable !== undefined) {
        expect(item?.payable !== undefined).toBe(card.payable);
      }
      if (item?.payable !== undefined) {
        expect(decodeProductNaddr(item.payable.naddr)?.storePubkey).toBe(card.seller);
      }
      // Counted under the catalog's own address, named by a writer only (never a made-up key).
      expect(listedAddress(catalog, `30402:${card.author}:${vector.d}`)).toBe(item?.address);
      expect(
        listedAddress(catalog, `30402:${getPublicKey(generateSecretKey())}:${vector.d}`),
      ).toBeUndefined();
    },
  );
});

describe('listedAddress by writer and d', () => {
  it('takes a writer key for a listed d and answers the canonical address, nothing else', () => {
    const ownerSecret = generateSecretKey();
    const owner = getPublicKey(ownerSecret);
    const assistantSecret = generateSecretKey();
    const storeSecret = generateSecretKey();
    const store = getPublicKey(storeSecret);
    const events: NostrEvent[] = [
      finalizeEvent(
        buildStoreAuthEvent({ storePubkey: store, mode: 'self-host', createdAt: 100 }),
        ownerSecret,
      ),
      finalizeEvent(
        {
          kind: 30402,
          created_at: 200,
          tags: [
            ['d', 'mug'],
            ['title', 'Mug'],
            ['price', '5', 'USD'],
          ],
          content: '',
        },
        storeSecret,
      ),
    ];
    events.push(
      finalizeEvent(
        buildConfigEvent(
          {
            assistant: getPublicKey(assistantSecret),
            origins: [ORIGIN],
            name: 'Shop',
            language: 'en',
            currency: 'USD',
            source: { kind: 'catalog' },
            catalogKey: store,
            createdAt: 150,
          },
          ownerSecret,
        ),
        ownerSecret,
      ),
    );
    const catalog = buildStoreCatalog(events, owner, assistantSecret, 1000);
    expect(listedAddress(catalog, `30402:${store}:mug`)).toBe(`30402:${store}:mug`);
    // A key that writes nothing for this owner: the click is not counted at all.
    expect(
      listedAddress(catalog, `30402:${getPublicKey(generateSecretKey())}:mug`),
    ).toBeUndefined();
    expect(listedAddress(catalog, `30402:${owner}:mug`)).toBeUndefined();
    expect(listedAddress(catalog, `30402:${store}:cup`)).toBeUndefined();
    expect(listedAddress(catalog, `30401:${store}:mug`)).toBeUndefined();
    expect(listedAddress(catalog, 'not an address')).toBeUndefined();
    expect(listedAddress(undefined, `30402:${store}:mug`)).toBeUndefined();
  });
});

describe('mirror relays', () => {
  it('copies to the public offer relays only from the production Askr relay', () => {
    expect(mirrorRelaysFromEnv({}, ASKR_RELAYS[0] ?? '')).toEqual([...MIRROR_RELAYS]);
    expect(MIRROR_RELAYS.length).toBeGreaterThan(0);
    expect(mirrorRelaysFromEnv({}, 'ws://localhost:7777')).toEqual([]);
    expect(
      mirrorRelaysFromEnv(
        { ASKR_MIRROR_RELAYS: ' wss://a.example , wss://b.example,wss://a.example' },
        'ws://localhost:7777',
      ),
    ).toEqual(['wss://a.example', 'wss://b.example']);
    expect(mirrorRelaysFromEnv({ ASKR_MIRROR_RELAYS: '' }, ASKR_RELAYS[0] ?? '')).toEqual([]);
    expect(() => mirrorRelaysFromEnv({ ASKR_MIRROR_RELAYS: 'http://x' }, 'ws://l')).toThrow(/wss/);
  });

  it('tells the owner catalog authority from the rest of the stored events', () => {
    const ownerSecret = generateSecretKey();
    const owner = getPublicKey(ownerSecret);
    const key = getPublicKey(generateSecretKey());
    const sign = (template: Parameters<typeof finalizeEvent>[0]) =>
      finalizeEvent(template, ownerSecret);
    const deletion = (address: string) =>
      sign({ kind: 5, created_at: 1, tags: [['a', address]], content: '' });
    expect(isCatalogAuthority(sign(buildCatalogAuth({ key, mode: 'hosted' })))).toBe(true);
    expect(
      isCatalogAuthority(sign(buildStoreAuthEvent({ storePubkey: key, mode: 'self-host' }))),
    ).toBe(true);
    expect(isCatalogAuthority(deletion(`30497:${owner}:${key}`))).toBe(true);
    expect(isCatalogAuthority(deletion(`30490:${owner}:${key}`))).toBe(true);
    expect(isCatalogAuthority(deletion(`30496:${owner}:askr`))).toBe(false);
    expect(
      isCatalogAuthority(sign({ kind: 30496, created_at: 1, tags: [['d', 'askr']], content: '' })),
    ).toBe(false);
  });
});
