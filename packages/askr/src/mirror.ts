import type { NostrEvent } from 'nostr-tools';

/** Default publishing pace on each relay, events per second (the sync's own pace). */
export const DEFAULT_MIRROR_EVENTS_PER_SEC = 10;

/** A relay's answer that asks the sender to slow down (as damus and nos.lol word it). */
export const RATE_LIMIT_RE = /rate[- ]?limit|slow down|too (?:many|fast)|noting too much/i;

/** Retries of one event a relay rate-limits, each after a longer wait. */
const RATE_LIMIT_RETRIES = 8;
const RATE_LIMIT_BASE_MS = 2_000;
const RATE_LIMIT_MAX_MS = 60_000;
/** Other failures in a row after which a relay is given up for the rest of the run (it is down). */
const FAILURES_TO_GIVE_UP = 3;
const RETRY_MS = 1_000;

export interface RelayMirrorOptions {
  /** The relays besides the required one; the required relay already took each event. */
  relays: readonly string[];
  /** Publish to one relay; resolves on its OK, rejects with its refusal or the failure. */
  publish: (relay: string, event: NostrEvent) => Promise<void>;
  /** Events per second on each relay. */
  pace?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface MirrorShortfall {
  relay: string;
  /** Events this relay did not take. */
  events: number;
  /** The last failure it gave. */
  error: string;
}

interface RelayLane {
  queue: NostrEvent[];
  running?: Promise<void>;
  failed: number;
  lastError: string;
  givenUp: boolean;
  /** Whether it sent anything yet: every later event waits the pace gap first. */
  sentAny: boolean;
  failuresInRow: number;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Copies of events the required relay took, to every other offer relay that
 * buyers read (owner catalog, P1): each relay its own queue, in the order the
 * events came, paced on its own (at most `pace` a second), and waiting out a
 * rate limit with a growing backoff. A relay that keeps failing otherwise is
 * given up for the run; what it missed is reported, never thrown, since the
 * required relay holds every event.
 */
export class RelayMirror {
  private readonly lanes = new Map<string, RelayLane>();
  private readonly gapMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: RelayMirrorOptions) {
    const pace = options.pace ?? DEFAULT_MIRROR_EVENTS_PER_SEC;
    if (!(pace > 0)) {
      throw new Error('pace must be positive');
    }
    this.gapMs = Math.ceil(1000 / pace);
    this.sleep = options.sleep ?? defaultSleep;
    for (const relay of new Set(options.relays)) {
      this.lanes.set(relay, {
        queue: [],
        failed: 0,
        lastError: '',
        givenUp: false,
        sentAny: false,
        failuresInRow: 0,
      });
    }
  }

  /** Queue `event` on every relay. */
  add(event: NostrEvent): void {
    for (const [relay, lane] of this.lanes) {
      if (lane.givenUp) {
        lane.failed += 1;
        continue;
      }
      lane.queue.push(event);
      this.start(relay, lane);
    }
  }

  private start(relay: string, lane: RelayLane): void {
    if (lane.running !== undefined) {
      return;
    }
    lane.running = this.run(relay, lane).finally(() => {
      lane.running = undefined;
      // An event queued while the run was ending.
      if (lane.queue.length > 0) {
        this.start(relay, lane);
      }
    });
  }

  /** Wait for every queue to empty; the relays that missed events, if any. */
  async drain(): Promise<MirrorShortfall[]> {
    for (;;) {
      const running = [...this.lanes.values()].flatMap((lane) =>
        lane.running === undefined ? [] : [lane.running],
      );
      if (running.length === 0) {
        break;
      }
      await Promise.all(running);
    }
    return [...this.lanes].flatMap(([relay, lane]) =>
      lane.failed === 0 ? [] : [{ relay, events: lane.failed, error: lane.lastError }],
    );
  }

  private async run(relay: string, lane: RelayLane): Promise<void> {
    for (let event = lane.queue.shift(); event !== undefined; event = lane.queue.shift()) {
      if (lane.givenUp) {
        lane.failed += 1;
        continue;
      }
      if (lane.sentAny) {
        await this.sleep(this.gapMs);
      }
      lane.sentAny = true;
      const error = await this.send(relay, event);
      if (error === undefined) {
        lane.failuresInRow = 0;
        continue;
      }
      lane.failed += 1;
      lane.lastError = error.message;
      if (!error.rateLimited) {
        lane.failuresInRow += 1;
        if (lane.failuresInRow >= FAILURES_TO_GIVE_UP) {
          lane.givenUp = true;
        }
      }
    }
  }

  /** One event to one relay, with its retries; the failure it ended on, if any. */
  private async send(
    relay: string,
    event: NostrEvent,
  ): Promise<{ message: string; rateLimited: boolean } | undefined> {
    let rateLimits = 0;
    let retried = false;
    for (;;) {
      try {
        await this.options.publish(relay, event);
        return undefined;
      } catch (error) {
        const message = messageOf(error);
        if (RATE_LIMIT_RE.test(message)) {
          if (rateLimits >= RATE_LIMIT_RETRIES) {
            return { message, rateLimited: true };
          }
          await this.sleep(Math.min(RATE_LIMIT_MAX_MS, RATE_LIMIT_BASE_MS * 2 ** rateLimits));
          rateLimits += 1;
          continue;
        }
        if (retried) {
          return { message, rateLimited: false };
        }
        retried = true;
        await this.sleep(RETRY_MS);
      }
    }
  }
}
