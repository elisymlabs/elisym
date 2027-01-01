import { KIND_CATALOG_AUTH, type MirrorShortfall, RelayMirror } from '@elisym/askr';
import { KIND_DELETION, KIND_STORE_AUTH, tagValues } from '@elisym/commerce';
import type { NostrEvent } from 'nostr-tools';
import type { ServerPool } from './relay/pool';
import { messageOf, publishToRelay } from './relay/publish';
import { MAX_PUBLISH_ATTEMPTS, type StoreDirectory } from './state/stores';

/**
 * Publish the stored O-signed events of active stores (7.3), marking each
 * published only once the relay accepted it. A failed publish is retried with
 * a growing backoff; only the relay's explicit refusals count toward
 * `MAX_PUBLISH_ATTEMPTS`, past which the event is no longer retried (logged,
 * and shown in the admin; storing it again retries it). An unreachable relay
 * never stops an event: a run ends at the first one, and its events keep
 * being retried at the backoff's interval, however long the outage. Runs are
 * serialized.
 */
export class StoreEventPublisher {
  private running: Promise<void> = Promise.resolve();
  private readonly now: () => number;

  constructor(
    private readonly deps: {
      directory: StoreDirectory;
      pool: Pick<ServerPool, 'ensureRelay'>;
      relayUrl: string;
      /** Offer relays an owner's catalog authority is copied to once `relayUrl` took it (owner catalog). */
      mirrorRelays?: readonly string[];
      log: (message: string) => void;
      now?: () => number;
      sleep?: (ms: number) => Promise<void>;
    },
  ) {
    this.now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  }

  run(): Promise<void> {
    this.running = this.running.then(() =>
      this.publishPending().catch((error: unknown) => {
        this.deps.log(`store event publish failed: ${messageOf(error)}`);
      }),
    );
    return this.running;
  }

  private async publishPending(): Promise<void> {
    const mirror = this.mirror();
    try {
      await this.publishEach(mirror);
    } finally {
      // Copies run beside the main run; their shortfalls are logged, never marked or retried here.
      void mirror?.drain().then((shortfalls) => this.logShortfalls(shortfalls));
    }
  }

  private mirror(): RelayMirror | undefined {
    const relays = (this.deps.mirrorRelays ?? []).filter((relay) => relay !== this.deps.relayUrl);
    if (relays.length === 0) {
      return undefined;
    }
    return new RelayMirror({
      relays,
      publish: async (relay, event) => {
        const outcome = await publishToRelay(this.deps.pool, relay, event);
        if (outcome.status !== 'accepted') {
          throw new Error(outcome.reason);
        }
      },
      ...(this.deps.sleep === undefined ? {} : { sleep: this.deps.sleep }),
    });
  }

  private logShortfalls(shortfalls: readonly MirrorShortfall[]): void {
    for (const shortfall of shortfalls) {
      this.deps.log(
        `${shortfall.relay} did not take ${shortfall.events} catalog authority event(s): ${shortfall.error}`,
      );
    }
  }

  private async publishEach(mirror: RelayMirror | undefined): Promise<void> {
    for (const { event } of await this.deps.directory.unpublishedEvents(this.now())) {
      const outcome = await publishToRelay(this.deps.pool, this.deps.relayUrl, event);
      if (outcome.status === 'accepted') {
        await this.deps.directory.markPublished(event.id);
        if (isCatalogAuthority(event)) {
          mirror?.add(event);
        }
        continue;
      }
      const refused = outcome.status === 'refused';
      const failures = await this.deps.directory.markPublishFailed(event.id, this.now(), refused);
      if (!refused) {
        this.deps.log(`relay unreachable for store event ${event.id}: ${outcome.reason}`);
        // The rest would meet the same relay: they wait for the next run.
        return;
      }
      this.deps.log(
        failures >= MAX_PUBLISH_ATTEMPTS
          ? `relay refused store event ${event.id} ${failures} times (${outcome.reason}): no longer retried`
          : `relay refused store event ${event.id}: ${outcome.reason}`,
      );
    }
  }
}

/**
 * An owner's word on who writes its catalog: a 30497 or 30490, or a NIP-09
 * deletion naming one. Buyers read these on every offer relay (owner catalog).
 */
export function isCatalogAuthority(event: NostrEvent): boolean {
  if (event.kind === KIND_CATALOG_AUTH || event.kind === KIND_STORE_AUTH) {
    return true;
  }
  return (
    event.kind === KIND_DELETION &&
    tagValues(event.tags, 'a').some(
      (address) =>
        address.startsWith(`${KIND_CATALOG_AUTH}:`) || address.startsWith(`${KIND_STORE_AUTH}:`),
    )
  );
}
