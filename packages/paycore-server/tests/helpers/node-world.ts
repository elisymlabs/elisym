import type { QueryPool } from '@merchant-node/checks';
import type { ListenerPool } from '@merchant-node/listener';
import type { PublishPool, PublishRelay } from '@merchant-node/publish';
import type { Filter, NostrEvent } from 'nostr-tools';
import type { SimplePool } from 'nostr-tools/pool';

function tagValues(event: NostrEvent, name: string): string[] {
  return event.tags.filter((tag) => tag[0] === name).map((tag) => tag[1] ?? '');
}

function matches(filter: Filter, event: NostrEvent): boolean {
  if (filter.kinds !== undefined && !filter.kinds.includes(event.kind)) {
    return false;
  }
  if (filter.authors !== undefined && !filter.authors.includes(event.pubkey)) {
    return false;
  }
  if (filter.ids !== undefined && !filter.ids.includes(event.id)) {
    return false;
  }
  for (const name of ['d', 'p', 'a'] as const) {
    const wanted = filter[`#${name}`];
    if (wanted !== undefined && !tagValues(event, name).some((value) => wanted.includes(value))) {
      return false;
    }
  }
  return true;
}

interface Subscription {
  relays: string[];
  filter: Filter;
  params: Parameters<ListenerPool['subscribe']>[2];
  closed: boolean;
}

/**
 * Every relay at once, as one store of events: what any pool publishes is
 * served to every pool's reads (once per event id). `refuse` decides which
 * publishes a relay does not take.
 */
export class RelayWorld {
  readonly events: NostrEvent[] = [];
  readonly pools: WorldPool[] = [];
  refuse: (event: NostrEvent, relay: string) => boolean = () => false;
  /** Relays whose EOSE-tracked reads close before EOSE (`subscribeEose`). */
  readonly eoseRefused = new Set<string>();
  /** Runs before each read is answered (tests record what the database held then). */
  beforeQuery: (() => Promise<void>) | undefined;
  queries = 0;

  /** A new pool on this world (a `StorePools` factory). */
  pool(): WorldPool {
    const pool = new WorldPool(this);
    this.pools.push(pool);
    return pool;
  }

  /** The factory `StorePools` takes. */
  factory(): () => SimplePool {
    // The fake speaks the parts of SimplePool a store node, its checks and its setup use.
    return () => this.pool() as unknown as SimplePool;
  }

  add(event: NostrEvent): void {
    if (!this.events.some((known) => known.id === event.id)) {
      this.events.push(event);
    }
  }

  /**
   * Hand `wrap` to every live subscription of an open pool that waits for its
   * recipient (on `relay` only, when named).
   */
  deliver(wrap: NostrEvent, relay?: string): void {
    for (const pool of this.pools) {
      pool.deliver(wrap, relay);
    }
  }

  /** The relays some open pool holds a live subscription on, sorted. */
  liveRelays(): string[] {
    const relays = this.pools.flatMap((pool) =>
      pool.destroyed
        ? []
        : pool.live
            .filter((subscription) => !subscription.closed)
            .flatMap((subscription) => subscription.relays),
    );
    return [...new Set(relays)].sort();
  }
}

export class WorldPool implements ListenerPool, PublishPool, QueryPool {
  readonly live: Subscription[] = [];
  readonly published: NostrEvent[] = [];
  destroyed = false;

  constructor(private readonly world: RelayWorld) {}

  async querySync(_relays: string[], filter: Filter): Promise<NostrEvent[]> {
    this.world.queries += 1;
    await this.world.beforeQuery?.();
    return this.world.events.filter((event) => matches(filter, event));
  }

  subscribe(relays: string[], filter: Filter, params: Subscription['params']) {
    const entry: Subscription = { relays, filter, params, closed: false };
    this.live.push(entry);
    return {
      close: () => {
        entry.closed = true;
      },
    };
  }

  /**
   * Every stored event the filter matches, then the close nostr-tools reports
   * at EOSE (`closed automatically on eose`), as a relay that read through.
   * `eoseRefused` relays close without it (a read cut short).
   */
  subscribeEose(
    relays: string[],
    filter: Filter,
    params: {
      onevent?: (event: NostrEvent) => void;
      onclose?: (reasons: string[]) => void;
    },
  ) {
    let closed = false;
    queueMicrotask(() => {
      if (closed || this.destroyed) {
        return;
      }
      const cut = relays.some((relay) => this.world.eoseRefused.has(relay));
      if (!cut) {
        for (const event of this.world.events.filter((stored) => matches(filter, stored))) {
          params.onevent?.(event);
        }
      }
      params.onclose?.(
        relays.map(() => (cut ? 'connection closed' : 'closed automatically on eose')),
      );
    });
    return {
      close: () => {
        closed = true;
      },
    };
  }

  ensureRelay(url: string): Promise<PublishRelay> {
    return Promise.resolve({
      publish: (event: NostrEvent) => {
        if (this.destroyed || this.world.refuse(event, url)) {
          return Promise.reject(new Error('blocked: refused'));
        }
        this.published.push(event);
        this.world.add(event);
        return Promise.resolve('');
      },
      auth: () => Promise.resolve(''),
    });
  }

  deliver(wrap: NostrEvent, relay?: string): void {
    if (this.destroyed) {
      return;
    }
    for (const subscription of this.live) {
      if (
        !subscription.closed &&
        (relay === undefined || subscription.relays.includes(relay)) &&
        matches(subscription.filter, wrap)
      ) {
        subscription.params.onevent(wrap);
      }
    }
  }

  destroy(): void {
    this.destroyed = true;
    for (const subscription of this.live) {
      subscription.closed = true;
    }
  }
}
