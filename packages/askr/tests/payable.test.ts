import {
  type PaytoAsset,
  buildStoreAuthEvent,
  buildStoreRevocationEvent,
  buildProductEvent,
} from '@elisym/commerce';
import { decodeProductNaddr } from '@elisym/commerce';
import { CHAINS } from '@elisym/pay-core';
import type { EventTemplate } from 'nostr-tools';
import { describe, expect, it } from 'vitest';
import {
  buildCatalogAuth,
  readCatalogAuthority,
  readPayableKeys,
} from '../src/events/catalog-auth';
import { buildCatalogItemEvent, parseCatalogItem } from '../src/events/catalog-item';
import { ASKR_RELAYS, KIND_CATALOG_AUTH, PAYABLE_CHAIN_NETWORKS } from '../src/index';
import { NOW, sign, testKey } from './fixtures';

const owner = testKey();
const store = testKey();
const other = testKey();

const DEVNET_USDC =
  'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1/token:4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const MAINNET_USDC =
  'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp/token:EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

function listing(accept: string[], d = 'course'): EventTemplate {
  return buildProductEvent({
    d,
    title: 'Course',
    description: 'A course.',
    price: { amount: '25', currency: 'USD' },
    accept,
    createdAt: NOW - 10,
  });
}

function storeAuth(createdAt = NOW - 100, expiresAt?: number) {
  return sign(
    buildStoreAuthEvent({
      storePubkey: store.pubkey,
      mode: 'hosted',
      operator: 'elisym.network',
      createdAt,
      ...(expiresAt === undefined ? {} : { expiresAt }),
    }),
    owner,
  );
}

const DEVNET_COIN: PaytoAsset = { caip19: DEVNET_USDC, network: 'devnet' };
const MAINNET_COIN: PaytoAsset = { caip19: MAINNET_USDC, network: 'mainnet' };

describe('PayCore listings in an Askr catalog', () => {
  const devnetListing = sign(listing([DEVNET_USDC]), store);
  const seller = testKey();

  it('keeps a listing with accept tags, whoever wrote it (no author rule)', () => {
    const item = parseCatalogItem(devnetListing, { now: NOW });
    expect(item?.title).toBe('Course');
    expect(item?.payable).toBeUndefined();
    expect(item?.address).toBe(`30402:${store.pubkey}:course`);
  });

  it('is payable through the selling store in the owner coins, and names the store in its address', () => {
    const item = parseCatalogItem(devnetListing, {
      now: NOW,
      sellingStore: seller.pubkey,
      assets: [DEVNET_COIN],
    });
    expect(item?.payable?.network).toBe('devnet');
    expect(item?.address).toBe(`30402:${seller.pubkey}:course`);
    const pointer = decodeProductNaddr(item?.payable?.naddr ?? '');
    expect(pointer).toEqual({ storePubkey: seller.pubkey, d: 'course', relays: [...ASKR_RELAYS] });
    const mainnet = parseCatalogItem(sign(listing([MAINNET_USDC]), store), {
      now: NOW,
      sellingStore: seller.pubkey,
      assets: [MAINNET_COIN],
    });
    expect(mainnet?.payable?.network).toBe('mainnet');
  });

  it('with no selling store, a store key sells its own listing, nothing else', () => {
    const own = parseCatalogItem(devnetListing, {
      now: NOW,
      storeKeys: new Set([store.pubkey]),
      assets: [DEVNET_COIN],
    });
    expect(decodeProductNaddr(own?.payable?.naddr ?? '')?.storePubkey).toBe(store.pubkey);
    const foreign = parseCatalogItem(sign(listing([]), other), {
      now: NOW,
      storeKeys: new Set([store.pubkey]),
      assets: [DEVNET_COIN],
    });
    expect(foreign).toBeDefined();
    expect(foreign?.payable).toBeUndefined();
  });

  it('a listing without accept is paid in every owner coin on one network', () => {
    const plain = sign(listing([]), other);
    const item = parseCatalogItem(plain, {
      now: NOW,
      sellingStore: seller.pubkey,
      assets: [DEVNET_COIN],
    });
    expect(item?.payable?.network).toBe('devnet');
    const none = parseCatalogItem(plain, { now: NOW, sellingStore: seller.pubkey, assets: [] });
    expect(none).toBeDefined();
    expect(none?.payable).toBeUndefined();
  });

  it('mixed networks, or accept naming no owner coin, leave the listing shown but not payable', () => {
    const options = { now: NOW, sellingStore: seller.pubkey, assets: [DEVNET_COIN, MAINNET_COIN] };
    const mixed = parseCatalogItem(sign(listing([]), store), options);
    expect(mixed).toBeDefined();
    expect(mixed?.payable).toBeUndefined();
    const cut = parseCatalogItem(sign(listing([MAINNET_USDC]), store), options);
    expect(cut?.payable?.network).toBe('mainnet');
    const unknown = parseCatalogItem(sign(listing([DEVNET_USDC]), store), {
      ...options,
      assets: [MAINNET_COIN],
    });
    expect(unknown).toBeDefined();
    expect(unknown?.payable).toBeUndefined();
  });

  it('variants, a subscription or a non-USD price are not payable', () => {
    const options = { now: NOW, sellingStore: seller.pubkey, assets: [DEVNET_COIN] };
    const variants = sign(
      buildCatalogItemEvent({
        d: 'tee',
        title: 'Tee',
        price: { amount: '10', currency: 'USD' },
        options: [{ name: 'size', values: ['S', 'M'] }],
        variants: [
          { id: 's', price: '10', available: true, values: ['S'] },
          { id: 'm', price: '10', available: true, values: ['M'] },
        ],
        createdAt: NOW - 10,
      }),
      other,
    );
    expect(parseCatalogItem(variants, options)?.payable).toBeUndefined();
    const monthly = sign(
      buildCatalogItemEvent({
        d: 'club',
        title: 'Club',
        price: { amount: '10', currency: 'USD', frequency: 'month' },
        createdAt: NOW - 10,
      }),
      other,
    );
    expect(parseCatalogItem(monthly, options)?.payable).toBeUndefined();
    const euro = sign(
      buildCatalogItemEvent({
        d: 'eu',
        title: 'EU',
        price: { amount: '10', currency: 'EUR' },
        createdAt: NOW - 10,
      }),
      other,
    );
    expect(parseCatalogItem(euro, options)?.payable).toBeUndefined();
  });
});

describe('readPayableKeys', () => {
  it('returns a key the owner authorizes in an active 30490, in either mode', () => {
    expect(readPayableKeys([storeAuth()], owner.pubkey, NOW)).toEqual(new Set([store.pubkey]));
    const selfHost = sign(
      buildStoreAuthEvent({ storePubkey: store.pubkey, mode: 'self-host', createdAt: NOW - 100 }),
      owner,
    );
    expect(readPayableKeys([selfHost], owner.pubkey, NOW)).toEqual(new Set([store.pubkey]));
  });

  it('drops a revoked, expired, deleted or foreign authorization', () => {
    const revoked = sign(buildStoreRevocationEvent(store.pubkey, NOW - 50), owner);
    expect(readPayableKeys([storeAuth(), revoked], owner.pubkey, NOW).size).toBe(0);
    expect(readPayableKeys([storeAuth(NOW - 100, NOW - 1)], owner.pubkey, NOW).size).toBe(0);
    const deletion = sign(
      {
        kind: 5,
        created_at: NOW - 50,
        content: '',
        tags: [['a', `30490:${owner.pubkey}:${store.pubkey}`]],
      },
      owner,
    );
    expect(readPayableKeys([storeAuth(), deletion], owner.pubkey, NOW).size).toBe(0);
    // Signed by someone other than the owner.
    const foreign = sign(
      buildStoreAuthEvent({ storePubkey: store.pubkey, mode: 'hosted', createdAt: NOW - 100 }),
      other,
    );
    expect(readPayableKeys([foreign], owner.pubkey, NOW).size).toBe(0);
  });

  it('a re-authorization after a deletion counts again', () => {
    const deletion = sign(
      {
        kind: 5,
        created_at: NOW - 50,
        content: '',
        tags: [['a', `30490:${owner.pubkey}:${store.pubkey}`]],
      },
      owner,
    );
    expect(readPayableKeys([deletion, storeAuth(NOW - 10)], owner.pubkey, NOW)).toEqual(
      new Set([store.pubkey]),
    );
  });

  it('a 30497 catalog authorization is not a store authorization, and the reverse', () => {
    const catalogAuth = sign(
      buildCatalogAuth({ key: store.pubkey, mode: 'self-host', createdAt: NOW - 100 }),
      owner,
    );
    expect(readPayableKeys([catalogAuth], owner.pubkey, NOW).size).toBe(0);
    expect(readCatalogAuthority([storeAuth()], owner.pubkey, NOW).size).toBe(0);
    expect(readCatalogAuthority([catalogAuth], owner.pubkey, NOW)).toEqual(new Set([store.pubkey]));
  });
});

describe('buildCatalogAuth operator', () => {
  it('writes the operator beside a hosted mode, and nothing without one', () => {
    const hosted = buildCatalogAuth({
      key: store.pubkey,
      mode: 'hosted',
      operator: 'elisym.network',
    });
    expect(hosted.kind).toBe(KIND_CATALOG_AUTH);
    expect(hosted.tags).toContainEqual(['mode', 'hosted', 'elisym.network']);
    const plain = buildCatalogAuth({ key: store.pubkey, mode: 'self-host' });
    expect(plain.tags).toContainEqual(['mode', 'self-host']);
  });
});

describe('PAYABLE_CHAIN_NETWORKS', () => {
  it('equals the payment registry chain table', () => {
    const registry = Object.fromEntries(
      Object.values(CHAINS).map((chain) => [chain.caip2, chain.network]),
    );
    expect(PAYABLE_CHAIN_NETWORKS).toEqual(registry);
  });
});
