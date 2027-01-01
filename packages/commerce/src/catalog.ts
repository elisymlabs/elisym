/**
 * The owner catalog: one catalog per owner key O, written by every key O
 * authorizes (catalog keys K by 30497, store keys S by 30490), computed by each
 * reader from the relays - per `d`, the newest word across those writers.
 *
 * A leaf module, the only implementation every reader calls: no buyer code, no
 * payment registry and no `@noble`, so a widget bundle can import it.
 */
import Decimal from 'decimal.js-light';
import type { Filter, NostrEvent } from 'nostr-tools';
import {
  KIND_CATALOG_AUTH,
  KIND_DELETION,
  KIND_PAYTO,
  KIND_PRODUCT,
  KIND_STORE_AUTH,
  KIND_STORE_PROFILE,
  MAX_CATALOG_WRITERS,
  MAX_FUTURE_SKEW_SECS,
  PURCHASABLE_VISIBILITIES,
} from './constants';
import { type Product, isCatalogD, parseProduct } from './events/listing';
import { resolveStoreAuth, storeAuthAddress } from './events/store-auth';
import { parseStoreProfile } from './events/store-profile';
import { isLapsed, newestSigned } from './newest';
import { HEX_PUBKEY_RE, nowSecs, tagValue, tagValues } from './tags';
import { isEventShaped, isGenuineEvent } from './verify';

export type CatalogNetwork = 'mainnet' | 'devnet';

/**
 * The network of each chain a payout can name (CAIP-2), so a catalog reader
 * tells mainnet from devnet without the payment registry. A test keeps it equal
 * to `@elisym/pay-core`'s `CHAINS`.
 */
export const CHAIN_NETWORKS: Readonly<Record<string, CatalogNetwork>> = {
  'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp': 'mainnet',
  'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1': 'devnet',
  'eip155:4217': 'mainnet',
  'eip155:42431': 'devnet',
  'eip155:1': 'mainnet',
  'eip155:11155111': 'devnet',
  'eip155:42161': 'mainnet',
  'eip155:421614': 'devnet',
  'eip155:8453': 'mainnet',
  'eip155:84532': 'devnet',
};

/** PayCore's price shape: up to 9 integer digits and 6 decimals, no sign, no leading zeros. */
export const PAYABLE_PRICE_RE = /^(0|[1-9]\d{0,8})(\.\d{1,6})?$/;

/** Values per filter field (`authors`, `#d`, `#a`) when a read is split into several filters. */
export const CATALOG_FILTER_CHUNK = 16;

const CAIP19_RE = /^([a-z0-9-]{3,8}:[-_a-zA-Z0-9]{1,32})\/(token|erc20):([-.%a-zA-Z0-9]{1,128})$/;
const EVM_WIRE_ADDRESS_RE = /^0x[0-9a-f]{40}$/;
const USD = 'USD';

function chunked<T>(items: readonly T[], size: number = CATALOG_FILTER_CHUNK): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    chunks.push(items.slice(start, start + size));
  }
  return chunks;
}

// ---------------------------------------------------------------------------
// Writers

/** The keys the owner's 30497 and 30490 events name (their `d`), whatever those events say now. */
export function authorityCandidates(events: readonly NostrEvent[], owner: string): string[] {
  const keys = new Set<string>();
  for (const event of events) {
    if (
      !isEventShaped(event) ||
      event.pubkey !== owner ||
      (event.kind !== KIND_CATALOG_AUTH && event.kind !== KIND_STORE_AUTH)
    ) {
      continue;
    }
    const key = tagValue(event.tags, 'd');
    if (key !== undefined && HEX_PUBKEY_RE.test(key)) {
      keys.add(key);
    }
  }
  return [...keys].sort();
}

/**
 * Every key the owner currently authorizes under `kind` (30497 or 30490), with
 * full revocation, NIP-09 deletion and NIP-40 expiry semantics. A malformed
 * relay entry is skipped, never read.
 */
export function activeAuthorizedKeys(
  events: readonly NostrEvent[],
  owner: string,
  now: number,
  kind: number,
): Set<string> {
  const candidates = new Set<string>();
  for (const event of events) {
    if (!isEventShaped(event) || event.pubkey !== owner || event.kind !== kind) {
      continue;
    }
    const key = tagValue(event.tags, 'd');
    if (key !== undefined && HEX_PUBKEY_RE.test(key)) {
      candidates.add(key);
    }
  }
  return new Set(
    [...candidates].filter(
      (key) => resolveStoreAuth(events, owner, key, now, kind).status === 'active',
    ),
  );
}

export type CatalogWriters =
  | {
      ok: true;
      /** Every writer: the union of the two sets below. */
      writers: ReadonlySet<string>;
      /** Keys with an active 30497 (Askr's server K, self-host and agent keys). */
      catalogKeys: ReadonlySet<string>;
      /** Keys with an active 30490 (PayCore stores S). */
      storeKeys: ReadonlySet<string>;
    }
  | { ok: false; refusal: 'too_many_writers'; count: number };

/**
 * `W(O, now)`: the keys that write the owner's catalog. Authority deletions
 * must be in `events` (read by chunked `#a`, {@link authorityDeletionFilters}).
 * More than {@link MAX_CATALOG_WRITERS} fails closed, never truncated.
 */
export function catalogWriters(
  events: readonly NostrEvent[],
  owner: string,
  now: number = nowSecs(),
): CatalogWriters {
  const catalogKeys = activeAuthorizedKeys(events, owner, now, KIND_CATALOG_AUTH);
  const storeKeys = activeAuthorizedKeys(events, owner, now, KIND_STORE_AUTH);
  const writers = new Set([...catalogKeys, ...storeKeys]);
  if (writers.size > MAX_CATALOG_WRITERS) {
    return { ok: false, refusal: 'too_many_writers', count: writers.size };
  }
  return { ok: true, writers, catalogKeys, storeKeys };
}

/**
 * Throw when the owner revoked `key` under `kind` (a `mode` revoked or a NIP-09
 * deletion of its address): a revoked key is never authorized again. Every
 * signing path that writes a 30497 or 30490 calls this first.
 */
export function assertNotRevoked(
  events: readonly NostrEvent[],
  owner: string,
  key: string,
  kind: number,
): void {
  if (resolveStoreAuth(events, owner, key, nowSecs(), kind).status === 'revoked') {
    throw new Error(
      `The owner revoked ${key} (kind ${kind}); a revoked key is never authorized again - use a new key`,
    );
  }
}

// ---------------------------------------------------------------------------
// Listings

export type OwnerListingRemoval = 'deleted' | 'hidden' | 'expired' | 'unparseable';

export type OwnerListing =
  | {
      status: 'listed';
      d: string;
      /** The writer whose version won. */
      author: string;
      event: NostrEvent;
      listing: Product;
    }
  | {
      status: 'removed';
      d: string;
      /** `deleted`: a writer's tombstone won; otherwise the newest version itself removes `d`. */
      reason: OwnerListingRemoval;
      author: string;
      event: NostrEvent;
    };

interface DEvents {
  versions: NostrEvent[];
  tombstones: NostrEvent[];
}

interface Candidate {
  createdAt: number;
  /** A far-future tombstone counted at its own version's date: it wins that tie. */
  shifted: boolean;
  tombstone: boolean;
  event: NostrEvent;
}

/** Signature checks, once per event object (never by id: a forged copy can share one). */
function genuineChecker(): (event: NostrEvent) => boolean {
  const verdicts = new WeakMap<NostrEvent, boolean>();
  return (event) => {
    const known = verdicts.get(event);
    if (known !== undefined) {
      return known;
    }
    const verdict = isGenuineEvent(event);
    verdicts.set(event, verdict);
    return verdict;
  };
}

const LISTING_ADDRESS_PREFIX = `${KIND_PRODUCT}:`;

/** The `d`s a deletion by `author` names among its OWN listing addresses. */
function ownDeletedDs(event: NostrEvent): string[] {
  const prefix = `${LISTING_ADDRESS_PREFIX}${event.pubkey}:`;
  return tagValues(event.tags, 'a')
    .filter((address) => address.startsWith(prefix))
    .map((address) => address.slice(prefix.length))
    .filter((d) => isCatalogD(d));
}

function collect(
  events: readonly NostrEvent[],
  writers: ReadonlySet<string>,
  now: number,
  onlyD?: string,
): Map<string, DEvents> {
  const byD = new Map<string, DEvents>();
  const entryFor = (d: string): DEvents => {
    let entry = byD.get(d);
    if (entry === undefined) {
      entry = { versions: [], tombstones: [] };
      byD.set(d, entry);
    }
    return entry;
  };
  for (const event of events) {
    if (!isEventShaped(event) || !writers.has(event.pubkey)) {
      continue;
    }
    if (event.kind === KIND_PRODUCT) {
      const d = tagValue(event.tags, 'd');
      if (
        d === undefined ||
        !isCatalogD(d) ||
        (onlyD !== undefined && d !== onlyD) ||
        event.created_at > now + MAX_FUTURE_SKEW_SECS
      ) {
        continue;
      }
      entryFor(d).versions.push(event);
    } else if (event.kind === KIND_DELETION) {
      for (const d of ownDeletedDs(event)) {
        if (onlyD === undefined || d === onlyD) {
          entryFor(d).tombstones.push(event);
        }
      }
    }
  }
  return byD;
}

function newestFirst(left: Candidate, right: Candidate): number {
  if (left.createdAt !== right.createdAt) {
    return right.createdAt - left.createdAt;
  }
  if (left.shifted !== right.shifted) {
    return left.shifted ? -1 : 1;
  }
  if (left.event.id === right.event.id) {
    return 0;
  }
  return left.event.id < right.event.id ? -1 : 1;
}

function resolveD(
  d: string,
  entry: DEvents,
  now: number,
  genuine: (event: NostrEvent) => boolean,
): OwnerListing | undefined {
  const horizon = now + MAX_FUTURE_SKEW_SECS;
  const tombstones = entry.tombstones.filter((tombstone) => genuine(tombstone));
  // A tombstone removes its own author's versions dated at or before it, with no future limit.
  const removedByOwn = (version: NostrEvent): boolean =>
    tombstones.some(
      (tombstone) =>
        tombstone.pubkey === version.pubkey && tombstone.created_at >= version.created_at,
    );
  const candidates: Candidate[] = entry.versions
    .filter((version) => !removedByOwn(version))
    .map((version) => ({
      createdAt: version.created_at,
      shifted: false,
      tombstone: false,
      event: version,
    }));
  for (const tombstone of tombstones) {
    if (tombstone.created_at <= horizon) {
      candidates.push({
        createdAt: tombstone.created_at,
        shifted: false,
        tombstone: true,
        event: tombstone,
      });
      continue;
    }
    // Beyond the window it counts against other writers only at the date of the
    // newest own version it removes (every own version is within the window):
    // neither bringing back an older foreign version nor freezing the `d`.
    const ownDates = entry.versions
      .filter((version) => version.pubkey === tombstone.pubkey && genuine(version))
      .map((version) => version.created_at);
    if (ownDates.length > 0) {
      candidates.push({
        createdAt: Math.max(...ownDates),
        shifted: true,
        tombstone: true,
        event: tombstone,
      });
    }
  }
  candidates.sort(newestFirst);
  for (const candidate of candidates) {
    const { event } = candidate;
    if (candidate.tombstone) {
      return { status: 'removed', d, reason: 'deleted', author: event.pubkey, event };
    }
    if (!genuine(event)) {
      continue;
    }
    if (isLapsed(event, now)) {
      return { status: 'removed', d, reason: 'expired', author: event.pubkey, event };
    }
    const listing = parseProduct(event);
    if (listing === undefined) {
      return { status: 'removed', d, reason: 'unparseable', author: event.pubkey, event };
    }
    if (listing.visibility === 'hidden') {
      return { status: 'removed', d, reason: 'hidden', author: event.pubkey, event };
    }
    return { status: 'listed', d, author: event.pubkey, event, listing };
  }
  return undefined;
}

/**
 * The owner catalog's word on `d`: the newest of the writers' versions and
 * counted tombstones (`created_at`, ties by lowest id). `undefined` when no
 * writer has a word on it. A removal is final: never a fallback to an older version.
 */
export function ownerListing(
  events: readonly NostrEvent[],
  writers: ReadonlySet<string>,
  d: string,
  now: number = nowSecs(),
): OwnerListing | undefined {
  if (!isCatalogD(d)) {
    return undefined;
  }
  const entry = collect(events, writers, now, d).get(d);
  return entry === undefined ? undefined : resolveD(d, entry, now, genuineChecker());
}

/** {@link ownerListing} for every `d` any writer has a word on. */
export function ownerCatalog(
  events: readonly NostrEvent[],
  writers: ReadonlySet<string>,
  now: number = nowSecs(),
): Map<string, OwnerListing> {
  const genuine = genuineChecker();
  const catalog = new Map<string, OwnerListing>();
  for (const [d, entry] of collect(events, writers, now)) {
    const resolved = resolveD(d, entry, now, genuine);
    if (resolved !== undefined) {
      catalog.set(d, resolved);
    }
  }
  return catalog;
}

// ---------------------------------------------------------------------------
// Filters

/** The owner's 30497 and 30490 events, every `d` (no `#d`). */
export function authorityFilters(owner: string): Filter[] {
  return [{ kinds: [KIND_CATALOG_AUTH, KIND_STORE_AUTH], authors: [owner] }];
}

/**
 * NIP-09 deletions of the owner's authorizations of `keys`, by chunked `#a`
 * (`30497:O:<key>` and `30490:O:<key>`): never an unfiltered kind 5 read, which
 * a relay page cap could cut and so fail open.
 */
export function authorityDeletionFilters(owner: string, keys: readonly string[]): Filter[] {
  const addresses = keys.flatMap((key) => [
    storeAuthAddress(owner, key, KIND_CATALOG_AUTH),
    storeAuthAddress(owner, key, KIND_STORE_AUTH),
  ]);
  return chunked(addresses).map((chunk) => ({
    kinds: [KIND_DELETION],
    authors: [owner],
    '#a': chunk,
  }));
}

/** The writers' 30402 listings and their deletions, for `ds` when given (`#d` / `#a`), else every `d`. */
export function writerListingFilters(writers: readonly string[], ds?: readonly string[]): Filter[] {
  const filters: Filter[] = [];
  for (const authors of chunked(writers)) {
    if (ds === undefined) {
      filters.push({ kinds: [KIND_PRODUCT], authors }, { kinds: [KIND_DELETION], authors });
      continue;
    }
    for (const dChunk of chunked(ds)) {
      filters.push({ kinds: [KIND_PRODUCT], authors, '#d': dChunk });
    }
    const addresses = authors.flatMap((author) =>
      ds.map((d) => `${LISTING_ADDRESS_PREFIX}${author}:${d}`),
    );
    for (const addressChunk of chunked(addresses)) {
      filters.push({ kinds: [KIND_DELETION], authors, '#a': addressChunk });
    }
  }
  return filters;
}

export type CatalogFilters =
  | { ok: true; filters: Filter[] }
  | { ok: false; refusal: 'too_many_writers'; count: number };

/**
 * Everything one owner catalog is computed from: O's 30497 and 30490 and their
 * deletions, the writers' 30402 and their deletions (for `ds` when given).
 * More than {@link MAX_CATALOG_WRITERS} writers fails closed.
 */
export function ownerCatalogFilters(
  owner: string,
  writers: Iterable<string>,
  ds?: readonly string[],
): CatalogFilters {
  const keys = [...new Set(writers)].sort();
  if (keys.length > MAX_CATALOG_WRITERS) {
    return { ok: false, refusal: 'too_many_writers', count: keys.length };
  }
  return {
    ok: true,
    filters: [
      ...authorityFilters(owner),
      ...authorityDeletionFilters(owner, keys),
      ...writerListingFilters(keys, ds),
    ],
  };
}

// ---------------------------------------------------------------------------
// Payable

/** One coin the owner's 10133 names, as far as a catalog reader checks it. */
export interface PaytoAsset {
  caip19: string;
  network: CatalogNetwork;
}

function expectedNamespace(caip2: string): 'token' | 'erc20' | undefined {
  if (caip2.startsWith('solana:')) {
    return 'token';
  }
  return caip2.startsWith('eip155:') ? 'erc20' : undefined;
}

/**
 * The coins a 10133's `accept` tags name, each once: a CAIP-19 shape on a
 * known chain. No proof or address check and no coin registry - that is
 * `parsePayto`'s job when paying; a catalog reader only needs what is offered.
 * The caller picked the owner's newest genuine 10133.
 */
export function paytoAssets(event: Pick<NostrEvent, 'kind' | 'tags'>): PaytoAsset[] {
  if (event.kind !== KIND_PAYTO) {
    return [];
  }
  const assets: PaytoAsset[] = [];
  for (const caip19 of tagValues(event.tags, 'accept')) {
    const match = CAIP19_RE.exec(caip19);
    const caip2 = match?.[1];
    const namespace = match?.[2];
    const reference = match?.[3];
    if (caip2 === undefined || namespace === undefined || reference === undefined) {
      continue;
    }
    const network = Object.hasOwn(CHAIN_NETWORKS, caip2) ? CHAIN_NETWORKS[caip2] : undefined;
    if (network === undefined || expectedNamespace(caip2) !== namespace) {
      continue;
    }
    if (namespace === 'erc20' && !EVM_WIRE_ADDRESS_RE.test(reference)) {
      continue;
    }
    if (!assets.some((asset) => asset.caip19 === caip19)) {
      assets.push({ caip19, network });
    }
  }
  return assets;
}

export type PayabilityRefusal =
  | 'not_on_sale'
  | 'expired'
  | 'not_usd'
  | 'bad_price'
  | 'subscription'
  | 'variants'
  | 'no_coins'
  | 'mixed_networks';

export type ListingPayability =
  | { payable: true; coins: PaytoAsset[]; network: CatalogNetwork }
  | { payable: false; reason: PayabilityRefusal };

export type PayableFields = Pick<
  Product,
  'visibility' | 'price' | 'variantTags' | 'accept' | 'expiresAt'
>;

/**
 * Whether PayCore can sell `listing` (the owner catalog's winning version) in
 * the owner's coins `assets` ({@link paytoAssets}), and in which: on sale or
 * pre-order, a one-off USD price above 0 in PayCore's shape, no options,
 * variants or `price-from`, and the 10133 coins (cut to `accept` when the
 * listing has one) all on one network.
 */
export function listingPayability(
  listing: PayableFields,
  assets: readonly PaytoAsset[],
  now: number = nowSecs(),
): ListingPayability {
  if (!PURCHASABLE_VISIBILITIES.some((visibility) => visibility === listing.visibility)) {
    return { payable: false, reason: 'not_on_sale' };
  }
  if (listing.expiresAt !== undefined && listing.expiresAt <= now) {
    return { payable: false, reason: 'expired' };
  }
  if (listing.price.currency !== USD) {
    return { payable: false, reason: 'not_usd' };
  }
  if (!PAYABLE_PRICE_RE.test(listing.price.amount) || !new Decimal(listing.price.amount).gt(0)) {
    return { payable: false, reason: 'bad_price' };
  }
  if (listing.price.frequency !== undefined) {
    return { payable: false, reason: 'subscription' };
  }
  if (listing.variantTags) {
    return { payable: false, reason: 'variants' };
  }
  const accepted = new Set(listing.accept);
  const coins =
    accepted.size === 0 ? [...assets] : assets.filter((asset) => accepted.has(asset.caip19));
  const [first] = coins;
  if (first === undefined) {
    return { payable: false, reason: 'no_coins' };
  }
  if (coins.some((coin) => coin.network !== first.network)) {
    return { payable: false, reason: 'mixed_networks' };
  }
  return { payable: true, coins, network: first.network };
}

/** {@link listingPayability} as a yes or no: the one predicate every reader shows Buy by. */
export function isPayableListing(
  listing: PayableFields,
  assets: readonly PaytoAsset[],
  now: number = nowSecs(),
): boolean {
  return listingPayability(listing, assets, now).payable;
}

// ---------------------------------------------------------------------------
// Selling store

/** Whether `store`'s newest profile declares the catalog capability and names `owner`. */
function sellsOwnerCatalog(
  events: readonly NostrEvent[],
  owner: string,
  store: string,
  now: number,
): boolean {
  const profileEvent = newestSigned(events, KIND_STORE_PROFILE, store, now);
  if (profileEvent === undefined || isLapsed(profileEvent, now)) {
    return false;
  }
  const profile = parseStoreProfile(profileEvent);
  return profile !== undefined && profile.catalog && profile.ownerPubkey === owner;
}

/**
 * The store that sells the owner catalog: `preferred` (the config's
 * `catalogKey`) when it is an active 30490 key whose profile declares
 * `['catalog', '1']` and names the owner, otherwise the lowest such key.
 * Never a store without the capability or naming another owner.
 */
export function sellingStore(
  events: readonly NostrEvent[],
  owner: string,
  now: number = nowSecs(),
  preferred?: string,
): string | undefined {
  const capable = [...activeAuthorizedKeys(events, owner, now, KIND_STORE_AUTH)]
    .filter((store) => sellsOwnerCatalog(events, owner, store, now))
    .sort();
  if (preferred !== undefined && capable.includes(preferred)) {
    return preferred;
  }
  return capable[0];
}
