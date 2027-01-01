/**
 * Reading one owner catalog from the offer relays, with the end of stored
 * events (EOSE) of every relay tracked: a read counts only when the required
 * relay, or every other offer relay, reached EOSE for every filter
 * (commerce's `passesEoseGate`). What was missed may be a revocation or a newer
 * version, so a read that fails the gate is refused, never used.
 */
import {
  KIND_PAYTO,
  authorityCandidates,
  authorityDeletionFilters,
  authorityFilters,
  catalogWriters,
  passesEoseGate,
  writerListingFilters,
  type CatalogWriters,
} from '@elisym/commerce';
import type { Filter, NostrEvent } from 'nostr-tools';
import { MAX_SUBSCRIPTIONS_PER_RELAY } from './constants';

/** The close reason nostr-tools gives a `subscribeEose` that reached EOSE (or its own timeout). */
const EOSE_CLOSE_REASON = 'closed automatically on eose';

/** How long one filter may take on one relay before that relay counts as not read through. */
export const CATALOG_READ_WAIT_MS = 15_000;

/** Passed as `maxWait`: longer than our own timer, so the library's timeout (reported as EOSE) never ends a read first. */
const LIBRARY_WAIT_MS = CATALOG_READ_WAIT_MS + 15_000;

/** The part of nostr-tools' `SimplePool` an EOSE-tracked read uses. */
export interface EoseReadPool {
  subscribeEose(
    relays: string[],
    filter: Filter,
    params: {
      maxWait?: number;
      onevent: (event: NostrEvent) => void;
      onclose?: (reasons: string[]) => void;
    },
  ): { close(): void };
}

/** Events read, and the relays that reached EOSE for every filter. */
export interface EoseRead {
  events: NostrEvent[];
  eose: Set<string>;
}

/**
 * Events asked of one relay per page of a stored-history read. Every offer
 * relay's own page cap is at least this, so a page with fewer is the end of
 * its window; and it is above what one writer dates in one second (askr's sync
 * dates at most 100 events per second), so one writer's second always fits
 * one page.
 */
export const CATALOG_PAGE_LIMIT = 250;

function readOne(
  pool: EoseReadPool,
  relay: string,
  filter: Filter,
  onEvent: (event: NostrEvent) => void,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (reached: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      resolve(reached);
    };
    let subscription: { close(): void } | undefined;
    try {
      subscription = pool.subscribeEose([relay], filter, {
        maxWait: LIBRARY_WAIT_MS,
        onevent: onEvent,
        onclose: (reasons) => {
          finish(reasons.length > 0 && reasons.every((reason) => reason === EOSE_CLOSE_REASON));
        },
      });
    } catch {
      finish(false);
      return;
    }
    if (!settled) {
      const opened = subscription;
      timer = setTimeout(() => {
        finish(false);
        opened.close();
      }, CATALOG_READ_WAIT_MS);
    }
  });
}

/** One page of `filter` (at most `CATALOG_PAGE_LIMIT` events): whether it reached EOSE, how many came and the oldest date. */
async function readPage(
  pool: EoseReadPool,
  relay: string,
  filter: Filter,
  onEvent: (event: NostrEvent) => void,
): Promise<{ reached: boolean; received: number; oldest: number }> {
  let received = 0;
  let oldest = Number.POSITIVE_INFINITY;
  const reached = await readOne(pool, relay, { ...filter, limit: CATALOG_PAGE_LIMIT }, (event) => {
    received += 1;
    oldest = Math.min(oldest, event.created_at);
    onEvent(event);
  });
  return { reached, received, oldest };
}

/**
 * Every event of `filter` dated exactly `second`, one author at a time (a full
 * page all dated one second cannot be paged by `until`). One author with a
 * full page in one second cannot be read in full: false.
 */
async function readSecond(
  pool: EoseReadPool,
  relay: string,
  filter: Filter,
  second: number,
  onEvent: (event: NostrEvent) => void,
): Promise<boolean> {
  const byAuthor =
    filter.authors === undefined || filter.authors.length <= 1
      ? [filter]
      : filter.authors.map((author) => ({ ...filter, authors: [author] }));
  for (const single of byAuthor) {
    const page = await readPage(pool, relay, { ...single, since: second, until: second }, onEvent);
    if (!page.reached || page.received >= CATALOG_PAGE_LIMIT) {
      return false;
    }
  }
  return true;
}

/**
 * The whole stored history of `filter` on `relay`, paged backwards by `until`
 * (inclusive: events of the boundary second are read again, never skipped), so
 * a relay's page cap never cuts a big catalog. A full page that does not move
 * below its `until` (one second holds a page) is read for that second author by
 * author, then the read steps below it. True only when read to the end.
 */
export async function readPaged(
  pool: EoseReadPool,
  relay: string,
  filter: Filter,
  onEvent: (event: NostrEvent) => void,
): Promise<boolean> {
  const since = filter.since ?? 0;
  let until = filter.until;
  for (;;) {
    const window: Filter = until === undefined ? filter : { ...filter, until };
    const page = await readPage(pool, relay, window, onEvent);
    if (!page.reached) {
      return false;
    }
    if (page.received < CATALOG_PAGE_LIMIT) {
      return true;
    }
    if (until === undefined || page.oldest < until) {
      until = page.oldest;
      continue;
    }
    if (!(await readSecond(pool, relay, filter, until, onEvent))) {
      return false;
    }
    if (until - 1 < since) {
      return true;
    }
    until -= 1;
  }
}

/**
 * Read `filters` from each of `relays`, at most `MAX_SUBSCRIPTIONS_PER_RELAY`
 * subscriptions per relay at a time, each paged through its whole stored
 * history (`readPaged`). A relay is in `eose` only when every filter reached
 * EOSE there.
 */
export async function readWithEose(
  pool: EoseReadPool,
  relays: readonly string[],
  filters: readonly Filter[],
): Promise<EoseRead> {
  const events: NostrEvent[] = [];
  const eose = new Set<string>();
  await Promise.all(
    relays.map(async (relay) => {
      let next = 0;
      let complete = true;
      const worker = async () => {
        while (next < filters.length) {
          const filter = filters[next];
          next += 1;
          const onEvent = (event: NostrEvent) => {
            events.push(event);
          };
          if (filter !== undefined && !(await readPaged(pool, relay, filter, onEvent))) {
            complete = false;
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(MAX_SUBSCRIPTIONS_PER_RELAY, filters.length) }, worker),
      );
      if (complete) {
        eose.add(relay);
      }
    }),
  );
  return { events, eose };
}

export type OwnerCatalogRead =
  | {
      ok: true;
      /** The owner's 30497, 30490 and 10133, their deletions, and the writers' listings and deletions. */
      events: NostrEvent[];
      writers: Extract<CatalogWriters, { ok: true }>;
    }
  | { ok: false; problem: string };

/**
 * The owner catalog as setup reads it (and D10's check of the store's own
 * authorization): the owner's 30497, 30490 and 10133, the deletions of the keys
 * they name (chunked `#a`), then the writers' listings and deletions of `ds`
 * (every `d` when absent). Each step must pass the EOSE gate.
 */
export async function readOwnerCatalog(
  pool: EoseReadPool,
  relays: readonly string[],
  owner: string,
  now: number,
  ds?: readonly string[],
): Promise<OwnerCatalogRead> {
  const unreadable = (what: string): OwnerCatalogRead => ({
    ok: false,
    problem: `the owner's ${what} could not be read in full from the offer relays (neither the required relay nor every other one reached the end): try again`,
  });
  const authority = await readWithEose(pool, relays, [
    ...authorityFilters(owner),
    { kinds: [KIND_PAYTO], authors: [owner] },
  ]);
  if (!passesEoseGate(authority.eose)) {
    return unreadable('authorizations (30497, 30490) and payout list');
  }
  const candidates = authorityCandidates(authority.events, owner);
  const deletions = await readWithEose(pool, relays, authorityDeletionFilters(owner, candidates));
  if (!passesEoseGate(deletions.eose)) {
    return unreadable('authorization deletions');
  }
  const authorityEvents = [...authority.events, ...deletions.events];
  const writers = catalogWriters(authorityEvents, owner, now);
  if (!writers.ok) {
    return {
      ok: false,
      problem: `the owner authorizes ${writers.count} catalog writers, more than a reader reads: nothing is payable until some are revoked`,
    };
  }
  if (ds !== undefined && ds.length === 0) {
    return { ok: true, events: authorityEvents, writers };
  }
  const listings = await readWithEose(
    pool,
    relays,
    writerListingFilters([...writers.writers].sort(), ds),
  );
  if (!passesEoseGate(listings.eose)) {
    return unreadable('catalog listings');
  }
  return { ok: true, events: [...authorityEvents, ...listings.events], writers };
}
