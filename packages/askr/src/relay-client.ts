import type { Filter, NostrEvent } from 'nostr-tools';
import { matchFilter } from 'nostr-tools/filter';
import { Relay } from 'nostr-tools/relay';
import { ASKR_RELAYS } from './constants';
import { MIRROR_RELAYS, type SyncRelayClient } from './sync';

/**
 * One page of a history read. A shorter page ends the read, which holds only
 * on a relay that serves a whole page: the Askr relay (nostr-rs-relay 0.10
 * with the production config) answered limits of 500, 1 000 and 5 000 in full
 * (checked 2026-11-12). A relay that cut pages shorter would end a read early.
 */
const PAGE_LIMIT = 500;
/** Pages per filter before a read gives up as incomplete (20 000 events). */
const PAGES_PER_FILTER = 40;
const EOSE_TIMEOUT_MS = 20_000;
/** nostr-tools' own EOSE timer fires `oneose` too: always this far past ours, so only a real EOSE counts. */
const LIBRARY_EOSE_MARGIN_MS = 10_000;
const DISCONNECTED = 'The relay connection is closed';
const CONNECTION_TIMEOUT_MS = 10_000;

/** What the client needs of a relay connection: nostr-tools' `AbstractRelay` fits, and so does a test fake. */
export interface SyncRelayConnection {
  readonly connected: boolean;
  subscribe(
    filters: Filter[],
    params: {
      onevent: (event: NostrEvent) => void;
      /** nostr-tools hands an event that fails its signature check or the filter here, not to `onevent`. */
      oninvalidevent: (event: unknown) => void;
      oneose: () => void;
      onclose: (reason: string) => void;
      eoseTimeout: number;
    },
  ): { close: () => void };
  publish(event: NostrEvent): Promise<string>;
}

interface Page {
  /** The events that match the filter. */
  events: NostrEvent[];
  /** Everything the relay sent, matching or not: what tells a full page from the last one. */
  received: number;
}

/** One page: resolves the events after a real EOSE, undefined on a close or a timeout. */
function readPage(
  relay: SyncRelayConnection,
  filter: Filter,
  timeoutMs: number,
): Promise<Page | undefined> {
  // nostr-tools sends a REQ on a closed connection without awaiting it: the rejection would be unhandled.
  if (!relay.connected) {
    return Promise.resolve(undefined);
  }
  return new Promise((resolve) => {
    const page: NostrEvent[] = [];
    let received = 0;
    let settled = false;
    const settle = (events: NostrEvent[] | undefined) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        subscription.close();
        resolve(events === undefined ? undefined : { events, received });
      }
    };
    const subscription = relay.subscribe([filter], {
      onevent: (event) => {
        if (settled) {
          return;
        }
        received += 1;
        // Only what was asked for: another author's events never reach the caller.
        if (matchFilter(filter, event)) {
          page.push(event);
        }
      },
      oninvalidevent: () => {
        if (!settled) {
          received += 1;
        }
      },
      oneose: () => settle(page),
      onclose: () => settle(undefined),
      eoseTimeout: timeoutMs + LIBRARY_EOSE_MARGIN_MS,
    });
    const timer = setTimeout(() => settle(undefined), timeoutMs);
  });
}

/**
 * `syncCatalog`'s relay access over one connection (7.2). A read is whole or
 * it throws: every page must end in a real EOSE, pages step back in time with
 * an inclusive boundary (events kept once by id), and a read that hits the
 * page cap, or a full page adding nothing new, is refused, since a partial
 * read would re-create existing listings and miss stale ones. A publish counts
 * only on the relay's OK. Every call goes to this one relay, whatever list
 * the caller names.
 */
export function relaySyncClient(
  relay: SyncRelayConnection,
  options: { pageTimeoutMs?: number } = {},
): SyncRelayClient {
  const timeoutMs = options.pageTimeoutMs ?? EOSE_TIMEOUT_MS;
  return {
    async query(_relays, filter) {
      const collected = new Map<string, NostrEvent>();
      let until: number | undefined;
      for (let pages = 0; pages < PAGES_PER_FILTER; pages += 1) {
        const page = await readPage(
          relay,
          { ...filter, limit: PAGE_LIMIT, ...(until === undefined ? {} : { until }) },
          timeoutMs,
        );
        if (page === undefined || !relay.connected) {
          throw new Error('The relay did not answer the whole read');
        }
        let added = 0;
        for (const event of page.events) {
          if (!collected.has(event.id)) {
            collected.set(event.id, event);
            added += 1;
          }
        }
        if (page.received < PAGE_LIMIT) {
          return [...collected.values()];
        }
        if (added === 0 || page.events.length === 0) {
          break;
        }
        until = Math.min(...page.events.map((event) => event.created_at));
      }
      throw new Error('Too many events to read whole');
    },
    async publish(_relays, event) {
      // nostr-tools would send on a closed connection without awaiting it: an unhandled rejection.
      if (!relay.connected) {
        throw new Error(DISCONNECTED);
      }
      // A refusal (OK false), a timeout and a dropped connection all reject here.
      await relay.publish(event);
    },
  };
}

/** A relay connection `connectSyncClient` can open: nostr-tools' `Relay` fits. */
export interface ConnectableRelay extends SyncRelayConnection {
  connect(options: { timeout: number }): Promise<void>;
  close(): void;
}

export interface ConnectSyncClientOptions {
  /**
   * Offer relays catalog events are copied to after `url` took them (owner
   * catalog). Default: the other offer relays when `url` is the Askr relay,
   * none for any other (a test or local relay never reaches public ones).
   */
  mirrorRelays?: readonly string[];
}

/** Lazily opened connections to the mirror relays, one per relay, reused for the run. */
function mirrorOf(
  relays: readonly string[],
  open: (url: string) => ConnectableRelay,
): { mirror: NonNullable<SyncRelayClient['mirror']>; close: () => void } {
  const connections = new Map<string, Promise<ConnectableRelay>>();
  const connected = new Set<ConnectableRelay>();
  const connectionTo = (url: string): Promise<ConnectableRelay> => {
    let connection = connections.get(url);
    if (connection === undefined) {
      const relay = open(url);
      connected.add(relay);
      connection = relay.connect({ timeout: CONNECTION_TIMEOUT_MS }).then(
        () => relay,
        (error: unknown) => {
          connections.delete(url);
          connected.delete(relay);
          relay.close();
          throw error;
        },
      );
      connections.set(url, connection);
    }
    return connection;
  };
  return {
    mirror: {
      relays,
      async publish(url, event) {
        const relay = await connectionTo(url);
        if (!relay.connected) {
          connections.delete(url);
          connected.delete(relay);
          throw new Error(DISCONNECTED);
        }
        await relay.publish(event);
      },
    },
    close: () => {
      for (const relay of connected) {
        relay.close();
      }
      connected.clear();
      connections.clear();
    },
  };
}

/**
 * A client on its own connection to `url`; `close` ends it, and the mirror
 * connections it opened. A connection that fails or times out is closed too,
 * so a socket that opens late is not left behind.
 */
export async function connectSyncClient(
  url: string,
  open: (url: string) => ConnectableRelay = (relayUrl) => new Relay(relayUrl),
  options: ConnectSyncClientOptions = {},
): Promise<SyncRelayClient & { close: () => void }> {
  const relay = open(url);
  try {
    await relay.connect({ timeout: CONNECTION_TIMEOUT_MS });
  } catch (error) {
    relay.close();
    throw error;
  }
  const mirrorRelays = (
    options.mirrorRelays ?? (ASKR_RELAYS.includes(url) ? MIRROR_RELAYS : [])
  ).filter((mirrorUrl) => mirrorUrl !== url);
  if (mirrorRelays.length === 0) {
    return { ...relaySyncClient(relay), close: () => relay.close() };
  }
  const { mirror, close } = mirrorOf(mirrorRelays, open);
  return {
    ...relaySyncClient(relay),
    mirror,
    close: () => {
      relay.close();
      close();
    },
  };
}
