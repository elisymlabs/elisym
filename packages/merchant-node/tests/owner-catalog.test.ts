import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  KIND_CATALOG_AUTH,
  KIND_DELETION,
  KIND_PAYTO,
  KIND_PRODUCT,
  KIND_STORE_AUTH,
  MAX_FUTURE_SKEW_SECS,
  OFFER_RELAYS,
  REQUIRED_RELAY,
  buildStoreRevocationEvent,
  buildProductEvent,
  buildStoreAuthEvent,
  isCatalogD,
  paytoAssets,
} from '@elisym/commerce';
import { type Filter, type NostrEvent, matchFilter } from 'nostr-tools';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { describe, expect, it } from 'vitest';
import { CATALOG_PAGE_LIMIT, readOwnerCatalog, readPaged } from '../src/catalog-reads';
import { FOREIGN_TERMS_ALLOWANCE_SECS, applyOwnerCatalog, repriceBps } from '../src/catalog-terms';
import { TERMS_CLOCK_MARGIN_SECS } from '../src/constants';
import {
  type LedgerState,
  catalogLedger,
  emptyLedger,
  hasOpenUnmatched,
  noteUnmatchedPayment,
  pruneExpiredOrders,
} from '../src/ledger';
import { CatalogListener } from '../src/listener';
import {
  caseFoldRefusals,
  dirForD,
  literalDirsAtUpgrade,
  newDirProblem,
  productDOfDir,
  productDirName,
} from '../src/product-dirs';
import { PRODUCT_D_RE } from '../src/product-rules';
import { parseProductText } from '../src/products';
import { planPull, recordPull } from '../src/pull';
import { scanTerms } from '../src/scan-terms';
import {
  type SetupCatalog,
  historyRefusal,
  ownerFloor,
  planListings,
  recordPublished,
} from '../src/setup-ledger';
import {
  buildListingEvent,
  buildStoreWideEvents,
  copiedListingTags,
  listingHash,
  productInputHash,
} from '../src/store-events';
import { publishTerms, standingTerms } from '../src/terms';

const HERE = dirname(fileURLToPath(import.meta.url));
const USDC =
  'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1/token:4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const PAYOUT = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
const PAYOUTS = [{ caip19: USDC, address: PAYOUT }];
const T = 1_790_000_000;

interface Signer {
  secret: Uint8Array;
  pubkey: string;
}

function signer(): Signer {
  const secret = generateSecretKey();
  return { secret, pubkey: getPublicKey(secret) };
}

const OWNER = signer();
const STORE = signer();
const CATALOG_KEY = signer();

function authorization(kind: number, key: string, createdAt = T - 1000): NostrEvent {
  const template = buildStoreAuthEvent({ storePubkey: key, mode: 'self-host', createdAt });
  return finalizeEvent({ ...template, kind }, OWNER.secret);
}

function payto(createdAt = T - 1000): NostrEvent {
  return finalizeEvent(
    {
      kind: KIND_PAYTO,
      created_at: createdAt,
      tags: [['accept', USDC, PAYOUT]],
      content: '',
    },
    OWNER.secret,
  );
}

function version(
  by: Signer,
  d: string,
  price: string,
  createdAt: number,
  extra: Partial<Parameters<typeof buildProductEvent>[0]> = {},
): NostrEvent {
  return finalizeEvent(
    buildProductEvent({
      d,
      title: `Product ${d}`,
      description: 'A thing.',
      price: { amount: price, currency: 'USD' },
      createdAt,
      ...extra,
    }),
    by.secret,
  );
}

function tombstone(by: Signer, d: string, createdAt: number): NostrEvent {
  return finalizeEvent(
    {
      kind: KIND_DELETION,
      created_at: createdAt,
      tags: [['a', `${KIND_PRODUCT}:${by.pubkey}:${d}`]],
      content: '',
    },
    by.secret,
  );
}

/** The owner authorizing the store (30490) and the catalog key (30497), with a payout list. */
function authority(): NostrEvent[] {
  return [
    authorization(KIND_STORE_AUTH, STORE.pubkey),
    authorization(KIND_CATALOG_AUTH, CATALOG_KEY.pubkey),
    payto(),
  ];
}

function ledgerWithPayouts(): LedgerState {
  const state = emptyLedger();
  state.payto = { createdAt: T - 1000, payouts: JSON.stringify(PAYOUTS) };
  return state;
}

const PRODUCT = {
  d: 'mug',
  title: 'Product mug',
  description: 'A thing.',
  priceUsd: '10',
  onSale: true,
};

describe('D7 product directories', () => {
  it('keep a plain id, encode any other one, and read both back', () => {
    for (const d of [
      'mug',
      'Mug-2.v_1',
      'shopify:gid:1',
      '.hidden',
      '-a',
      'x-wing',
      'a'.repeat(128),
    ]) {
      expect(PRODUCT_D_RE.test(d)).toBe(isCatalogD(d));
      const name = productDirName(d);
      expect(name.length).toBeLessThanOrEqual(207);
      expect(productDOfDir(name, new Set())).toBe(d);
    }
    expect(productDirName('mug')).toBe('mug');
    expect(productDirName('shopify:gid:1').startsWith('x-')).toBe(true);
    // An x- id is always encoded: its plain spelling would read as an encoding.
    expect(productDirName('x-wing')).not.toBe('x-wing');
    expect(() => productDirName('..')).toThrow();
  });

  it('read a non-canonical x- name literally, and a recorded literal never as an encoding', () => {
    const encoded = productDirName('a:b');
    expect(productDOfDir(encoded, new Set())).toBe('a:b');
    // Recorded at the upgrade: the same name now stands for itself.
    expect(productDOfDir(encoded, new Set([encoded]))).toBe(encoded);
    // Before the upgrade every x- name reads literally, as older nodes did.
    expect(productDOfDir(encoded, undefined)).toBe(encoded);
    // Non-canonical: padding bits set, upper case, a bad length.
    expect(productDOfDir('x-wing', new Set())).toBe('x-wing');
    expect(productDOfDir(`${encoded.toUpperCase()}`, new Set())).toBe(encoded.toUpperCase());
    expect(productDOfDir('x-a', new Set())).toBe('x-a');
    expect(literalDirsAtUpgrade(['mug', 'x-wing', encoded])).toEqual([encoded, 'x-wing'].sort());
  });

  it('a literal colliding with a canonical encoding keeps its own id, and pull refuses to write over it', () => {
    const d = 'a:b';
    const literal = productDirName(d);
    const literals = new Set([literal]);
    expect(productDOfDir(literal, literals)).toBe(literal);
    expect(newDirProblem(d, [literal], literals)).toMatch(/literal directory of another product/);
    // The literal's own id lives in the literal: never encoded beside it.
    expect(dirForD(literal, literals)).toBe(literal);
    expect(dirForD('x-wing', new Set(['x-wing']))).toBe('x-wing');
  });

  it('refuse a pull whose directory folds onto another under case folding', () => {
    expect(newDirProblem('Mug', ['mug'], new Set())).toMatch(/case folding/);
    expect(newDirProblem('cup', ['mug'], new Set())).toBeUndefined();
  });

  it('refuse case-fold twins per product: the one without history, or both with history', () => {
    const lone = caseFoldRefusals([
      { d: 'mug', hasDir: true, hasHistory: true },
      { d: 'MUG', hasDir: false, hasHistory: false },
    ]);
    expect([...lone.keys()]).toEqual(['MUG']);
    const both = caseFoldRefusals([
      { d: 'mug', hasDir: true, hasHistory: false },
      { d: 'Mug', hasDir: false, hasHistory: true },
      { d: 'cup', hasDir: true, hasHistory: true },
    ]);
    expect([...both.keys()].sort()).toEqual(['Mug', 'mug']);
  });
});

describe('P2 buildListingEvent over the effective version', () => {
  const base = version(CATALOG_KEY, 'mug', '10', T - 100, {
    images: ['https://img.example/mug.png'],
    topics: ['kitchen'],
    url: 'https://shop.example/mug',
    sku: 'MUG-1',
    attrs: [{ name: 'color', value: 'blue' }],
    priceFrom: true,
    visibility: 'hidden',
    accept: [USDC],
  });
  base.tags.push(['expiration', String(T + 10)]);

  it('copies image, t, attr, r and price-from, never expiration, visibility or accept', () => {
    const copied = copiedListingTags(base);
    const event = buildListingEvent(PRODUCT, PAYOUTS, STORE.secret, T, copied);
    const names = (name: string) => event.tags.filter((tag) => tag[0] === name);
    expect(names('image')).toEqual([['image', 'https://img.example/mug.png']]);
    expect(names('t')).toEqual([['t', 'kitchen']]);
    expect(names('attr')).toContainEqual(['attr', 'sku', 'MUG-1']);
    expect(names('attr')).toContainEqual(['attr', 'color', 'blue']);
    expect(names('r')).toEqual([['r', 'https://shop.example/mug']]);
    expect(names('price-from')).toEqual([['price-from', '1']]);
    expect(names('expiration')).toEqual([]);
    expect(names('visibility')).toEqual([['visibility', 'on-sale']]);
    expect(names('d')).toEqual([['d', 'mug']]);
    expect(names('accept')).toEqual([['accept', USDC]]);
  });

  it('drops price-from when the price changes', () => {
    const event = buildListingEvent(
      { ...PRODUCT, priceUsd: '12' },
      PAYOUTS,
      STORE.secret,
      T,
      copiedListingTags(base),
    );
    expect(event.tags.some((tag) => tag[0] === 'price-from')).toBe(false);
  });

  it('refuses a price that breaks the variant invariant', () => {
    const withVariants = version(CATALOG_KEY, 'mug', '10', T - 100, {
      options: [{ name: 'size', values: ['s', 'l'] }],
      variants: [
        { id: 's', price: '10', available: true, values: ['s'] },
        { id: 'l', price: '14', available: true, values: ['l'] },
      ],
    });
    const copied = copiedListingTags(withVariants);
    expect(() =>
      buildListingEvent({ ...PRODUCT, priceUsd: '12' }, PAYOUTS, STORE.secret, T, copied),
    ).toThrow(/lowest available variant price/);
    expect(buildListingEvent(PRODUCT, PAYOUTS, STORE.secret, T, copied).tags).toContainEqual([
      'variant',
      'l',
      '14',
      '1',
      'l',
    ]);
  });

  it('hashes the copied tags, and a listing that copies nothing as before', () => {
    const plain = listingHash(PRODUCT, PAYOUTS);
    expect(listingHash(PRODUCT, PAYOUTS, copiedListingTags(undefined))).toBe(plain);
    expect(listingHash(PRODUCT, PAYOUTS, copiedListingTags(base))).not.toBe(plain);
    // The input hash leaves coins out.
    expect(productInputHash(PRODUCT)).toBe(productInputHash({ ...PRODUCT, priceUsd: '10.00' }));
  });
});

function catalogOf(events: NostrEvent[], now = T): SetupCatalog {
  return {
    events: [...authority(), ...events],
    writers: new Set([STORE.pubkey, CATALOG_KEY.pubkey]),
    storePubkey: STORE.pubkey,
    now,
  };
}

/** The ledger after the store published `mug` as `event` with `PRODUCT`'s input. */
function publishedMug(event: NostrEvent): LedgerState {
  const state = ledgerWithPayouts();
  state.listings.mug = {
    hash: listingHash(PRODUCT, PAYOUTS),
    eventId: event.id,
    createdAt: event.created_at,
  };
  catalogLedger(state).drafts.mug = { inputHash: productInputHash(PRODUCT), basedOn: event.id };
  return state;
}

describe('D6 setup over the owner catalog', () => {
  const own = version(STORE, 'mug', '10', T - 500, { accept: [USDC] });

  it('never flips a foreign edit back: an unchanged product is left to the other writer', () => {
    const state = publishedMug(own);
    const foreign = version(CATALOG_KEY, 'mug', '11', T - 100);
    const [plan] = planListings(
      state,
      [PRODUCT],
      PAYOUTS,
      new Map([['mug', { id: own.id }]]),
      T,
      catalogOf([own, foreign]),
    );
    expect(plan).toMatchObject({ changed: false, foreign: true });
    expect(plan?.refused).toBeUndefined();
  });

  it('refuses this product only when it was edited from an older version than the effective one', () => {
    const state = publishedMug(own);
    const foreign = version(CATALOG_KEY, 'mug', '11', T - 100);
    const plans = planListings(
      state,
      [
        { ...PRODUCT, priceUsd: '9' },
        { ...PRODUCT, d: 'cup', title: 'Cup' },
      ],
      PAYOUTS,
      new Map(),
      T,
      catalogOf([own, foreign]),
    );
    expect(plans[0]?.refused).toBe(
      `products/mug is older than the version by ${CATALOG_KEY.pubkey}: run \`elisym-merchant pull mug\` or edit it from the current version`,
    );
    expect(plans[1]).toMatchObject({ changed: true });
  });

  it('adopts a foreign version the product already says, without publishing', () => {
    const state = publishedMug(own);
    const foreign = version(CATALOG_KEY, 'mug', '9', T - 100);
    const [plan] = planListings(
      state,
      [{ ...PRODUCT, priceUsd: '9' }],
      PAYOUTS,
      new Map(),
      T,
      catalogOf([own, foreign]),
    );
    expect(plan).toMatchObject({ changed: false, adopt: foreign.id });
  });

  it('publishes an edit based on the effective version, dated after the owner floor', () => {
    const state = publishedMug(own);
    const foreign = version(CATALOG_KEY, 'mug', '11', T + 60);
    catalogLedger(state).drafts.mug = { inputHash: productInputHash(PRODUCT), basedOn: foreign.id };
    const catalog = catalogOf([own, foreign]);
    expect(ownerFloor(catalog.events, catalog.writers, 'mug', T)).toBe(T + 60);
    const [plan] = planListings(
      state,
      [{ ...PRODUCT, priceUsd: '12' }],
      PAYOUTS,
      new Map(),
      T,
      catalog,
    );
    expect(plan).toMatchObject({ changed: true, createdAt: T + 61 });
  });

  it('a host row basedOn wins over the ledger draft', () => {
    const state = publishedMug(own);
    const foreign = version(CATALOG_KEY, 'mug', '11', T - 100);
    const [plan] = planListings(state, [{ ...PRODUCT, priceUsd: '12' }], PAYOUTS, new Map(), T, {
      ...catalogOf([own, foreign]),
      basedOn: new Map([['mug', foreign.id]]),
    });
    expect(plan).toMatchObject({ changed: true });
  });

  it('warns of a pending foreign version dated beyond the window, and ignores it for the floor', () => {
    const state = publishedMug(own);
    const pending = version(CATALOG_KEY, 'mug', '11', T + MAX_FUTURE_SKEW_SECS + 600);
    const catalog = catalogOf([own, pending]);
    expect(ownerFloor(catalog.events, catalog.writers, 'mug', T)).toBe(own.created_at);
    const [plan] = planListings(
      state,
      [{ ...PRODUCT, priceUsd: '12' }],
      PAYOUTS,
      new Map(),
      T,
      catalog,
    );
    expect(plan?.changed).toBe(true);
    expect(plan?.warnings).toEqual([
      `products/mug: a pending version by ${CATALOG_KEY.pubkey} dated ${pending.created_at} will replace this`,
    ]);
  });

  it('a foreign date too far ahead of the clock refuses that product, never the others', () => {
    const state = publishedMug(own);
    const ahead = version(CATALOG_KEY, 'mug', '11', T + MAX_FUTURE_SKEW_SECS - 10);
    catalogLedger(state).drafts.mug = { inputHash: productInputHash(PRODUCT), basedOn: ahead.id };
    const plans = planListings(
      state,
      [
        { ...PRODUCT, priceUsd: '12' },
        { ...PRODUCT, d: 'cup', title: 'Cup' },
      ],
      PAYOUTS,
      new Map(),
      T,
      catalogOf([own, ahead]),
    );
    expect(plans[0]?.refused).toMatch(/too far ahead of this clock/);
    expect(plans[1]?.changed).toBe(true);
  });

  it('a removed d revives from a pull: pulled onSale false, an edit republishes after the tombstone', () => {
    const gone = tombstone(CATALOG_KEY, 'mug', T - 50);
    const kVersion = version(CATALOG_KEY, 'mug', '11', T - 100);
    const catalog = catalogOf([kVersion, gone]);
    const state = ledgerWithPayouts();
    const pulled = planPull(catalog.events, catalog.writers, 'mug', T, [], new Set());
    if (!pulled.ok) {
      throw new Error(pulled.problem);
    }
    expect(pulled.basedOn).toBe(gone.id);
    expect(pulled.fields.onSale).toBe(false);
    const parsed = parseProductText(pulled.text);
    expect(parsed.ok && parsed.product).toMatchObject({ priceUsd: '11', onSale: false });
    recordPull(state, pulled);
    const product = { d: 'mug', ...pulled.fields };
    const [unchanged] = planListings(state, [product], PAYOUTS, new Map(), T, catalog);
    expect(unchanged).toMatchObject({ changed: false, foreign: true });
    const [revived] = planListings(
      state,
      [{ ...product, onSale: true }],
      PAYOUTS,
      new Map(),
      T,
      catalog,
    );
    expect(revived).toMatchObject({ changed: true, createdAt: T });
    expect(revived?.createdAt).toBeGreaterThan(gone.created_at);
  });

  it('records drafts and leaves a foreign product terms alone', () => {
    const state = ledgerWithPayouts();
    state.terms = publishTerms(
      [],
      { d: 'mug', caip19: USDC, payout: PAYOUT, amount: '11000000' },
      T - 500,
      T - 500,
      CATALOG_KEY.pubkey,
    );
    recordPublished(
      state,
      [
        {
          d: 'mug',
          onSale: true,
          next: [{ caip19: USDC, amount: '10000000' }],
          listing: 'unchanged',
          foreign: true,
          adopted: 'e1',
          inputHash: 'h',
        },
      ],
      true,
      { createdAt: T, payouts: JSON.stringify(PAYOUTS) },
      [{ caip19: USDC, payout: PAYOUT }],
      T,
      T,
    );
    expect(standingTerms(state.terms).map((terms) => terms.amount)).toEqual(['11000000']);
    expect(state.catalog?.drafts.mug).toEqual({ inputHash: 'h', basedOn: 'e1' });
  });
});

describe('K-only history', () => {
  it('needs no directory for a d whose only history is the watcher terms', () => {
    const state = ledgerWithPayouts();
    state.terms = publishTerms(
      [],
      { d: 'k-only', caip19: USDC, payout: PAYOUT, amount: '1' },
      T,
      T,
      CATALOG_KEY.pubkey,
    );
    expect(historyRefusal(state, new Map())).toMatch(/k-only/);
    catalogLedger(state).watched['k-only'] = { id: 'e', author: CATALOG_KEY.pubkey };
    expect(historyRefusal(state, new Map())).toBeUndefined();
    state.listings['k-only'] = { hash: 'h', eventId: 'e', createdAt: T };
    expect(historyRefusal(state, new Map())).toMatch(/k-only/);
  });
});

describe('P3 the catalog watcher terms', () => {
  const base = {
    owner: OWNER.pubkey,
    storePubkey: STORE.pubkey,
    catalogEnabled: true,
  };

  it('records a K version payable at its price, from effective - 300 s, its author kept', () => {
    const state = ledgerWithPayouts();
    const kVersion = version(CATALOG_KEY, 'mug', '7', T - 100);
    const seen = T - 20;
    const result = applyOwnerCatalog({
      ...base,
      state,
      events: [...authority(), kVersion],
      firstSeen: (id) => (id === kVersion.id ? seen : undefined),
      watchedSince: T - 30,
      now: T,
    });
    expect(result.changed).toEqual(['mug']);
    const effective = seen - TERMS_CLOCK_MARGIN_SECS;
    expect(state.terms).toEqual([
      {
        terms: { d: 'mug', caip19: USDC, payout: PAYOUT, amount: '7000000' },
        from: effective - FOREIGN_TERMS_ALLOWANCE_SECS,
        author: CATALOG_KEY.pubkey,
      },
    ]);
    expect(result.ds).toEqual(['mug']);
  });

  it('on catch-up dates new terms at max(created_at, watchedSince) - margin, bounded to the gap', () => {
    const state = ledgerWithPayouts();
    const during = version(CATALOG_KEY, 'mug', '7', T - 3000);
    const watchedSince = T - 5000;
    applyOwnerCatalog({
      ...base,
      state,
      events: [...authority(), during],
      // A stored copy: first seen at max(created_at, watchedSince).
      firstSeen: () => Math.max(during.created_at, watchedSince),
      watchedSince,
      now: T,
    });
    expect(state.terms[0]?.from).toBe(
      during.created_at - TERMS_CLOCK_MARGIN_SECS - FOREIGN_TERMS_ALLOWANCE_SECS,
    );
    const older = ledgerWithPayouts();
    const before = version(CATALOG_KEY, 'mug', '7', T - 9000);
    applyOwnerCatalog({
      ...base,
      state: older,
      events: [...authority(), before],
      firstSeen: () => Math.max(before.created_at, watchedSince),
      watchedSince,
      now: T,
    });
    expect(older.terms[0]?.from).toBe(
      watchedSince - TERMS_CLOCK_MARGIN_SECS - FOREIGN_TERMS_ALLOWANCE_SECS,
    );
  });

  it('never dates a newer winner before watchedSince, however early it was first seen', () => {
    const state = ledgerWithPayouts();
    const kVersion = version(CATALOG_KEY, 'mug', '7', T - 3000);
    applyOwnerCatalog({
      ...base,
      state,
      events: [...authority(), kVersion],
      firstSeen: () => T - 3000,
      watchedSince: T - 1000,
      now: T,
    });
    expect(state.terms[0]?.from).toBe(
      T - 1000 - TERMS_CLOCK_MARGIN_SECS - FOREIGN_TERMS_ALLOWANCE_SECS,
    );
  });

  it('a future-dated version within the window takes effect at created_at - skew', () => {
    const state = ledgerWithPayouts();
    const future = version(CATALOG_KEY, 'mug', '7', T + 600);
    applyOwnerCatalog({
      ...base,
      state,
      events: [...authority(), future],
      firstSeen: () => T - 1000,
      watchedSince: T - 2000,
      now: T,
    });
    expect(state.terms[0]?.from).toBe(
      T + 600 - MAX_FUTURE_SKEW_SECS - TERMS_CLOCK_MARGIN_SECS - FOREIGN_TERMS_ALLOWANCE_SECS,
    );
  });

  it('retires terms when a tombstone wins, at the tombstone effective time', () => {
    const state = ledgerWithPayouts();
    const own = version(STORE, 'mug', '10', T - 500);
    state.terms = publishTerms(
      [],
      { d: 'mug', caip19: USDC, payout: PAYOUT, amount: '10000000' },
      T - 500,
      T - 500,
      STORE.pubkey,
    );
    const gone = tombstone(STORE, 'mug', T - 10);
    applyOwnerCatalog({
      ...base,
      state,
      events: [...authority(), own, gone],
      firstSeen: () => T - 5,
      watchedSince: T - 100,
      now: T,
    });
    expect(standingTerms(state.terms)).toEqual([]);
    expect(state.terms[0]?.until).toBe(T - 5 - TERMS_CLOCK_MARGIN_SECS);
  });

  it('a writer gone falls back at once, and the catalog off reads the store alone', () => {
    const state = ledgerWithPayouts();
    const own = version(STORE, 'mug', '10', T - 500);
    const kVersion = version(CATALOG_KEY, 'mug', '7', T - 100);
    const events = [authorization(KIND_STORE_AUTH, STORE.pubkey), payto(), own, kVersion];
    applyOwnerCatalog({
      ...base,
      catalogEnabled: false,
      state,
      events: [...events, authorization(KIND_CATALOG_AUTH, CATALOG_KEY.pubkey)],
      firstSeen: () => T - 400,
      watchedSince: T - 1000,
      now: T,
    });
    expect(standingTerms(state.terms).map((terms) => terms.amount)).toEqual(['10000000']);
  });

  it('reports a foreign reprice over 5000 bps, and an old price of 0 always', () => {
    expect(repriceBps('10', '16')?.toString()).toBe('6000');
    expect(repriceBps('0', '1')).toBeUndefined();
    const state = ledgerWithPayouts();
    catalogLedger(state).watched.mug = {
      id: 'old',
      author: STORE.pubkey,
      createdAt: T - 900,
      priceUsd: '10',
    };
    const kVersion = version(CATALOG_KEY, 'mug', '16', T - 100);
    const result = applyOwnerCatalog({
      ...base,
      state,
      events: [...authority(), kVersion],
      firstSeen: () => T - 50,
      watchedSince: T - 1000,
      now: T,
    });
    expect(result.reprices).toEqual([
      expect.objectContaining({
        d: 'mug',
        fromUsd: '10',
        toUsd: '16',
        changeBps: '6000',
        reason: 'large_change',
      }),
    ]);
    const small = ledgerWithPayouts();
    catalogLedger(small).watched.mug = {
      id: 'old',
      author: STORE.pubkey,
      createdAt: T - 900,
      priceUsd: '10',
    };
    const smallResult = applyOwnerCatalog({
      ...base,
      state: small,
      events: [...authority(), version(CATALOG_KEY, 'mug', '11', T - 100)],
      firstSeen: () => T - 50,
      watchedSince: T - 1000,
      now: T,
    });
    expect(smallResult.reprices).toEqual([]);
  });

  it('fails closed past the most writers: nothing payable', () => {
    const state = ledgerWithPayouts();
    state.terms = publishTerms(
      [],
      { d: 'mug', caip19: USDC, payout: PAYOUT, amount: '10000000' },
      T - 500,
      T - 500,
      STORE.pubkey,
    );
    const many = Array.from({ length: 33 }, () =>
      authorization(KIND_CATALOG_AUTH, signer().pubkey),
    );
    const result = applyOwnerCatalog({
      ...base,
      state,
      events: [...authority(), ...many, version(STORE, 'mug', '10', T - 500)],
      firstSeen: () => T - 1,
      watchedSince: T - 10,
      now: T,
    });
    expect(result.warnings[0]).toMatch(/catalog writers/);
    expect(standingTerms(state.terms)).toEqual([]);
  });

  it('wakes at the next version coming into the window and at an expiry', () => {
    const state = ledgerWithPayouts();
    const far = version(CATALOG_KEY, 'mug', '7', T + MAX_FUTURE_SKEW_SECS + 500);
    const result = applyOwnerCatalog({
      ...base,
      state,
      events: [...authority(), far],
      firstSeen: () => T,
      watchedSince: T,
      now: T,
    });
    expect(result.nextWake).toBe(T + 500);
  });

  it('agrees with the shared owner-catalog fixture vectors', () => {
    const fixture = JSON.parse(
      readFileSync(join(HERE, '../../commerce/tests/fixtures/owner-catalog.json'), 'utf8'),
    ) as {
      now: number;
      owner: string;
      d: string;
      keys: { s1: string };
      cases: {
        name: string;
        events: NostrEvent[];
        expect: { listing?: { status: string; id?: string } | null; payable?: boolean | string };
      }[];
    };
    let checked = 0;
    for (const vector of fixture.cases) {
      const listing = vector.expect.listing;
      if (listing === undefined) {
        continue;
      }
      if (listing === null) {
        checked += 1;
        continue;
      }
      const owned = vector.events.filter(
        (event) => event.kind === KIND_PAYTO && event.pubkey === fixture.owner,
      );
      const newestPayto = owned.sort((left, right) => right.created_at - left.created_at)[0];
      const state = emptyLedger();
      state.payto = {
        createdAt: fixture.now,
        payouts: JSON.stringify(
          (newestPayto === undefined ? [] : paytoAssets(newestPayto)).map((asset) => ({
            caip19: asset.caip19,
            address: 'payout',
          })),
        ),
      };
      applyOwnerCatalog({
        state,
        owner: fixture.owner,
        storePubkey: fixture.keys.s1,
        events: vector.events,
        firstSeen: () => fixture.now,
        watchedSince: fixture.now,
        catalogEnabled: true,
        now: fixture.now,
      });
      // The vector's `d` (some cases use another id than the fixture's default).
      const d =
        Object.keys(state.catalog?.watched ?? {}).length === 1
          ? (Object.keys(state.catalog?.watched ?? {})[0] ?? fixture.d)
          : fixture.d;
      const watched = state.catalog?.watched[d];
      expect(watched?.id, vector.name).toBe(listing.id);
      const hasTerms = standingTerms(state.terms).some((terms) => terms.d === d);
      if (vector.expect.payable !== undefined) {
        expect(hasTerms, vector.name).toBe(vector.expect.payable === true);
      }
      if (listing.status !== 'listed') {
        expect(hasTerms, vector.name).toBe(false);
      }
      checked += 1;
    }
    expect(checked).toBeGreaterThan(40);
  });
});

describe('D11 unmatched payments', () => {
  it('scan every coin of the recorded payout list, terms or not', () => {
    const state = ledgerWithPayouts();
    expect(scanTerms(state, T)).toEqual([{ d: '', caip19: USDC, payout: PAYOUT, amount: '1' }]);
    state.terms = publishTerms([], { d: 'mug', caip19: USDC, payout: PAYOUT, amount: '5' }, T, T);
    expect(scanTerms(state, T).map((terms) => terms.d)).toEqual(['mug']);
  });

  it('keep an order a payment reached past the prune until it is dismissed', () => {
    const state = emptyLedger();
    const order = {
      key: 'b:1',
      buyerPubkey: 'b',
      orderId: '1',
      rumorId: 'r',
      createdAt: T - 10 * 24 * 60 * 60,
      reference: 'ref',
      reportedTxs: [],
      product: `30402:${STORE.pubkey}:mug`,
    };
    state.orders[order.key] = order;
    expect(noteUnmatchedPayment(order, 'tx', USDC, T)).toBe(true);
    expect(noteUnmatchedPayment(order, 'tx', USDC, T)).toBe(false);
    pruneExpiredOrders(state, T);
    expect(state.orders[order.key]).toBeDefined();
    expect(hasOpenUnmatched(order)).toBe(true);
    state.orders[order.key] = { ...order, unmatchedDismissed: true };
    pruneExpiredOrders(state, T);
    expect(state.orders[order.key]).toBeUndefined();
    // An unpaid order no payment reached prunes as before.
    state.orders.other = { ...order, key: 'other', unmatchedPayments: [] };
    delete state.orders.other.unmatchedDismissed;
    pruneExpiredOrders(state, T);
    expect(state.orders.other).toBeUndefined();
  });
});

/** A pool whose relays answer `subscribe` / `subscribeEose` from what they store, EOSE on the relays given. */
function fakePool(
  stored: Map<string, NostrEvent[]>,
  eoseOn: ReadonlySet<string>,
  eoseFor: (filter: Filter) => boolean = () => true,
) {
  const live: { relay: string; filter: Filter; onevent: (event: NostrEvent) => void }[] = [];
  const answer = (
    relay: string,
    filter: Filter,
    params: {
      onevent: (event: NostrEvent) => void;
      oneose?: () => void;
      onclose?: (reasons: string[]) => void;
    },
    once: boolean,
  ) => {
    queueMicrotask(() => {
      for (const event of stored.get(relay) ?? []) {
        if (matchFilter(filter, event)) {
          params.onevent(event);
        }
      }
      if (eoseOn.has(relay) && eoseFor(filter)) {
        params.oneose?.();
        if (once) {
          params.onclose?.(['closed automatically on eose']);
        }
      } else if (once) {
        params.onclose?.(['connection failed']);
      }
    });
  };
  return {
    live,
    publish(relay: string, event: NostrEvent) {
      stored.set(relay, [...(stored.get(relay) ?? []), event]);
      for (const sub of live) {
        if (sub.relay === relay && matchFilter(sub.filter, event)) {
          sub.onevent(event);
        }
      }
    },
    subscribe(relays: string[], filter: Filter, params: Parameters<typeof answer>[2]) {
      for (const relay of relays) {
        live.push({ relay, filter, onevent: params.onevent });
        answer(relay, filter, params, false);
      }
      return { close: () => undefined };
    },
    subscribeEose(relays: string[], filter: Filter, params: Parameters<typeof answer>[2]) {
      for (const relay of relays) {
        answer(relay, filter, params, true);
      }
      return { close: () => undefined };
    },
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

describe('the EOSE gate', () => {
  it('reads the owner catalog through the required relay, or every other offer relay, else refuses', async () => {
    const stored = new Map([
      [REQUIRED_RELAY, [...authority(), version(CATALOG_KEY, 'mug', '7', T - 10)]],
    ]);
    const ok = await readOwnerCatalog(
      fakePool(stored, new Set([REQUIRED_RELAY])),
      OFFER_RELAYS,
      OWNER.pubkey,
      T,
      ['mug'],
    );
    expect(ok.ok && [...ok.writers.writers].sort()).toEqual(
      [STORE.pubkey, CATALOG_KEY.pubkey].sort(),
    );
    const others = new Set(OFFER_RELAYS.filter((relay) => relay !== REQUIRED_RELAY));
    expect(
      (await readOwnerCatalog(fakePool(stored, others), OFFER_RELAYS, OWNER.pubkey, T, ['mug'])).ok,
    ).toBe(true);
    const one = new Set([OFFER_RELAYS[1] ?? '']);
    const refused = await readOwnerCatalog(fakePool(stored, one), OFFER_RELAYS, OWNER.pubkey, T, [
      'mug',
    ]);
    expect(refused.ok).toBe(false);
    // Each step is gated on its own: an authorization read cut short refuses even when the rest read through.
    const cut = fakePool(
      stored,
      new Set(OFFER_RELAYS),
      (filter) => !(filter.kinds ?? []).includes(KIND_STORE_AUTH),
    );
    expect((await readOwnerCatalog(cut, OFFER_RELAYS, OWNER.pubkey, T, ['mug'])).ok).toBe(false);
  });

  it('refuses to re-sign the authorization of a store the owner revoked (D10)', () => {
    const revoked = finalizeEvent(buildStoreRevocationEvent(STORE.pubkey, T - 10), OWNER.secret);
    const config = { name: 'Shop', payouts: PAYOUTS, inboxRelays: ['wss://relay.example'] };
    const keys = { storeSecretKey: STORE.secret, ownerSecretKey: OWNER.secret };
    expect(() =>
      buildStoreWideEvents(config, keys, T, T, false, { authority: [...authority(), revoked] }),
    ).toThrow(/revoked/);
    expect(
      buildStoreWideEvents(config, keys, T, T, false, { authority: authority(), catalog: true })
        .others[0]?.tags,
    ).toContainEqual(['catalog', '1']);
  });
});

describe('the catalog listener', () => {
  it('takes firstSeen as the earliest copy on any relay, and is live on the gate relay set', async () => {
    const stored = new Map<string, NostrEvent[]>();
    const pool = fakePool(stored, new Set(OFFER_RELAYS));
    let clock = T;
    const listener = new CatalogListener({
      pool,
      relays: OFFER_RELAYS,
      owner: OWNER.pubkey,
      onChange: () => undefined,
      log: () => undefined,
      now: () => clock,
      storedFloor: T - 100,
    });
    listener.watch([], [STORE.pubkey, CATALOG_KEY.pubkey]);
    await settle();
    expect(listener.gateLive()).toBe(true);
    const kVersion = version(CATALOG_KEY, 'mug', '7', T - 5);
    clock = T + 10;
    pool.publish(OFFER_RELAYS[1] ?? '', kVersion);
    clock = T + 50;
    pool.publish(REQUIRED_RELAY, kVersion);
    expect(listener.firstSeen(kVersion.id)).toBe(T + 10);
    // A relay that stored it reads as seen at max(created_at, floor): earlier, so it wins.
    stored.set(OFFER_RELAYS[2] ?? '', [kVersion]);
    listener.watch([CATALOG_KEY.pubkey], [STORE.pubkey, CATALOG_KEY.pubkey]);
    await settle();
    expect(listener.firstSeen(kVersion.id)).toBe(T - 5);
    // A forged copy is never held.
    const forged = JSON.parse(JSON.stringify(version(CATALOG_KEY, 'cup', '1', T))) as NostrEvent;
    pool.publish(REQUIRED_RELAY, { ...forged, sig: '00'.repeat(64) });
    expect(listener.all().some((event) => event.tags.some((tag) => tag[1] === 'cup'))).toBe(false);
    listener.close();
  });

  it('is not live when only one non-required relay reached EOSE', async () => {
    const pool = fakePool(new Map(), new Set([OFFER_RELAYS[1] ?? '']));
    const listener = new CatalogListener({
      pool,
      relays: OFFER_RELAYS,
      owner: OWNER.pubkey,
      onChange: () => undefined,
      log: () => undefined,
      now: () => T,
      storedFloor: T,
    });
    listener.watch([], []);
    await settle();
    expect(listener.gateLive()).toBe(false);
    listener.close();
  });
});

/**
 * A relay with a page cap, as public relays have: every read returns at most
 * `cap` (or the filter's smaller `limit`) of the matching events, newest
 * first, honoring `since` / `until`. A live subscription's stored part is cut
 * the same way.
 */
function cappedPool(stored: readonly NostrEvent[], cap: number) {
  const reads: Filter[] = [];
  const serve = (filter: Filter, onevent: (event: NostrEvent) => void) => {
    reads.push(filter);
    const matched = stored
      .filter((event) => matchFilter(filter, event))
      .sort((left, right) => right.created_at - left.created_at || (left.id < right.id ? -1 : 1))
      .slice(0, Math.min(cap, filter.limit ?? cap));
    for (const event of matched) {
      onevent(event);
    }
  };
  return {
    reads,
    subscribe(
      _relays: string[],
      filter: Filter,
      params: { onevent: (event: NostrEvent) => void; oneose?: () => void },
    ) {
      queueMicrotask(() => {
        serve(filter, params.onevent);
        params.oneose?.();
      });
      return { close: () => undefined };
    },
    subscribeEose(
      _relays: string[],
      filter: Filter,
      params: { onevent: (event: NostrEvent) => void; onclose?: (reasons: string[]) => void },
    ) {
      queueMicrotask(() => {
        serve(filter, params.onevent);
        params.onclose?.(['closed automatically on eose']);
      });
      return { close: () => undefined };
    },
  };
}

/** `count` versions by `by`, at most `perSecond` in each second counting down from `newest`. */
function versionsBurst(
  by: Signer,
  prefix: string,
  count: number,
  perSecond: number,
  newest: number,
) {
  return Array.from({ length: count }, (_unused, index) =>
    version(by, `${prefix}-${index}`, '1', newest - Math.floor(index / perSecond)),
  );
}

function listedDs(events: readonly NostrEvent[]): Set<string> {
  return new Set(
    events
      .filter((event) => event.kind === KIND_PRODUCT)
      .map((event) => event.tags.find((tag) => tag[0] === 'd')?.[1] ?? ''),
  );
}

describe('paged reads of a big catalog (a relay page cap never cuts it)', () => {
  // 600 versions by the catalog key at 100 a second (askr's sync rate), and 150 by the
  // store in the newest second: that second alone holds a full page.
  const catalogVersions = versionsBurst(CATALOG_KEY, 'k', 600, 100, T - 10);
  const storeVersions = versionsBurst(STORE, 's', 150, 150, T - 10);
  const big = [
    authorization(KIND_STORE_AUTH, STORE.pubkey),
    authorization(KIND_CATALOG_AUTH, CATALOG_KEY.pubkey),
    payto(),
    ...catalogVersions,
    ...storeVersions,
  ];

  it('reads every writer version through every page and a full second author by author', async () => {
    const pool = cappedPool(big, CATALOG_PAGE_LIMIT);
    const read = await readOwnerCatalog(pool, [REQUIRED_RELAY], OWNER.pubkey, T);
    expect(read.ok).toBe(true);
    expect(read.ok && listedDs(read.events).size).toBe(750);
    // The second holding a page was read one author at a time.
    expect(
      pool.reads.some(
        (filter) =>
          filter.since === T - 10 && filter.until === T - 10 && filter.authors?.length === 1,
      ),
    ).toBe(true);
    // One unpaged read of the same filter gets one page only: the cap is real.
    const once: NostrEvent[] = [];
    pool.subscribeEose(
      [REQUIRED_RELAY],
      { kinds: [KIND_PRODUCT] },
      { onevent: (event) => once.push(event) },
    );
    await settle();
    expect(once).toHaveLength(CATALOG_PAGE_LIMIT);
  });

  it('refuses a read where one author holds a full page in one second (it cannot be read in full)', async () => {
    const flood = versionsBurst(CATALOG_KEY, 'f', CATALOG_PAGE_LIMIT, CATALOG_PAGE_LIMIT, T - 10);
    const pool = cappedPool(flood, CATALOG_PAGE_LIMIT);
    expect(
      await readPaged(
        pool,
        REQUIRED_RELAY,
        { kinds: [KIND_PRODUCT], authors: [CATALOG_KEY.pubkey] },
        () => undefined,
      ),
    ).toBe(false);
    // One event fewer in that second fits a page: read in full.
    const fits = cappedPool(flood.slice(1), CATALOG_PAGE_LIMIT);
    const seen: NostrEvent[] = [];
    expect(
      await readPaged(
        fits,
        REQUIRED_RELAY,
        { kinds: [KIND_PRODUCT], authors: [CATALOG_KEY.pubkey] },
        (event) => seen.push(event),
      ),
    ).toBe(true);
    expect(new Set(seen.map((event) => event.id)).size).toBe(CATALOG_PAGE_LIMIT - 1);
  });

  it('the watcher holds every version and is live only after the paged reads', async () => {
    const pool = cappedPool(big, CATALOG_PAGE_LIMIT);
    let changes = 0;
    const listener = new CatalogListener({
      pool,
      relays: [REQUIRED_RELAY],
      owner: OWNER.pubkey,
      onChange: () => {
        changes += 1;
      },
      log: () => undefined,
      now: () => T,
      storedFloor: T - 100,
    });
    listener.watch([STORE.pubkey, CATALOG_KEY.pubkey], [STORE.pubkey, CATALOG_KEY.pubkey]);
    for (let turn = 0; turn < 40 && !listener.gateLive(); turn += 1) {
      await settle();
    }
    expect(listener.gateLive()).toBe(true);
    expect(listedDs(listener.all()).size).toBe(750);
    expect(changes).toBeGreaterThan(0);
    // The oldest version (only a paged read reaches it) is held, seen at max(created_at, floor).
    const oldest = catalogVersions.at(-1);
    expect(oldest?.created_at).toBe(T - 15);
    expect(oldest && listener.firstSeen(oldest.id)).toBe(T - 15);
    listener.close();
  });
});
