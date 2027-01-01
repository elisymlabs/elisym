import {
  KIND_CATALOG_AUTH,
  buildProductEvent,
  buildStoreAuthEvent,
  buildStoreProfileEvent,
} from '@elisym/commerce';
import { describe, expect, it } from 'vitest';
import { DEFAULT_RELAYS } from '../../src/buyer/constants';
import { isPageOrigin, isSnapshotStale, loadOffer, loadOfferForAgent } from '../../src/buyer/offer';
import type { RelayClient } from '../../src/buyer/relay-client';
import { D, MemoryRelays, NOW, T0, USDC_DEVNET_CAIP19, makeShop, nostrKey, sign } from './fixtures';

const PAGE = 'https://merchant.example';

describe('loadOffer', () => {
  it('prices the payouts it can pay and says what to confirm and what to show', async () => {
    const shop = makeShop();
    const client = new MemoryRelays(shop.events);
    const loaded = await loadOffer(shop.naddr, {
      client,
      pageOrigin: PAGE,
      families: ['solana'],
      now: NOW,
    });
    if (!loaded.ok) {
      throw new Error(loaded.message);
    }
    expect(loaded.productAddress).toBe(`30402:${shop.store.pubkey}:course-101`);
    expect(loaded.payouts).toHaveLength(1);
    expect(loaded.payouts[0]?.amount).toBe(49_000_000n);
    expect(loaded.payouts[0]?.target.address).toBe(shop.payout);
    expect(loaded.confirm).toEqual([]);
    expect(loaded.notices).toEqual(
      expect.arrayContaining(['owner_unpinned', 'origin_unverifiable', 'payout_unsigned']),
    );
    expect(loaded.snapshotAt).toBe(NOW);
  });

  it('reads from the default relays plus the usable naddr hints', async () => {
    const shop = makeShop({ hints: ['wss://hint.example.com', 'ws://plain.example.com'] });
    const client = new MemoryRelays(shop.events);
    const loaded = await loadOffer(shop.naddr, {
      client,
      pageOrigin: PAGE,
      families: ['solana'],
      now: NOW,
    });
    expect(loaded.ok).toBe(true);
    const expected = [...DEFAULT_RELAYS, 'wss://hint.example.com'];
    expect(client.queried.length).toBeGreaterThan(0);
    expect(
      client.queried.every((relays) => JSON.stringify(relays) === JSON.stringify(expected)),
    ).toBe(true);
  });

  it('passes by unreachable relays only when asked (the load that opens a page)', async () => {
    const shop = makeShop();
    const opening = new MemoryRelays(shop.events);
    await loadOffer(shop.naddr, {
      client: opening,
      pageOrigin: PAGE,
      families: ['solana'],
      now: NOW,
      skipUnreachable: true,
    });
    expect(opening.skipped.length).toBeGreaterThan(1);
    expect(opening.skipped.every((skips) => skips)).toBe(true);
    const reverifying = new MemoryRelays(shop.events);
    await loadOffer(shop.naddr, {
      client: reverifying,
      pageOrigin: PAGE,
      families: ['solana'],
      now: NOW,
    });
    expect(reverifying.skipped.length).toBeGreaterThan(1);
    expect(reverifying.skipped.some((skips) => skips)).toBe(false);
  });

  it('refuses a page without a usable origin before reading anything', async () => {
    const shop = makeShop();
    for (const pageOrigin of [
      'null',
      'https://merchant.example/',
      'file:///x',
      'merchant.example',
    ]) {
      const client = new MemoryRelays(shop.events);
      expect(
        await loadOffer(shop.naddr, { client, pageOrigin, families: ['solana'], now: NOW }),
      ).toMatchObject({
        ok: false,
        refusal: 'bad_page_origin',
      });
      expect(client.queried).toEqual([]);
    }
  });

  it('refuses a level A store on a page off its domain, and accepts it on the domain', async () => {
    const shop = makeShop({ nip05: '_@shop.example' });
    const resolveDomain = async () => ({
      domain: 'shop.example',
      name: '_',
      storePubkey: shop.store.pubkey,
      ownerPubkey: shop.owner.pubkey,
      source: 'nostr.json' as const,
    });
    const client = new MemoryRelays(shop.events);
    expect(
      await loadOffer(shop.naddr, {
        client,
        pageOrigin: PAGE,
        families: ['solana'],
        now: NOW,
        resolveDomain,
      }),
    ).toMatchObject({ ok: false, refusal: 'origin_mismatch' });
    const onDomain = await loadOffer(shop.naddr, {
      client,
      pageOrigin: 'https://shop.example',
      families: ['solana'],
      now: NOW,
      resolveDomain,
    });
    expect(onDomain).toMatchObject({ ok: true, offer: { level: 'A' } });
  });

  it('offers only the rails and network the widget pays on', async () => {
    const shop = makeShop();
    const client = new MemoryRelays(shop.events);
    const base = { client, pageOrigin: PAGE, families: ['solana' as const], now: NOW };
    expect(await loadOffer(shop.naddr, { ...base, families: ['evm'] })).toMatchObject({
      ok: false,
      refusal: 'no_payable_payout',
    });
    expect(await loadOffer(shop.naddr, { ...base, network: 'mainnet' })).toMatchObject({
      ok: false,
      refusal: 'no_payable_payout',
    });
    expect(
      await loadOffer(shop.naddr, { ...base, families: ['solana'], network: 'devnet' }),
    ).toMatchObject({ ok: true });
  });

  it('asks for a confirmation on a fresh payout list or an unknown payout', async () => {
    const recent = makeShop({ paytoCreatedAt: NOW - 3600 });
    const loaded = await loadOffer(recent.naddr, {
      client: new MemoryRelays(recent.events),
      pageOrigin: PAGE,
      families: ['solana'],
      now: NOW,
    });
    expect(loaded).toMatchObject({ ok: true, confirm: ['payout_recently_changed'] });

    const shop = makeShop();
    const pinned = await loadOffer(shop.naddr, {
      client: new MemoryRelays(shop.events),
      pageOrigin: PAGE,
      families: ['solana'],
      now: NOW,
      pins: {
        pinnedOwnerPubkey: shop.owner.pubkey,
        knownPayouts: [
          { caip19: USDC_DEVNET_CAIP19, address: 'SomeOtherAddress1111111111111111111111111' },
        ],
      },
    });
    expect(pinned).toMatchObject({ ok: true, confirm: ['payout_changed'] });
  });

  it('tightens the origin rule on request, and holds a store to its pinned owner', async () => {
    const shop = makeShop();
    const client = new MemoryRelays(shop.events);
    expect(
      await loadOffer(shop.naddr, {
        client,
        pageOrigin: PAGE,
        families: ['solana'],
        now: NOW,
        strictOrigin: true,
      }),
    ).toMatchObject({ ok: false, refusal: 'origin_mismatch' });
    expect(
      await loadOffer(shop.naddr, {
        client,
        pageOrigin: PAGE,
        families: ['solana'],
        now: NOW,
        pins: { pinnedOwnerPubkey: 'f'.repeat(64) },
      }),
    ).toMatchObject({ ok: false, refusal: 'owner_pin_mismatch' });
  });

  it('offers nothing for a free product (no amount to pay)', async () => {
    const shop = makeShop({ price: '0' });
    const client = new MemoryRelays(shop.events);
    expect(
      await loadOffer(shop.naddr, { client, pageOrigin: PAGE, families: ['solana'], now: NOW }),
    ).toMatchObject({
      ok: false,
      refusal: 'no_payable_payout',
    });
  });

  it('passes the refusals of the offer check through', async () => {
    const shop = makeShop();
    const client = new MemoryRelays(shop.events.slice(1));
    expect(
      await loadOffer(shop.naddr, { client, pageOrigin: PAGE, families: ['solana'], now: NOW }),
    ).toMatchObject({
      ok: false,
      refusal: 'product_missing',
    });
    expect(
      await loadOffer('naddr1bogus', { client, pageOrigin: PAGE, families: ['solana'], now: NOW }),
    ).toMatchObject({
      ok: false,
      refusal: 'bad_pointer',
    });
  });
});

describe('page origin and snapshot age', () => {
  it('accepts only a canonical http(s) origin', () => {
    expect(isPageOrigin('https://merchant.example')).toBe(true);
    expect(isPageOrigin('http://localhost:5173')).toBe(true);
    expect(isPageOrigin('null')).toBe(false);
    expect(isPageOrigin('ftp://merchant.example')).toBe(false);
    expect(isPageOrigin('wss://merchant.example')).toBe(false);
    expect(isPageOrigin('HTTPS://merchant.example')).toBe(false);
    expect(isPageOrigin(undefined)).toBe(false);
  });

  it('treats a snapshot older than two minutes as stale', () => {
    expect(isSnapshotStale(NOW - 120, NOW)).toBe(false);
    expect(isSnapshotStale(NOW - 121, NOW)).toBe(true);
  });
});

describe('loadOffer - a store that sells the owner catalog', () => {
  function catalogShop() {
    const shop = makeShop();
    const catalogKey = nostrKey();
    const events = [
      ...shop.events,
      sign(
        buildStoreProfileEvent({
          name: 'Shop',
          ownerPubkey: shop.owner.pubkey,
          catalog: true,
          createdAt: T0 + 1,
        }),
        shop.store,
      ),
      sign(
        buildStoreAuthEvent({
          storePubkey: catalogKey.pubkey,
          mode: 'hosted',
          kind: KIND_CATALOG_AUTH,
          createdAt: T0,
        }),
        shop.owner,
      ),
      sign(
        buildProductEvent({
          d: D,
          title: 'Agents 101, edited in Askr',
          price: { amount: '39', currency: 'USD' },
          createdAt: T0 + 10,
        }),
        catalogKey,
      ),
    ];
    return { shop, catalogKey, events };
  }

  it("names the order item after the pointer's store, whoever wrote the listing", async () => {
    const { shop, catalogKey, events } = catalogShop();
    const loaded = await loadOfferForAgent(shop.naddr, {
      client: new MemoryRelays(events),
      families: ['solana'],
      now: NOW,
    });
    if (!loaded.ok) {
      throw new Error(loaded.message);
    }
    expect(loaded.productAddress).toBe(`30402:${shop.store.pubkey}:${D}`);
    expect(loaded.offer.listing.author).toBe(catalogKey.pubkey);
    expect(loaded.payouts[0]?.amount).toBe(39_000_000n);
  });

  it('refuses as relay_unavailable with a client that reports no EOSE', async () => {
    const { shop, events } = catalogShop();
    const client = new MemoryRelays(events);
    client.eoseRelays = ['wss://relay.damus.io'];
    const loaded = await loadOfferForAgent(shop.naddr, { client, families: ['solana'], now: NOW });
    expect(loaded.ok ? undefined : loaded.refusal).toBe('relay_unavailable');
    // A client with no `queryEose` (an older one, a test double) fails closed too.
    const bare: RelayClient = {
      query: (relays, filters, options) => client.query(relays, filters, options),
      publish: (relays, event) => client.publish(relays, event),
      subscribe: (relays, filter, onEvent) => client.subscribe(relays, filter, onEvent),
      close: () => undefined,
    };
    const fromBare = await loadOfferForAgent(shop.naddr, {
      client: bare,
      families: ['solana'],
      now: NOW,
    });
    expect(fromBare.ok ? undefined : fromBare.refusal).toBe('relay_unavailable');
  });
});
