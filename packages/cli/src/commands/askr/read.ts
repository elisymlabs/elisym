/**
 * What the owner signed and what the store's keys list, read the way the
 * admin and the server read them: the relay, plus the events the server
 * holds for it (a store that is not active, or not fully published yet, has
 * its settings only there). Every event is signature checked.
 */
import type * as AskrModule from '@elisym/askr';
import type { StoreConfig, StorePrivateConfig } from '@elisym/askr';
import type { Filter, NostrEvent } from 'nostr-tools';
import * as nip44 from 'nostr-tools/nip44';
import { verifyEvent } from 'nostr-tools/pure';
import { MAX_AHEAD_SECS } from './constants';
import type { Session } from './session';
import { refusalExit } from './store';
import type { StoredEventsView } from './types';

const KIND_DELETION = 5;
const KIND_PRODUCT = 30402;
const KIND_STORE_AUTH = 30490;

function isEventShaped(value: unknown): value is NostrEvent {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const event: Partial<Record<keyof NostrEvent, unknown>> = value;
  return (
    typeof event.id === 'string' &&
    typeof event.pubkey === 'string' &&
    typeof event.created_at === 'number' &&
    typeof event.kind === 'number' &&
    typeof event.content === 'string' &&
    typeof event.sig === 'string' &&
    Array.isArray(event.tags) &&
    event.tags.every(
      (tag: unknown) => Array.isArray(tag) && tag.every((part) => typeof part === 'string'),
    )
  );
}

function verifies(event: NostrEvent): boolean {
  try {
    return verifyEvent(event);
  } catch {
    return false;
  }
}

/** Signed by `author`, signature checked, not dated past the clock skew (`aheadSecs`). */
function genuine(
  events: readonly unknown[],
  author: string,
  now: number,
  aheadSecs: number = MAX_AHEAD_SECS,
): NostrEvent[] {
  return events.flatMap((value) => {
    if (!isEventShaped(value)) {
      return [];
    }
    const event: NostrEvent = {
      id: value.id,
      pubkey: value.pubkey,
      created_at: value.created_at,
      kind: value.kind,
      tags: value.tags.map((tag) => [...tag]),
      content: value.content,
      sig: value.sig,
    };
    return event.pubkey === author && event.created_at <= now + aheadSecs && verifies(event)
      ? [event]
      : [];
  });
}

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

function newestPerD(events: readonly NostrEvent[], kind: number): Map<string, NostrEvent> {
  const newest = new Map<string, NostrEvent>();
  for (const event of events) {
    const d = dOf(event);
    if (event.kind !== kind || d === undefined) {
      continue;
    }
    const current = newest.get(d);
    if (current === undefined || isNewer(event, current)) {
      newest.set(d, event);
    }
  }
  return newest;
}

/** Whether a deletion by the same author names the event's address at or after it. */
function deletedAfter(event: NostrEvent, deletions: readonly NostrEvent[]): boolean {
  const address = `${event.kind}:${event.pubkey}:${dOf(event) ?? ''}`;
  return deletions.some(
    (deletion) =>
      deletion.created_at >= event.created_at &&
      deletion.tags.some((tag) => tag[0] === 'a' && tag[1] === address),
  );
}

export interface SignedSettings {
  /** The newest config O signed that parses, from the relay or the server's stored events. */
  config: StoreConfig | undefined;
  /** Its private part, read back with O's key. */
  privatePart: StorePrivateConfig | undefined;
  /** Catalog keys O authorizes now, by the relay and the stored events together. */
  authorized: Set<string>;
  /** The newest 30497 date per key: a new one for that key is dated after it. */
  authNewestAt: Map<string, number>;
  /**
   * The owner's genuine authorizations and deletions, however dated: what a
   * new 30497 is checked against (`assertNotRevoked`, D10).
   */
  authorityEvents: NostrEvent[];
}

/** O's config and authorizations, from the relay and the stored events (init step 4). */
export async function readSigned(
  session: Session,
  owner: string,
  secretKey: Uint8Array,
): Promise<SignedSettings> {
  const { askr } = session;
  const now = session.nowSecs();
  const ownerRead = await session.relayQuery({
    kinds: [
      askr.KIND_CONFIG,
      askr.KIND_CATALOG_AUTH,
      KIND_STORE_AUTH,
      askr.KIND_CONFIG_DELEGATION,
      KIND_DELETION,
    ],
    authors: [owner],
  });
  // The authorizations' deletions again by chunked `#a`: the read above takes the owner's kind
  // 5s whole, which a page cap could cut, and a missed deletion would let a revoked key back (D10).
  const relayEvents = [
    ...ownerRead,
    ...(await relayQueries(session, askr.authorityFollowUpFilters(ownerRead, owner))),
  ];
  const stored = await session.call<StoredEventsView>('GET', '/v1/admin/store/events');
  if (!stored.ok) {
    throw refusalExit(session, stored);
  }
  const storedEvents = Array.isArray(stored.body.events) ? stored.body.events : [];
  // Every genuine owner event however dated: a revocation of a delegate counts even when dated
  // past the clock skew, as every other reader reads it (it can only refuse).
  const ownerEvents = unique(
    genuine([...relayEvents, ...storedEvents], owner, now, Number.POSITIVE_INFINITY),
  );
  const events = ownerEvents.filter((event) => event.created_at <= now + MAX_AHEAD_SECS);
  // A store with an active config delegate (1.3): its configs and deletions are candidates too.
  const delegates = askr.readConfigDelegates(ownerEvents, owner, now);
  const delegateRelay =
    delegates.length === 0
      ? []
      : await session.relayQuery({ kinds: [askr.KIND_CONFIG, KIND_DELETION], authors: delegates });
  const delegateEvents = unique(
    delegates.flatMap((delegate) =>
      genuine([...delegateRelay, ...storedEvents], delegate, now, Number.POSITIVE_INFINITY),
    ),
  );
  // The candidates apply the clock skew to configs themselves.
  const config = newestParseableConfig(askr, [...ownerEvents, ...delegateEvents], owner, now);
  const privatePart =
    config === undefined
      ? undefined
      : await askr.decryptPrivateConfigWith(config, async (ciphertext, peer) =>
          nip44.v2.decrypt(ciphertext, nip44.v2.utils.getConversationKey(secretKey, peer)),
        );
  const authNewestAt = new Map<string, number>();
  for (const [key, event] of newestPerD(events, askr.KIND_CATALOG_AUTH)) {
    authNewestAt.set(key, event.created_at);
  }
  return {
    config,
    privatePart,
    authorized: askr.readCatalogAuthority(events, owner, now),
    authNewestAt,
    authorityEvents: ownerEvents,
  };
}

/** Every filter's events, read one after another within the run's deadline. */
async function relayQueries(session: Session, filters: readonly Filter[]): Promise<NostrEvent[]> {
  const events: NostrEvent[] = [];
  for (const filter of filters) {
    events.push(...(await session.relayQuery(filter)));
  }
  return events;
}

function unique(events: readonly NostrEvent[]): NostrEvent[] {
  const seen = new Set<string>();
  return events.filter((event) => {
    if (seen.has(event.id)) {
      return false;
    }
    seen.add(event.id);
    return true;
  });
}

/**
 * The store's config the CLI works from: the newest candidate of the owner and
 * its active delegates that parses (1.3). Deletions of the owner's config are
 * not applied, as before; a delegate's deleted config is no candidate.
 */
export function newestParseableConfig(
  askr: Pick<typeof AskrModule, 'configCandidates'>,
  events: readonly NostrEvent[],
  owner: string,
  now: number,
): StoreConfig | undefined {
  return askr
    .configCandidates(events, owner, { now, isGenuine: verifies, maxAheadSecs: MAX_AHEAD_SECS })
    .find((candidate) => candidate.config !== undefined)?.config;
}

export interface ListingCounts {
  /** Every `d` the key lists, hidden included, not deleted. */
  listed: string[];
  /** Listed and not `visibility: hidden`. */
  visible: number;
  /**
   * Of `listed`, the `d`s another writer edited after this key (the owner
   * catalog's word on them is not this key's): a replace leaves them, and
   * they are not this key's to miss from a file.
   */
  foreign: string[];
  /**
   * What the plan limit counts (5.5): every `d` the owner catalog lists now,
   * across every key the owner authorizes to write it, the server's count.
   */
  ownerListed: number;
  /** Of `ownerListed`, the products shoppers see. */
  ownerVisible: number;
}

/** The owner catalog's word on each `d`. */
type OwnerWords = Extract<
  ReturnType<Session['askr']['ownerCatalogItems']>,
  { ok: true }
>['listings'];

/** What a catalog key lists on the relay, and what the owner catalog it writes lists. */
export async function readListings(
  session: Session,
  owner: string,
  key: string,
): Promise<ListingCounts> {
  // No future bound, on purpose: the key's own count takes every listing and deletion of the
  // key however dated, as the admin's `listedIdsOf` does. Only signature and author are checked.
  const events = genuine(
    await session.relayQuery({ kinds: [KIND_PRODUCT, KIND_DELETION], authors: [key] }),
    key,
    Number.POSITIVE_INFINITY,
  );
  const deletions = events.filter((event) => event.kind === KIND_DELETION);
  const live = [...newestPerD(events, KIND_PRODUCT)].filter(
    ([, event]) => !deletedAfter(event, deletions),
  );
  const now = session.nowSecs();
  const read = await session.askr.readOwnerCatalog(
    (filters) => relayQueries(session, filters),
    owner,
    { now },
  );
  const catalog = read.ok
    ? session.askr.ownerCatalogItems(read.events, owner, now)
    : { ok: false as const };
  const words: OwnerWords = catalog.ok ? catalog.listings : new Map();
  const ownerListed = [...words.values()].filter((word) => word.status === 'listed');
  return {
    listed: live.map(([d]) => d),
    visible: live.filter(
      ([, event]) => !event.tags.some((tag) => tag[0] === 'visibility' && tag[1] === 'hidden'),
    ).length,
    foreign: live
      .map(([d]) => d)
      .filter((d) => {
        const word = words.get(d);
        return word !== undefined && word.author !== key;
      }),
    ownerListed: ownerListed.length,
    ownerVisible: catalog.ok ? catalog.items.length : 0,
  };
}

/** The policy slugs a policy key shows now. */
export async function readPolicySlugs(session: Session, key: string): Promise<string[]> {
  const { askr } = session;
  const events = genuine(
    await session.relayQuery({ kinds: [askr.KIND_POLICY, KIND_DELETION], authors: [key] }),
    key,
    session.nowSecs(),
  );
  const deletions = events.filter((event) => event.kind === KIND_DELETION);
  return [...newestPerD(events, askr.KIND_POLICY)]
    .filter(([, event]) => !deletedAfter(event, deletions))
    .map(([slug]) => slug)
    .sort();
}
