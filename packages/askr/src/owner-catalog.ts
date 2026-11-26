/**
 * The owner catalog as Askr reads it: one catalog per owner key O, written by
 * every key O authorizes (catalog keys by 30497, PayCore stores by 30490). The
 * rules are commerce's (`catalogWriters`, `ownerCatalog`, `sellingStore`,
 * `isPayableListing`); this module only reads the events they need and turns
 * the winning versions into catalog items.
 */
import {
  CATALOG_FILTER_CHUNK,
  type CatalogWriters,
  KIND_CATALOG_AUTH,
  KIND_DELETION,
  KIND_PAYTO,
  KIND_PRODUCT,
  KIND_STORE_AUTH,
  KIND_STORE_PROFILE,
  type OwnerListing,
  type PaytoAsset,
  authorityCandidates,
  authorityDeletionFilters,
  catalogWriters,
  newestSigned,
  nowSecs,
  ownerCatalog,
  ownerListing,
  paytoAssets,
  sellingStore,
  tagValue,
} from '@elisym/commerce';
import type { Filter, NostrEvent } from 'nostr-tools';
import { type CatalogItem, parseCatalogItem } from './events/catalog-item';

/** A history read of `filters`, whole or it rejects. */
export type CatalogQuery = (filters: Filter[]) => Promise<NostrEvent[]>;

/** Listing addresses per `#a` filter: keeps each REQ well under a relay's message size limit. */
export const LISTING_ADDRESSES_PER_FILTER = 100;

function chunked<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    chunks.push(items.slice(start, start + size));
  }
  return chunks;
}

/** The owner's catalog authority (30497, 30490) and payout list (10133), every `d`. */
export function ownerAuthorityFilters(owner: string): Filter[] {
  return [{ kinds: [KIND_CATALOG_AUTH, KIND_STORE_AUTH, KIND_PAYTO], authors: [owner] }];
}

/**
 * What the first read's authorizations name next: their NIP-09 deletions by
 * chunked `#a` (never an unfiltered kind 5 read, which a page cap could cut
 * and so fail open), and the profiles (kind 0) of the store keys, which say
 * which store sells the catalog.
 */
export function authorityFollowUpFilters(
  ownerEvents: readonly NostrEvent[],
  owner: string,
): Filter[] {
  const candidates = authorityCandidates(ownerEvents, owner);
  if (candidates.length === 0) {
    return [];
  }
  const storeCandidates = new Set<string>();
  for (const event of ownerEvents) {
    const key = tagValue(event.tags, 'd');
    if (event.pubkey === owner && event.kind === KIND_STORE_AUTH && key !== undefined) {
      storeCandidates.add(key);
    }
  }
  const stores = candidates.filter((key) => storeCandidates.has(key));
  return [
    ...authorityDeletionFilters(owner, candidates),
    ...chunked(stores, CATALOG_FILTER_CHUNK).map((authors) => ({
      kinds: [KIND_STORE_PROFILE],
      authors,
    })),
  ];
}

/** The writers' listings, for `ds` only when given. */
export function writerListingsFilters(writers: Iterable<string>, ds?: readonly string[]): Filter[] {
  const filters: Filter[] = [];
  for (const authors of chunked([...writers].sort(), CATALOG_FILTER_CHUNK)) {
    if (ds === undefined) {
      filters.push({ kinds: [KIND_PRODUCT], authors });
      continue;
    }
    for (const dChunk of chunked(ds, LISTING_ADDRESSES_PER_FILTER)) {
      filters.push({ kinds: [KIND_PRODUCT], authors, '#d': dChunk });
    }
  }
  return filters;
}

/**
 * Every writer's NIP-09 deletions of its own listing at each of `ds`, by
 * chunked `#a`: a writer's tombstone counts even when the relay kept nothing
 * of the listing it removed, so every writer is asked about every `d` in play.
 */
export function writerDeletionFilters(writers: Iterable<string>, ds: Iterable<string>): Filter[] {
  const filters: Filter[] = [];
  const dList = [...new Set(ds)].sort();
  for (const writer of [...writers].sort()) {
    const addresses = dList.map((d) => `${KIND_PRODUCT}:${writer}:${d}`);
    for (const chunk of chunked(addresses, LISTING_ADDRESSES_PER_FILTER)) {
      filters.push({ kinds: [KIND_DELETION], authors: [writer], '#a': chunk });
    }
  }
  return filters;
}

function dsOf(events: readonly NostrEvent[], writers: ReadonlySet<string>): Set<string> {
  const ds = new Set<string>();
  for (const event of events) {
    const d = tagValue(event.tags, 'd');
    if (event.kind === KIND_PRODUCT && writers.has(event.pubkey) && d !== undefined) {
      ds.add(d);
    }
  }
  return ds;
}

export type OwnerCatalogRead =
  | {
      ok: true;
      /** Everything read: authority, payout list, store profiles, the writers' listings and deletions. */
      events: NostrEvent[];
      writers: Extract<CatalogWriters, { ok: true }>;
    }
  | { ok: false; refusal: 'too_many_writers'; count: number; events: NostrEvent[] };

export interface ReadOwnerCatalogOptions {
  now?: number;
  /** Only these `d`s (a card lookup); otherwise every `d` any writer lists. */
  ds?: readonly string[];
  /** More `d`s whose tombstones count (ones about to be written or hidden). */
  touched?: Iterable<string>;
}

/**
 * Read one owner catalog in four rounds: the owner's authority and payout
 * list; the authorities' deletions (chunked `#a`) and the store profiles; the
 * writers' listings; their deletions of the `d`s in play. More than 32
 * writers fails closed, nothing read past the authority.
 */
export async function readOwnerCatalog(
  query: CatalogQuery,
  owner: string,
  options: ReadOwnerCatalogOptions = {},
): Promise<OwnerCatalogRead> {
  const now = options.now ?? nowSecs();
  const ownerEvents = await query(ownerAuthorityFilters(owner));
  const followUps = authorityFollowUpFilters(ownerEvents, owner);
  const authority = [...ownerEvents, ...(followUps.length === 0 ? [] : await query(followUps))];
  const writers = catalogWriters(authority, owner, now);
  if (!writers.ok) {
    return { ok: false, refusal: writers.refusal, count: writers.count, events: authority };
  }
  if (writers.writers.size === 0) {
    return { ok: true, events: authority, writers };
  }
  const listings = await query(writerListingsFilters(writers.writers, options.ds));
  const ds = new Set(options.ds ?? dsOf(listings, writers.writers));
  for (const d of options.touched ?? []) {
    ds.add(d);
  }
  const deletions = ds.size === 0 ? [] : await query(writerDeletionFilters(writers.writers, ds));
  return { ok: true, events: [...authority, ...listings, ...deletions], writers };
}

/** What a reader needs to turn the owner catalog's winning versions into items. */
export interface CatalogContext {
  now: number;
  /** The store that sells every payable listing, when one declares the catalog capability. */
  sellingStore?: string;
  storeKeys: ReadonlySet<string>;
  assets: PaytoAsset[];
}

/** The owner's selling store and coins, from events holding its authority, profiles and 10133. */
export function catalogContext(
  events: readonly NostrEvent[],
  owner: string,
  writers: Extract<CatalogWriters, { ok: true }>,
  now: number = nowSecs(),
  /** The config's `catalogKey`: the selling store when it is a capable one (D1). */
  preferredStore?: string,
): CatalogContext {
  const payto = newestSigned(events, KIND_PAYTO, owner, now);
  const store = sellingStore(events, owner, now, preferredStore);
  return {
    now,
    ...(store === undefined ? {} : { sellingStore: store }),
    storeKeys: writers.storeKeys,
    assets: payto === undefined ? [] : paytoAssets(payto),
  };
}

/** The item an owner-catalog word shows, or none (removed, or not shown by Askr). */
export function catalogItemOf(
  listing: OwnerListing | undefined,
  context: CatalogContext,
): CatalogItem | undefined {
  if (listing?.status !== 'listed') {
    return undefined;
  }
  return parseCatalogItem(listing.event, {
    now: context.now,
    ...(context.sellingStore === undefined ? {} : { sellingStore: context.sellingStore }),
    storeKeys: context.storeKeys,
    assets: context.assets,
  });
}

export type OwnerCatalogItems =
  | {
      ok: true;
      items: CatalogItem[];
      /** The owner catalog's word on every `d` a writer has one on, removals included. */
      listings: Map<string, OwnerListing>;
      writers: Extract<CatalogWriters, { ok: true }>;
      context: CatalogContext;
    }
  | { ok: false; refusal: 'too_many_writers'; count: number };

/**
 * The items of the owner catalog in `events`: per `d`, the newest version
 * across the writers, shown when Askr shows it, payable when PayCore can sell
 * it in the owner's coins through its selling store.
 */
export function ownerCatalogItems(
  events: readonly NostrEvent[],
  owner: string,
  now: number = nowSecs(),
  preferredStore?: string,
): OwnerCatalogItems {
  const writers = catalogWriters(events, owner, now);
  if (!writers.ok) {
    return writers;
  }
  const context = catalogContext(events, owner, writers, now, preferredStore);
  const listings = ownerCatalog(events, writers.writers, now);
  const items: CatalogItem[] = [];
  for (const listing of listings.values()) {
    const item = catalogItemOf(listing, context);
    if (item !== undefined) {
      items.push(item);
    }
  }
  return { ok: true, items, listings, writers, context };
}

/** {@link ownerCatalogItems} for one `d`. */
export function ownerCatalogItem(
  events: readonly NostrEvent[],
  owner: string,
  d: string,
  now: number = nowSecs(),
  preferredStore?: string,
): CatalogItem | undefined {
  const writers = catalogWriters(events, owner, now);
  if (!writers.ok) {
    return undefined;
  }
  return catalogItemOf(
    ownerListing(events, writers.writers, d, now),
    catalogContext(events, owner, writers, now, preferredStore),
  );
}
