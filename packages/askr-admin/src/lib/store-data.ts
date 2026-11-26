import {
  D_TAG_RE,
  type CatalogItem,
  type CatalogItemInput,
  type CatalogQuery,
  KIND_CATALOG_AUTH,
  KIND_POLICY,
  type OwnerCatalogItems,
  type OwnerCatalogRead,
  type PendingForeignVersion,
  type Policy,
  type StoreConfig,
  authorityFollowUpFilters,
  configCandidates,
  delegateConfigFilters,
  ownerAuthorityFilters,
  ownerCatalogItems,
  parseCatalogItem,
  parsePolicy,
  readCatalogAuthority,
  readConfigDelegates,
  readOwnerCatalog,
  storeConfigFilters,
} from '@elisym/askr';
import {
  type CatalogWriters,
  KIND_DELETION,
  KIND_PRODUCT,
  MAX_FUTURE_SKEW_SECS,
  type OwnerListing,
  catalogWriters,
  newestDeletion,
  ownerCatalog,
  tagValues,
} from '@elisym/commerce';
import type { NostrEvent } from 'nostr-tools';
import { verifyEvent } from 'nostr-tools/pure';
import type { CatalogRead } from './catalog-writer';
import { type PayCoreStoreAuth, payCoreStoresOf } from './paycore';
import type { RelayReader } from './relay';

function dOf(event: NostrEvent): string | undefined {
  return event.tags.find((tag) => tag[0] === 'd')?.[1];
}

/** Newer first; at the same second the lower id wins (NIP-01). */
function isNewer(candidate: NostrEvent, current: NostrEvent): boolean {
  return (
    candidate.created_at > current.created_at ||
    (candidate.created_at === current.created_at && candidate.id < current.id)
  );
}

function nowSecs(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * Signed events of `author` of `kind`, newest per `d`. An event dated further
 * ahead than clock skew explains is left out, so a future-dated one cannot
 * shadow the real newest.
 */
export function newestByD(
  events: readonly NostrEvent[],
  kind: number,
  author: string,
  now: number = nowSecs(),
): NostrEvent[] {
  const newest = new Map<string, NostrEvent>();
  for (const event of events) {
    const d = dOf(event);
    if (
      event.kind !== kind ||
      event.pubkey !== author ||
      d === undefined ||
      event.created_at > now + MAX_FUTURE_SKEW_SECS ||
      !verifyEvent(event)
    ) {
      continue;
    }
    const current = newest.get(d);
    if (current === undefined || isNewer(event, current)) {
      newest.set(d, event);
    }
  }
  return [...newest.values()];
}

/**
 * Whether a deletion by the author names the event's address at or after it,
 * read as the assistant's server reads it: the newest signed one, not dated
 * past the clock skew.
 */
function deleted(event: NostrEvent, deletions: readonly NostrEvent[], now: number): boolean {
  const address = `${event.kind}:${event.pubkey}:${dOf(event) ?? ''}`;
  const deletion = newestDeletion(deletions, address, event.pubkey, now);
  return deletion !== undefined && deletion.created_at >= event.created_at;
}

/**
 * The store's config as the relay holds it: none, the newest one, or a newest
 * one that does not parse (then the newest that does, if the relay kept one).
 * Candidates are the owner's configs and its active delegates' (1.3).
 */
export type ConfigRead =
  | { state: 'none' }
  | { state: 'ok'; config: StoreConfig; id: string }
  | {
      state: 'unreadable';
      newestAt: number;
      fallback: StoreConfig | undefined;
      /** The event `fallback` was read from. */
      fallbackId: string | undefined;
    };

export async function readConfig(
  reader: RelayReader,
  owner: string,
  now: number = nowSecs(),
): Promise<ConfigRead> {
  const events = await readConfigEvents(reader, owner, now);
  const [newest, ...older] = configCandidates(events, owner, { now, isGenuine: verifyEvent });
  if (newest === undefined) {
    return { state: 'none' };
  }
  if (newest.config !== undefined) {
    return { state: 'ok', config: newest.config, id: newest.event.id };
  }
  const fallback = older.find((candidate) => candidate.config !== undefined);
  return {
    state: 'unreadable',
    newestAt: newest.event.created_at,
    fallback: fallback?.config,
    fallbackId: fallback?.event.id,
  };
}

/**
 * The owner's configs, delegations and deletions, then its active delegates'
 * configs and deletions when it has any (1.3). The owner's deletions of its
 * own config are not applied here: the admin shows a deleted config, as it
 * always has.
 */
async function readConfigEvents(
  reader: RelayReader,
  owner: string,
  now: number,
): Promise<NostrEvent[]> {
  const ownerEvents = (
    await Promise.all(storeConfigFilters(owner).map((filter) => reader.query(filter)))
  ).flat();
  const delegates = readConfigDelegates(ownerEvents, owner, now);
  if (delegates.length === 0) {
    return ownerEvents;
  }
  const delegateEvents = (
    await Promise.all(delegateConfigFilters(delegates).map((filter) => reader.query(filter)))
  ).flat();
  return [...ownerEvents, ...delegateEvents];
}

export interface AuthorityRead {
  /** The catalog keys the owner authorizes now (1.2). */
  keys: Set<string>;
  /** The date of the newest 30497 per key: a new one for that key must be dated after it. */
  newestAt: Map<string, number>;
  /** The PayCore store keys the owner signed a 30490 for, newest first (C7). */
  stores: PayCoreStoreAuth[];
  /**
   * The keys that write the owner catalog now (active 30497 and 30490 keys),
   * or the refusal when the owner authorizes more than a reader reads.
   */
  writers: CatalogWriters;
  /**
   * The owner's authorizations, payout list, their deletions and the store
   * profiles, as read: what `assertNotRevoked` checks a new 30497 against (D10).
   */
  events: NostrEvent[];
}

/** `reader`'s reads, one filter at a time, as one query; only signature-checked events. */
function catalogQueryOf(reader: RelayReader): CatalogQuery {
  return async (filters) => {
    const events: NostrEvent[] = [];
    for (const filter of filters) {
      events.push(...(await reader.query(filter)));
    }
    return events.filter((event) => verifyEvent(event));
  };
}

/**
 * The owner's authorizations, signature checked (the shared reader does not
 * check signatures). Their deletions are read by chunked `#a`, never by an
 * unfiltered kind 5 read a page cap could cut.
 */
export async function readAuthority(
  reader: RelayReader,
  owner: string,
  now: number = nowSecs(),
): Promise<AuthorityRead> {
  const query = catalogQueryOf(reader);
  const ownerEvents = await query(ownerAuthorityFilters(owner));
  const followUps = authorityFollowUpFilters(ownerEvents, owner);
  const events = [...ownerEvents, ...(followUps.length === 0 ? [] : await query(followUps))];
  const newestAt = new Map<string, number>();
  for (const event of newestByD(events, KIND_CATALOG_AUTH, owner, now)) {
    const key = dOf(event);
    if (key !== undefined) {
      newestAt.set(key, event.created_at);
    }
  }
  return {
    keys: readCatalogAuthority(events, owner, now),
    newestAt,
    stores: payCoreStoresOf(events, owner, now),
    writers: catalogWriters(events, owner, now),
    events,
  };
}

/**
 * The owner catalog as the assistant and the widget read it (owner catalog,
 * P1): per `d`, the newest version across every key the owner authorizes to
 * write, payable through its selling store. `preferredStore` is the config's
 * `catalogKey` (D1).
 */
export async function readOwnerCatalogItems(
  reader: RelayReader,
  owner: string,
  now: number = nowSecs(),
  preferredStore?: string,
): Promise<OwnerCatalogItems> {
  const read = await readOwnerCatalog(catalogQueryOf(reader), owner, { now });
  if (!read.ok) {
    return read;
  }
  return ownerCatalogItems(read.events, owner, now, preferredStore);
}

/** The owner catalog's events, read whole (authority, payout list, profiles, listings, deletions). */
export function readOwnerCatalogEvents(
  reader: RelayReader,
  owner: string,
  now: number = nowSecs(),
): Promise<OwnerCatalogRead> {
  return readOwnerCatalog(catalogQueryOf(reader), owner, { now });
}

/** The writers' refusal as the merchant reads it. */
export function tooManyWritersMessage(count: number): string {
  return `You authorize ${count} keys to write your catalog, more than a reader reads, so none of your products show. Revoke the ones you no longer use in Advanced.`;
}

/**
 * The products tab's catalog (owner catalog, P4): every product the owner
 * catalog has a version of, whichever writer wrote it, hidden ones included
 * (marked `hidden`) so they can be shown again. Saving any of them publishes it
 * as the server K, which then becomes the catalog's version.
 */
export interface OwnerProducts extends CatalogRead {
  /** Products another writer's version shows: never removed by the server K's ID. */
  foreign: string[];
  /** The writer whose version each foreign product shows. */
  authors: Map<string, string>;
  /** Keys with an active 30490: PayCore stores. */
  storeKeys: ReadonlySet<string>;
  /**
   * Products the server K has its own version of while another writer's shows
   * (edited in PayCore, say): K's connector no longer updates them (D6).
   */
  overridden: string[];
  /**
   * Per product, another writer's events dated beyond the clock skew: once real
   * time reaches one, it replaces the product's version ("a pending version by <key> dated <t> will replace this").
   */
  pending: Map<string, PendingForeignVersion[]>;
}

function ownerProductOf(listing: OwnerListing, now: number): CatalogItemInput | undefined {
  if (listing.status === 'listed') {
    const item = parseCatalogItem(listing.event, { now });
    return item === undefined ? undefined : inputOfListing(item);
  }
  if (listing.reason !== 'hidden') {
    return undefined;
  }
  const readable = {
    ...listing.event,
    tags: listing.event.tags.map((tag) =>
      tag[0] === 'visibility' ? ['visibility', 'on-sale'] : tag,
    ),
  };
  const item = parseCatalogItem(readable, { now });
  return item === undefined ? undefined : inputOfListing(item, true);
}

/** Other writers' versions and tombstones of each `d` dated beyond the clock skew. */
export function pendingForeignOf(
  events: readonly NostrEvent[],
  writers: ReadonlySet<string>,
  serverKey: string,
  now: number,
): Map<string, PendingForeignVersion[]> {
  const horizon = now + MAX_FUTURE_SKEW_SECS;
  const pending = new Map<string, PendingForeignVersion[]>();
  const note = (entry: PendingForeignVersion) => {
    pending.set(entry.d, [...(pending.get(entry.d) ?? []), entry]);
  };
  for (const event of events) {
    if (
      event.pubkey === serverKey ||
      !writers.has(event.pubkey) ||
      event.created_at <= horizon ||
      !verifyEvent(event)
    ) {
      continue;
    }
    if (event.kind === KIND_PRODUCT) {
      const d = dOf(event);
      if (d !== undefined) {
        note({ d, key: event.pubkey, createdAt: event.created_at, kind: 'version' });
      }
    } else if (event.kind === KIND_DELETION) {
      const prefix = `${KIND_PRODUCT}:${event.pubkey}:`;
      for (const address of tagValues(event.tags, 'a')) {
        if (address.startsWith(prefix)) {
          note({
            d: address.slice(prefix.length),
            key: event.pubkey,
            createdAt: event.created_at,
            kind: 'deletion',
          });
        }
      }
    }
  }
  return pending;
}

/** {@link readOwnerProducts} from events already read. */
export function ownerProductsOf(
  events: readonly NostrEvent[],
  writers: Extract<CatalogWriters, { ok: true }>,
  serverKey: string,
  now: number,
): OwnerProducts {
  const words = ownerCatalog(events, writers.writers, now);
  const listings: CatalogItemInput[] = [];
  const foreign: string[] = [];
  const authors = new Map<string, string>();
  for (const [d, word] of words) {
    const input = ownerProductOf(word, now);
    if (input === undefined) {
      continue;
    }
    listings.push(input);
    if (word.author !== serverKey) {
      foreign.push(d);
      authors.set(d, word.author);
    }
  }
  // The server K's own product IDs, while its word is the catalog's (or no word counts yet):
  // one another writer's version shows is never removed by K's ID (D6).
  const ownIds = writers.writers.has(serverKey) ? listedIdsOf(events, serverKey, now) : [];
  const ids = ownIds.filter((d) => {
    const word = words.get(d);
    return word === undefined || word.author === serverKey;
  });
  const others = new Set(foreign);
  return {
    listings,
    ids,
    foreign,
    authors,
    storeKeys: writers.storeKeys,
    overridden: ownIds.filter((d) => others.has(d)),
    pending: pendingForeignOf(events, writers.writers, serverKey, now),
  };
}

/**
 * The owner catalog as the products tab edits it (P4): see {@link OwnerProducts}.
 * More writers than a reader reads fails: nothing is shown or changed until some are revoked.
 */
export async function readOwnerProducts(
  reader: RelayReader,
  owner: string,
  serverKey: string,
  now: number = nowSecs(),
): Promise<OwnerProducts> {
  const read = await readOwnerCatalogEvents(reader, owner, now);
  if (!read.ok) {
    throw new Error(tooManyWritersMessage(read.count));
  }
  return ownerProductsOf(read.events, read.writers, serverKey, now);
}

/**
 * How many products in `currency` the owner catalog shows shoppers now, as
 * the assistant counts them against the plan (hidden, deleted and other
 * currencies left out); none when the owner authorizes too many writers.
 */
export async function countOwnerListed(
  reader: RelayReader,
  owner: string,
  currency: string,
  now: number = nowSecs(),
): Promise<number> {
  const catalog = await readOwnerCatalogItems(reader, owner, now);
  return catalog.ok ? catalog.items.filter((item) => item.price.currency === currency).length : 0;
}

function isHidden(event: NostrEvent): boolean {
  return event.tags.some((tag) => tag[0] === 'visibility' && tag[1] === 'hidden');
}

/**
 * Every listing of a catalog key as the editor holds it, hidden ones included
 * (marked `hidden`), so a hidden product can be shown again. The reader drops
 * hidden listings, so a hidden one is read as on sale and marked back.
 */
export async function readListings(
  reader: RelayReader,
  key: string,
  now: number = nowSecs(),
): Promise<CatalogItemInput[]> {
  return (await readCatalog(reader, key, now)).listings;
}

/** The editor's listings and every product ID the key has, from one read of the relay. */
export async function readCatalog(
  reader: RelayReader,
  key: string,
  now: number = nowSecs(),
): Promise<{ listings: CatalogItemInput[]; ids: string[] }> {
  const events = await reader.query({ kinds: [KIND_PRODUCT, KIND_DELETION], authors: [key] });
  return { listings: listingsOf(events, key, now), ids: listedIdsOf(events, key, now) };
}

function listingsOf(events: readonly NostrEvent[], key: string, now: number): CatalogItemInput[] {
  const deletions = events.filter((event) => event.kind === KIND_DELETION);
  // A deleted listing is gone, not hidden: it must not come back, count or be re-created.
  return newestByD(events, KIND_PRODUCT, key, now)
    .filter((event) => !deleted(event, deletions, now))
    .flatMap((event) => {
      const hidden = isHidden(event);
      const readable = hidden
        ? {
            ...event,
            tags: event.tags.map((tag) =>
              tag[0] === 'visibility' ? ['visibility', 'on-sale'] : tag,
            ),
          }
        : event;
      const item = parseCatalogItem(readable, { now });
      return item === undefined ? [] : [inputOfListing(item, hidden)];
    });
}

/**
 * Every product ID the key lists on the relay: a valid `d` whose newest signed
 * version, however dated, is not deleted after it; also ones `listingsOf`
 * leaves out (unreadable, dated ahead). The server counts these same IDs
 * against the plan, so a publish removes the ones the draft does not hold, as
 * replacing the whole catalog did.
 */
function listedIdsOf(events: readonly NostrEvent[], key: string, now: number): string[] {
  const newest = new Map<string, NostrEvent>();
  for (const event of events) {
    const d = dOf(event);
    if (
      event.kind !== KIND_PRODUCT ||
      event.pubkey !== key ||
      d === undefined ||
      !D_TAG_RE.test(d) ||
      !verifyEvent(event)
    ) {
      continue;
    }
    const kept = newest.get(d);
    if (kept === undefined || event.created_at > kept.created_at) {
      newest.set(d, event);
    }
  }
  const deletions = events.filter((event) => event.kind === KIND_DELETION);
  return [...newest].filter(([, event]) => !deleted(event, deletions, now)).map(([d]) => d);
}

/**
 * How many products in `currency` one catalog key shows shoppers now (hidden
 * and deleted ones left out). The assistant counts the whole owner catalog
 * against the plan: see {@link countOwnerListed}.
 */
export async function countListed(
  reader: RelayReader,
  key: string,
  currency: string,
  now: number = nowSecs(),
): Promise<number> {
  const events = await reader.query({ kinds: [KIND_PRODUCT, KIND_DELETION], authors: [key] });
  const deletions = events.filter((event) => event.kind === KIND_DELETION);
  return newestByD(events, KIND_PRODUCT, key, now).filter((event) => {
    if (deleted(event, deletions, now)) {
      return false;
    }
    // Only the store's currency counts against the plan: the assistant leaves the rest out.
    return parseCatalogItem(event, { now })?.price.currency === currency;
  }).length;
}

/** The policies a policy key shows now, by slug. */
export async function readPolicies(
  reader: RelayReader,
  key: string,
  now: number = nowSecs(),
): Promise<Policy[]> {
  const events = await reader.query({ kinds: [KIND_POLICY, KIND_DELETION], authors: [key] });
  const deletions = events.filter((event) => event.kind === KIND_DELETION);
  return newestByD(events, KIND_POLICY, key, now)
    .filter((event) => !deleted(event, deletions, now))
    .flatMap((event) => {
      const policy = parsePolicy(event);
      return policy === undefined ? [] : [policy];
    })
    .sort((left, right) => left.slug.localeCompare(right.slug));
}

/** A listing as the catalog API takes it back, so a re-sent catalog keeps it as it is. */
export function inputOfListing(item: CatalogItem, hidden = false): CatalogItemInput {
  const input: CatalogItemInput = {
    d: item.d,
    title: item.title,
    description: item.description,
    price: {
      amount: item.price.amount,
      currency: item.price.currency,
      ...(item.price.frequency === undefined ? {} : { frequency: item.price.frequency }),
    },
    images: item.images,
    topics: item.topics,
    attrs: item.attrs,
    options: item.options,
    variants: item.variants,
    visibility: hidden ? 'hidden' : item.visibility,
  };
  if (item.summary !== undefined) {
    input.summary = item.summary;
  }
  const [url] = item.links;
  if (url !== undefined) {
    input.url = url;
  }
  if (item.sku !== undefined) {
    input.sku = item.sku;
  }
  if (item.sourceId !== undefined) {
    input.sourceId = item.sourceId;
  }
  if (item.priceFrom) {
    input.priceFrom = true;
  }
  return input;
}
