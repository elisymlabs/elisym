import {
  KIND_DELETION,
  MAX_CATALOG_WRITERS,
  MAX_FUTURE_SKEW_SECS,
  NO_FUTURE_LIMIT,
  catalogWriters,
  isEventShaped,
  isGenuineEvent,
  newestSigned,
  nowSecs,
  ownerListing,
  tagValue,
  tagValues,
} from '@elisym/commerce';
import type { EventTemplate, Filter, NostrEvent } from 'nostr-tools';
import { finalizeEvent, getPublicKey } from 'nostr-tools/pure';
import { ASKR_RELAYS, CATALOG_RELAYS, KIND_POLICY } from './constants';
import {
  type CatalogItemInput,
  CatalogItemInputSchema,
  buildCatalogItemEvent,
  catalogAddress,
} from './events/catalog-item';
import { type PolicyInput, PolicyInputSchema, buildPolicyEvent } from './events/policy';
import { type MirrorShortfall, RelayMirror } from './mirror';
import {
  type CatalogQuery,
  authorityFollowUpFilters,
  ownerAuthorityFilters,
  readOwnerCatalog,
} from './owner-catalog';

const KIND_PRODUCT = 30402;
/** Default publishing pace, well under the shared relay's server-wide cap. */
export const DEFAULT_SYNC_EVENTS_PER_SEC = 10;

/** The relay access `syncCatalog` needs; the SDK's pool or a test double. */
export interface SyncRelayClient {
  /**
   * Every matching event, paged as needed: a result truncated by a relay's
   * limit would make the sync re-create existing listings and miss stale ones.
   */
  query(relays: readonly string[], filter: Filter): Promise<NostrEvent[]>;
  /** Publish to the required relay (`ASKR_RELAYS`); resolves only on its OK. */
  publish(relays: readonly string[], event: NostrEvent): Promise<void>;
  /**
   * The other offer relays catalog events are copied to once the required
   * relay took them (owner catalog, P1), and how to publish to one. Without
   * it, events reach the required relay only.
   */
  mirror?: {
    relays: readonly string[];
    publish(relay: string, event: NostrEvent): Promise<void>;
  };
}

/** The relays besides the required ones that catalog events are copied to. */
export const MIRROR_RELAYS: readonly string[] = CATALOG_RELAYS.filter(
  (relay) => !ASKR_RELAYS.includes(relay),
);

/** `syncCatalog`'s refusal when the owner has not authorized the key (callers match it exactly). */
export const NOT_AUTHORIZED_MESSAGE =
  'This key is not authorized as a catalog key by the store owner';

export interface SyncCatalogOptions {
  /** The catalog key K: must be 30497-authorized by `store`. */
  signer: Uint8Array;
  /** The store owner O. */
  store: string;
  items: readonly CatalogItemInput[];
  /**
   * `replace` (default): `items` is the whole catalog, and K's listings missing
   * from it are hidden. `upsert`: only `items` and the listings named in `hide`
   * are touched, every other listing of K stays as it is.
   */
  mode?: 'replace' | 'upsert';
  /** `upsert` only: `d`s of K's listings to hide (one not listed is skipped). */
  hide?: readonly string[];
  client: SyncRelayClient;
  dryRun?: boolean;
  /** Events per second while publishing. */
  pace?: number;
  now?: number;
  /** The clock events are dated by as they are published (default: `now` if given, else the time). */
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** A foreign writer's event dated beyond the clock skew: once real time reaches it, it replaces this sync's word. */
export interface PendingForeignVersion {
  d: string;
  /** The writer that signed it. */
  key: string;
  createdAt: number;
  kind: 'version' | 'deletion';
}

export interface SyncDiff {
  created: string[];
  updated: string[];
  hidden: string[];
  unchanged: string[];
}

/** What a sync noticed beside its diff (owner catalog); each only when it has any. */
export interface SyncNotes {
  /**
   * `d`s left as they are because another writer's version is the owner
   * catalog's word on them (edited in PayCore, say): an input among them is
   * also in `unchanged` (its own last write did not change), and a listing a
   * replace would hide is not hidden.
   */
  foreign?: string[];
  /**
   * Per product written: a pending foreign version that will later replace this
   * edit ("a pending version by <key> dated <t> will replace this").
   */
  pending?: PendingForeignVersion[];
  /** Offer relays besides the required one that did not take every event published. */
  mirrorShortfalls?: MirrorShortfall[];
}

/** `syncCatalog`'s result: the diff and its notes. */
export type SyncOutcome = SyncDiff & SyncNotes;

/** Tags and content are the listing; `created_at` is not, so an unchanged item is not republished. */
function sameListing(left: Pick<EventTemplate, 'tags' | 'content'>, right: NostrEvent): boolean {
  return left.content === right.content && JSON.stringify(left.tags) === JSON.stringify(right.tags);
}

/**
 * Events dated in one second at most: a reader pages back in time with an
 * inclusive `until`, so a second holding a whole page (500) could never be
 * stepped past and the catalog would never read whole again.
 */
export const MAX_EVENTS_PER_SECOND = 100;

/** Addresses per deletion query: keeps each REQ well under a relay's message size limit. */
const DELETION_ADDRESSES_PER_QUERY = 100;

const PUBLISH_ATTEMPTS = 3;
const RETRY_BASE_MS = 1_000;

async function publishWithRetry(
  client: SyncRelayClient,
  relays: readonly string[],
  event: NostrEvent,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await client.publish(relays, event);
      return;
    } catch (error) {
      if (attempt >= PUBLISH_ATTEMPTS) {
        throw error;
      }
      await sleep(RETRY_BASE_MS * 2 ** (attempt - 1));
    }
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** `client`'s reads of the Askr relay, one filter at a time, as one query. */
function catalogQueryOf(client: SyncRelayClient): CatalogQuery {
  return async (filters) => {
    const events: NostrEvent[] = [];
    for (const filter of filters) {
      events.push(...(await client.query(ASKR_RELAYS, filter)));
    }
    return events.filter((event) => isEventShaped(event));
  };
}

function tooManyWriters(count: number): Error {
  return new Error(
    `The store owner authorizes ${count} catalog writers, more than the ${MAX_CATALOG_WRITERS} a reader reads: nothing is shown until some are revoked`,
  );
}

/**
 * Refuse unless the owner currently authorizes `key` as a catalog key
 * (30497). The authorities' deletions are read by chunked `#a`.
 */
async function requireCatalogKey(
  client: SyncRelayClient,
  store: string,
  key: string,
  now: number,
): Promise<void> {
  const query = catalogQueryOf(client);
  const ownerEvents = await query(ownerAuthorityFilters(store));
  const followUps = authorityFollowUpFilters(ownerEvents, store);
  const events = [...ownerEvents, ...(followUps.length === 0 ? [] : await query(followUps))];
  const writers = catalogWriters(events, store, now);
  if (!writers.ok) {
    throw tooManyWriters(writers.count);
  }
  if (!writers.catalogKeys.has(key)) {
    throw new Error(NOT_AUTHORIZED_MESSAGE);
  }
}

interface OwnAddresses {
  /** Well-shaped, genuinely signed events by `key` only. */
  ownEvents: NostrEvent[];
  /** Latest version of each `d` actually on the relay, however far ahead its clock was. */
  latestAt: Map<string, number>;
  /** Latest NIP-09 deletion of each `d`, from the kind 5s themselves. */
  deletedAt: Map<string, number>;
}

/**
 * `key`'s addressable events of `kind` and its deletions, cleaned: a forged,
 * foreign or malformed relay entry must neither crash a sync nor steer its
 * dating or its deletions. A NIP-09 relay may keep nothing of a deleted address
 * but the deletion, so deletions are read straight from the kind 5s, and only
 * those of the addresses in play (the listed ones and `touched`): the kind 5s
 * of a long-running store only grow, and a read that must be whole could
 * otherwise outgrow the reader's cap.
 */
async function readOwnAddresses(
  client: SyncRelayClient,
  key: string,
  kind: number,
  touched: Iterable<string>,
): Promise<OwnAddresses> {
  const isOwn = (event: NostrEvent) =>
    isEventShaped(event) && event.pubkey === key && isGenuineEvent(event);
  const listings = (await client.query(ASKR_RELAYS, { kinds: [kind], authors: [key] })).filter(
    isOwn,
  );
  const ds = new Set(touched);
  for (const event of listings) {
    const d = tagValue(event.tags, 'd');
    if (d !== undefined) {
      ds.add(d);
    }
  }
  const addressList = [...ds].map((d) => `${kind}:${key}:${d}`);
  const deletions: NostrEvent[] = [];
  for (let start = 0; start < addressList.length; start += DELETION_ADDRESSES_PER_QUERY) {
    const chunk = addressList.slice(start, start + DELETION_ADDRESSES_PER_QUERY);
    deletions.push(
      ...(
        await client.query(ASKR_RELAYS, { kinds: [KIND_DELETION], authors: [key], '#a': chunk })
      ).filter(isOwn),
    );
  }
  return ownAddressesOf([...listings, ...deletions], key, kind);
}

/** `key`'s own genuine events of `kind` and its deletions among `events`, with their dates per `d`. */
function ownAddressesOf(events: readonly NostrEvent[], key: string, kind: number): OwnAddresses {
  const ownEvents = events.filter(
    (event) =>
      isEventShaped(event) &&
      event.pubkey === key &&
      (event.kind === kind || event.kind === KIND_DELETION) &&
      isGenuineEvent(event),
  );
  const addressPrefix = `${kind}:${key}:`;
  const deletedAt = new Map<string, number>();
  const latestAt = new Map<string, number>();
  for (const event of ownEvents) {
    if (event.kind === KIND_DELETION) {
      for (const address of tagValues(event.tags, 'a')) {
        if (address.startsWith(addressPrefix)) {
          const d = address.slice(addressPrefix.length);
          deletedAt.set(d, Math.max(deletedAt.get(d) ?? -1, event.created_at));
        }
      }
      continue;
    }
    const d = tagValue(event.tags, 'd');
    if (d !== undefined) {
      latestAt.set(d, Math.max(latestAt.get(d) ?? -1, event.created_at));
    }
  }
  return { ownEvents, latestAt, deletedAt };
}

/**
 * What `key`'s events about each listing `d` are up against beside its own:
 * the newest of the other writers' versions and tombstones within the clock
 * skew. One dated further ahead is ignored for dating, so a foreign clock
 * never blocks a write; it is reported as pending instead.
 */
interface ForeignDates {
  /** Newest foreign version or tombstone within the clock skew, per `d`. */
  latestAt: Map<string, number>;
  /** Foreign versions and tombstones dated beyond it, per `d`. */
  pending: Map<string, PendingForeignVersion[]>;
}

function foreignDatesOf(
  events: readonly NostrEvent[],
  key: string,
  writers: ReadonlySet<string>,
  now: number,
): ForeignDates {
  const horizon = now + MAX_FUTURE_SKEW_SECS;
  const latestAt = new Map<string, number>();
  const pending = new Map<string, PendingForeignVersion[]>();
  const note = (d: string, event: NostrEvent, kind: PendingForeignVersion['kind']) => {
    if (event.created_at <= horizon) {
      latestAt.set(d, Math.max(latestAt.get(d) ?? -1, event.created_at));
      return;
    }
    const list = pending.get(d) ?? [];
    list.push({ d, key: event.pubkey, createdAt: event.created_at, kind });
    pending.set(d, list);
  };
  for (const event of events) {
    if (
      !isEventShaped(event) ||
      event.pubkey === key ||
      !writers.has(event.pubkey) ||
      (event.kind !== KIND_PRODUCT && event.kind !== KIND_DELETION) ||
      !isGenuineEvent(event)
    ) {
      continue;
    }
    if (event.kind === KIND_PRODUCT) {
      const d = tagValue(event.tags, 'd');
      if (d !== undefined) {
        note(d, event, 'version');
      }
      continue;
    }
    const prefix = `${KIND_PRODUCT}:${event.pubkey}:`;
    for (const address of tagValues(event.tags, 'a')) {
      if (address.startsWith(prefix)) {
        note(address.slice(prefix.length), event, 'deletion');
      }
    }
  }
  return { latestAt, pending };
}

/**
 * A date after every version and every deletion of `d` (own ones however
 * dated, foreign ones within the clock skew): a tie loses to the lower id (NIP-01).
 */
function floorFor(
  addresses: Pick<OwnAddresses, 'latestAt' | 'deletedAt'>,
  d: string,
  now: number,
  foreign?: ForeignDates,
): number {
  return Math.max(
    now,
    (addresses.latestAt.get(d) ?? -1) + 1,
    (addresses.deletedAt.get(d) ?? -1) + 1,
    (foreign?.latestAt.get(d) ?? -1) + 1,
  );
}

/**
 * Bring K's listings on the relay in line with `items` (7.1): publish new and
 * changed ones, hide (and NIP-09 delete) K's own listings no longer in
 * `items`. Never touches another author. Refuses to run unless O currently
 * authorizes K as a catalog key.
 */
export async function syncCatalog(options: SyncCatalogOptions): Promise<SyncOutcome> {
  const now = options.now ?? nowSecs();
  const key = getPublicKey(options.signer);
  const relays = ASKR_RELAYS;
  const upsert = options.mode === 'upsert';
  if (!upsert && options.hide !== undefined) {
    throw new Error('hide is for the upsert mode: a replace hides every listing not in items');
  }

  const inputs = new Map<string, CatalogItemInput>();
  for (const input of options.items) {
    const { d } = CatalogItemInputSchema.parse(input);
    if (inputs.has(d)) {
      throw new Error(`Duplicate item d: ${d}`);
    }
    inputs.set(d, input);
  }
  const toHide = new Set(options.hide ?? []);
  for (const d of toHide) {
    if (inputs.has(d)) {
      throw new Error(`An item to publish cannot also be hidden: ${d}`);
    }
  }
  const read = await readOwnerCatalog(catalogQueryOf(options.client), options.store, {
    now,
    touched: [...inputs.keys(), ...toHide],
  });
  if (!read.ok) {
    throw tooManyWriters(read.count);
  }
  const { writers } = read.writers;
  if (!read.writers.catalogKeys.has(key)) {
    throw new Error(NOT_AUTHORIZED_MESSAGE);
  }
  const addresses = ownAddressesOf(read.events, key, KIND_PRODUCT);
  const { ownEvents, latestAt, deletedAt } = addresses;
  const foreign = foreignDatesOf(read.events, key, writers, now);
  const current = new Map<string, NostrEvent>();
  for (const d of latestAt.keys()) {
    // Our own listings, however far ahead a clock dated them: a reader will see
    // such a version once real time catches up, so it is replaced or hidden now.
    const newest = newestSigned(ownEvents, KIND_PRODUCT, key, NO_FUTURE_LIMIT, d);
    const lastDeletion = deletedAt.get(d);
    if (newest && (lastDeletion === undefined || lastDeletion < newest.created_at)) {
      current.set(d, newest);
    }
  }
  /**
   * Whether another writer's word on `d` is newer than `own` (K's last write):
   * edited elsewhere since, so neither an unchanged input nor a replace touches it (D6).
   */
  const editedElsewhere = (d: string, own: NostrEvent): boolean => {
    const word = ownerListing(read.events, writers, d, now);
    return word !== undefined && word.author !== key && word.event.created_at >= own.created_at;
  };

  const diff: SyncOutcome = { created: [], updated: [], hidden: [], unchanged: [] };
  const pending: PendingForeignVersion[] = [];
  const foreignDs = new Set<string>();
  /** Each event with the `d` it is about: dating keeps one product's events in order. */
  const toPublish: { d: string; template: EventTemplate }[] = [];
  const notePending = (d: string, at: number) => {
    for (const entry of foreign.pending.get(d) ?? []) {
      if (entry.createdAt > at) {
        pending.push(entry);
      }
    }
  };
  for (const [d, input] of inputs) {
    const listed = current.get(d);
    // Dated after every version on the relay and after any deletion of the address, by any
    // writer: a tie loses to the lower id (NIP-01), and a deletion removes all up to its date.
    const createdAt = floorFor(addresses, d, now, foreign);
    const template = buildCatalogItemEvent({ ...input, createdAt });
    if (!listed) {
      diff.created.push(d);
      toPublish.push({ d, template });
      notePending(d, createdAt);
    } else if (sameListing(template, listed)) {
      diff.unchanged.push(d);
      if (editedElsewhere(d, listed)) {
        foreignDs.add(d);
      }
    } else {
      diff.updated.push(d);
      toPublish.push({ d, template });
      notePending(d, createdAt);
    }
  }
  const deletionOf = (d: string, at: number): EventTemplate => ({
    kind: KIND_DELETION,
    created_at: at,
    tags: [
      ['a', catalogAddress(key, d)],
      ['k', String(KIND_PRODUCT)],
    ],
    content: '',
  });
  for (const [d, listed] of current) {
    if (inputs.has(d) || (upsert && !toHide.has(d))) {
      continue;
    }
    // A replace hides only what is still K's word: a product edited elsewhere since stays (D6).
    if (!upsert && editedElsewhere(d, listed)) {
      foreignDs.add(d);
      continue;
    }
    diff.hidden.push(d);
    // Both dated at or after the listing they replace, so neither loses to it.
    const hiddenAt = floorFor(addresses, d, now, foreign);
    notePending(d, hiddenAt);
    if (tagValue(listed.tags, 'visibility') !== 'hidden') {
      toPublish.push({
        d,
        template: {
          kind: KIND_PRODUCT,
          created_at: hiddenAt,
          tags: listed.tags
            .filter((tag) => tag[0] !== 'visibility')
            .concat([['visibility', 'hidden']]),
          content: listed.content,
        },
      });
    }
    // Also when only the hidden version made it last time: the deletion is retried.
    toPublish.push({ d, template: deletionOf(d, hiddenAt) });
  }

  // Only when there are any, so a catalog written by Askr alone reads as before.
  if (foreignDs.size > 0) {
    diff.foreign = [...foreignDs];
  }
  if (pending.length > 0) {
    diff.pending = pending;
  }
  const pace = options.pace ?? DEFAULT_SYNC_EVENTS_PER_SEC;
  if (!(pace > 0)) {
    throw new Error('pace must be positive');
  }
  if (options.dryRun) {
    return diff;
  }
  const sleep = options.sleep ?? defaultSleep;
  const mirrorTarget = options.client.mirror;
  const mirror =
    mirrorTarget === undefined || mirrorTarget.relays.length === 0
      ? undefined
      : new RelayMirror({
          relays: mirrorTarget.relays,
          publish: (relay, event) => mirrorTarget.publish(relay, event),
          pace,
          sleep,
        });
  const clock = options.clock ?? (options.now === undefined ? nowSecs : () => now);
  const gapMs = Math.ceil(1000 / pace);
  // Each event is dated as it goes out: never before its floor, never before
  // an earlier event about the same product (a deletion stays at or after the
  // hidden version it follows), and never in a second that already holds
  // MAX_EVENTS_PER_SECOND events. One product's date never moves another's.
  const lastAtOf = new Map<string, number>();
  const countAt = new Map<number, number>();
  for (const [index, { d, template }] of toPublish.entries()) {
    if (index > 0) {
      await sleep(gapMs);
    }
    let createdAt = Math.max(template.created_at, clock(), lastAtOf.get(d) ?? -1);
    while ((countAt.get(createdAt) ?? 0) >= MAX_EVENTS_PER_SECOND) {
      createdAt += 1;
    }
    countAt.set(createdAt, (countAt.get(createdAt) ?? 0) + 1);
    lastAtOf.set(d, createdAt);
    const event = finalizeEvent({ ...template, created_at: createdAt }, options.signer);
    // The required relay first: what a buyer's EOSE gate reads. Then the other offer relays.
    await publishWithRetry(options.client, relays, event, sleep);
    mirror?.add(event);
  }
  const mirrorShortfalls = (await mirror?.drain()) ?? [];
  if (mirrorShortfalls.length > 0) {
    diff.mirrorShortfalls = mirrorShortfalls;
  }
  return diff;
}

export interface PolicyWriteOptions {
  /** The store's policy key: must be 30497-authorized by `store`. */
  signer: Uint8Array;
  store: string;
  client: SyncRelayClient;
  now?: number;
}

/** Publish (or replace) a policy, dated after every version and deletion of its slug. */
export async function setPolicy(
  options: PolicyWriteOptions & { policy: PolicyInput },
): Promise<NostrEvent> {
  const now = options.now ?? nowSecs();
  const key = getPublicKey(options.signer);
  await requireCatalogKey(options.client, options.store, key, now);
  const { slug } = PolicyInputSchema.parse(options.policy);
  const addresses = await readOwnAddresses(options.client, key, KIND_POLICY, [slug]);
  const event = finalizeEvent(
    buildPolicyEvent({ ...options.policy, createdAt: floorFor(addresses, slug, now) }),
    options.signer,
  );
  await publishWithRetry(options.client, ASKR_RELAYS, event, defaultSleep);
  return event;
}

/** Delete a policy (NIP-09 on its address), dated at or after its latest version. */
export async function removePolicy(
  options: PolicyWriteOptions & { slug: string },
): Promise<NostrEvent> {
  const now = options.now ?? nowSecs();
  const key = getPublicKey(options.signer);
  await requireCatalogKey(options.client, options.store, key, now);
  const addresses = await readOwnAddresses(options.client, key, KIND_POLICY, [options.slug]);
  const event = finalizeEvent(
    {
      kind: KIND_DELETION,
      created_at: floorFor(addresses, options.slug, now),
      tags: [
        ['a', `${KIND_POLICY}:${key}:${options.slug}`],
        ['k', String(KIND_POLICY)],
      ],
      content: '',
    },
    options.signer,
  );
  await publishWithRetry(options.client, ASKR_RELAYS, event, defaultSleep);
  return event;
}
