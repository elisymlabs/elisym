import {
  DEFAULT_SHOP_GAP_MS,
  MAX_RATE_LIMIT_RETRIES,
  MAX_RATE_LIMIT_WAIT_MS,
  MAX_REQUESTS_PER_SYNC,
  RATE_LIMITED_GAP_MS,
  RATE_LIMITED_PACE_MS,
  RATE_LIMIT_BASE_WAIT_MS,
} from './constants';
import {
  type FetchGuardDeps,
  type GuardedRequest,
  type GuardedResponse,
  guardedFetch,
} from './fetch-guard';

const MAX_TRACKED_SHOPS = 10_000;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Per-shop rate limit: requests to one origin are spaced at least `gapMs`
 * apart, whatever store or sync makes them. Share one instance across syncs.
 */
export class ShopRateLimiter {
  private readonly nextAt = new Map<string, number>();
  /** Origins that rate-limited a read lately, until when they are read at the slower pace. */
  private readonly slowUntil = new Map<string, number>();
  /** Of those, the ones whose answer was 429 "too many requests" (not a 503), until when. */
  private readonly tooManyUntil = new Map<string, number>();

  constructor(
    private readonly gapMs: number = DEFAULT_SHOP_GAP_MS,
    private readonly clock: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = defaultSleep,
  ) {}

  /**
   * Wait for this origin's next slot and take it. With `maxWaitMs`, a slot
   * further off is not booked: the caller gives up at once instead of holding
   * a place in a long queue (an owner key proof, K21).
   */
  async acquire(origin: string, maxWaitMs?: number, signal?: AbortSignal): Promise<void> {
    const now = this.clock();
    if (this.nextAt.size > MAX_TRACKED_SHOPS) {
      for (const [stored, at] of this.nextAt) {
        if (at <= now) {
          this.nextAt.delete(stored);
        }
      }
      for (const map of [this.slowUntil, this.tooManyUntil]) {
        for (const [stored, until] of map) {
          if (until <= now) {
            map.delete(stored);
          }
        }
      }
    }
    const at = Math.max(now, this.nextAt.get(origin) ?? 0);
    if (maxWaitMs !== undefined && at - now > maxWaitMs) {
      throw new ShopBusyError();
    }
    const slow = (this.slowUntil.get(origin) ?? 0) > now;
    this.nextAt.set(origin, at + (slow ? Math.max(this.gapMs, RATE_LIMITED_GAP_MS) : this.gapMs));
    if (at > now) {
      await this.wait(at - now, signal);
    }
  }

  /** Sleep, ended early by the sync's deadline (`SyncDeadlineError`). */
  private async wait(ms: number, signal: AbortSignal | undefined): Promise<void> {
    if (signal === undefined) {
      await this.sleep(ms);
      return;
    }
    if (signal.aborted) {
      throw new SyncDeadlineError();
    }
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<void>((resolve) => {
      onAbort = () => resolve();
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      await Promise.race([this.sleep(ms), aborted]);
    } finally {
      if (onAbort !== undefined) {
        signal.removeEventListener('abort', onAbort);
      }
    }
    if (signal.aborted) {
      throw new SyncDeadlineError();
    }
  }

  /**
   * The shop asked to slow down: no request to `origin` from any sync before `waitMs` from now.
   * `tooManyRequests` when it said so with 429 (a 503 with `Retry-After` is an outage instead).
   */
  holdOff(origin: string, waitMs: number, tooManyRequests = true): void {
    const now = this.clock();
    this.nextAt.set(origin, Math.max(this.nextAt.get(origin) ?? 0, now + waitMs));
    this.slowUntil.set(origin, now + RATE_LIMITED_PACE_MS);
    if (tooManyRequests) {
      this.tooManyUntil.set(origin, now + RATE_LIMITED_PACE_MS);
    }
  }

  /** Entries kept across all origins (slots and rate-limit marks): bounded by the pruning. */
  get trackedEntries(): number {
    return this.nextAt.size + this.slowUntil.size + this.tooManyUntil.size;
  }

  /** Whether `origin` answered a read with 429 "too many requests" lately. */
  rateLimited(origin: string): boolean {
    return (this.tooManyUntil.get(origin) ?? 0) > this.clock();
  }
}

/**
 * How long a rate-limited answer asks to wait, in ms: its `Retry-After` (seconds or an HTTP
 * date), else `RATE_LIMIT_BASE_WAIT_MS` doubled per retry so far. Undefined when the answer is
 * no rate limit, or asks for longer than `MAX_RATE_LIMIT_WAIT_MS`.
 */
export function rateLimitWait(
  response: Pick<GuardedResponse, 'status' | 'headers'>,
  retry: number,
  now: number = Date.now(),
): number | undefined {
  const header = response.headers['retry-after']?.trim();
  if (response.status !== 429 && !(response.status === 503 && header !== undefined)) {
    return undefined;
  }
  let waitMs = RATE_LIMIT_BASE_WAIT_MS * 2 ** retry;
  if (header !== undefined && header !== '') {
    const seconds = /^\d+$/u.test(header) ? Number(header) * 1000 : Date.parse(header) - now;
    if (Number.isFinite(seconds)) {
      waitMs = Math.max(0, seconds);
    }
  }
  return waitMs > MAX_RATE_LIMIT_WAIT_MS ? undefined : waitMs;
}

/** An origin's next slot is further off than the caller would wait. */
export class ShopBusyError extends Error {
  constructor() {
    super('The shop is busy with other reads');
    this.name = 'ShopBusyError';
  }
}

export class RequestBudgetError extends Error {
  constructor() {
    super('Too many requests for one sync');
    this.name = 'RequestBudgetError';
  }
}

/**
 * The shop answered "too many requests" (HTTP 429) and the read cannot wait it out: its retries
 * are spent, or the wait asked for is longer than the caller waits or outlasts the deadline.
 */
export class ShopRateLimitedError extends Error {
  constructor(readonly host: string) {
    super(`${host} answered "too many requests" (HTTP 429), as some sites do to automated readers`);
    this.name = 'ShopRateLimitedError';
  }
}

/** The sync ran past its overall deadline: nothing it read is used. */
export class SyncDeadlineError extends Error {
  constructor() {
    super('The sync took longer than its deadline');
    this.name = 'SyncDeadlineError';
  }
}

export interface ShopHttpDeps {
  fetch?: FetchGuardDeps;
  limiter?: ShopRateLimiter;
  maxRequests?: number;
  /** The sync's overall deadline: once aborted, every request in flight or to come fails. */
  signal?: AbortSignal;
  /** Wait at most this long for an origin's slot; a later one fails the request at once. */
  maxSlotWaitMs?: number;
  /**
   * When the deadline `signal` fires (epoch ms): a rate-limited answer whose wait would not end
   * before it is taken as it is, so the sync reports the refusal instead of running out of time.
   */
  deadlineAt?: number;
  /**
   * A rate-limited answer asking for longer than this is taken as it is (a preview), and a slot
   * behind a shop's hold-off longer than this is not waited for. Unset: `MAX_RATE_LIMIT_WAIT_MS`.
   */
  maxRateLimitWaitMs?: number;
  clock?: () => number;
  /**
   * Pages read lately, shared by every ShopHttp given the same cache: a page
   * read within `ttlMs` is answered from it, with no request and no slot.
   */
  cache?: PageCache;
}

/**
 * Recent page reads by URL (K21): many proofs of one store read its pages
 * once. Only reads that succeeded are kept: a read still running belongs to
 * its own proof (its deadline, its budget), and a failed one says nothing of
 * the page.
 */
export class PageCache {
  private readonly pages = new Map<string, { at: number; response: GuardedResponse }>();

  constructor(
    private readonly ttlMs: number,
    private readonly clock: () => number = Date.now,
  ) {}

  /** A recent successful read of `url`, or `read`'s, kept once it succeeds. */
  async get(url: string, read: () => Promise<GuardedResponse>): Promise<GuardedResponse> {
    const cached = this.pages.get(url);
    if (cached !== undefined && this.clock() - cached.at < this.ttlMs) {
      return cached.response;
    }
    const response = await read();
    const now = this.clock();
    if (this.pages.size >= MAX_CACHED_PAGES) {
      for (const [stored, entry] of this.pages) {
        if (now - entry.at >= this.ttlMs) {
          this.pages.delete(stored);
        }
      }
    }
    if (this.pages.size < MAX_CACHED_PAGES) {
      this.pages.set(url, { at: now, response });
    }
    return response;
  }
}

/** Pages a PageCache keeps at most. */
const MAX_CACHED_PAGES = 1_000;

function hostOf(origin: string): string {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

/**
 * Guarded, rate-limited GETs for one sync, with a request budget and an
 * overall deadline. Every request counts, redirect hops included.
 */
export class ShopHttp {
  private requests = 0;
  private readonly limiter: ShopRateLimiter;
  private readonly maxRequests: number;

  constructor(private readonly deps: ShopHttpDeps = {}) {
    this.limiter = deps.limiter ?? new ShopRateLimiter();
    this.maxRequests = deps.maxRequests ?? MAX_REQUESTS_PER_SYNC;
  }

  get requestCount(): number {
    return this.requests;
  }

  private checkDeadline(): void {
    if (this.deps.signal?.aborted) {
      throw new SyncDeadlineError();
    }
  }

  /** Count one request against the budget and wait for its origin's slot. */
  private async take(origin: string): Promise<void> {
    this.checkDeadline();
    this.requests += 1;
    if (this.requests > this.maxRequests) {
      throw new RequestBudgetError();
    }
    // A slot further off than the caller waits is not booked (`maxSlotWaitMs`). Nor is one after
    // the deadline, or, for a read with a rate-limit cap (a preview), one behind a shop's hold-off
    // longer than that cap: those end now, as the rate limit or the deadline they are.
    let maxWaitMs = this.deps.maxSlotWaitMs;
    let bound: 'slot' | 'deadline' | 'rate_limit' = 'slot';
    const now = (this.deps.clock ?? Date.now)();
    if (this.deps.deadlineAt !== undefined) {
      const left = Math.max(0, this.deps.deadlineAt - now);
      if (maxWaitMs === undefined || left < maxWaitMs) {
        maxWaitMs = left;
        bound = 'deadline';
      }
    }
    const cap = this.deps.maxRateLimitWaitMs;
    if (
      cap !== undefined &&
      this.limiter.rateLimited(origin) &&
      (maxWaitMs === undefined || cap < maxWaitMs)
    ) {
      maxWaitMs = cap;
      bound = 'rate_limit';
    }
    try {
      await this.limiter.acquire(origin, maxWaitMs, this.deps.signal);
    } catch (error) {
      if (!(error instanceof ShopBusyError) || bound === 'slot') {
        throw error;
      }
      if (bound === 'rate_limit' || this.limiter.rateLimited(origin)) {
        throw new ShopRateLimitedError(hostOf(origin));
      }
      throw new SyncDeadlineError();
    }
  }

  async get(url: string, request: GuardedRequest): Promise<GuardedResponse> {
    const cache = this.deps.cache;
    return cache === undefined
      ? this.read(url, request)
      : cache.get(url, () => this.read(url, request));
  }

  private async read(url: string, request: GuardedRequest): Promise<GuardedResponse> {
    const origin = originOf(url);
    for (let retry = 0; ; retry += 1) {
      await this.take(origin);
      let response: GuardedResponse;
      try {
        response = await guardedFetch(
          url,
          {
            ...request,
            ...(this.deps.signal ? { signal: this.deps.signal } : {}),
            beforeRedirect: (next) => this.take(next.origin),
          },
          this.deps.fetch,
        );
      } catch (error) {
        this.checkDeadline();
        throw error;
      }
      // A shop that says "too many requests" is waited for, and every read of it slows down,
      // instead of failing the whole sync on its first refusal. A read with a short slot wait
      // (an owner key proof) only needs the answer: it takes the refusal as it is.
      const retries = this.deps.maxSlotWaitMs === undefined;
      const now = (this.deps.clock ?? Date.now)();
      const waitMs =
        retries && retry < MAX_RATE_LIMIT_RETRIES ? rateLimitWait(response, retry, now) : undefined;
      if (waitMs === undefined) {
        return response;
      }
      // Every later read of the shop keeps the wait it asked for, whether or not this one waits.
      this.limiter.holdOff(originOf(response.url), waitMs, response.status === 429);
      // A wait longer than the caller waits (a preview), or one that would outlast the deadline,
      // only loses the answer: report it now instead.
      const cap = this.deps.maxRateLimitWaitMs;
      if (
        (cap !== undefined && waitMs > cap) ||
        (this.deps.deadlineAt !== undefined && now + waitMs >= this.deps.deadlineAt)
      ) {
        return response;
      }
    }
  }
}

/** The public source is closed: 401/403/404, or an answer that is not the expected JSON. */
export class SourceClosedError extends Error {
  constructor(
    readonly url: string,
    readonly reason: string,
    readonly httpStatus?: number,
  ) {
    super(`Source closed: ${reason}`);
    this.name = 'SourceClosedError';
  }
}

const CLOSED_STATUSES = new Set([401, 403, 404]);

/**
 * Read JSON from a platform endpoint. On the first request of a source a
 * closed status or a non-JSON answer (a password page, a login redirect) is
 * `SourceClosedError`; later requests fail with a plain error, since a partial
 * read must never be synced as the whole catalog.
 */
export async function getJson(
  http: ShopHttp,
  url: string,
  request: GuardedRequest,
  firstOfSource: boolean,
): Promise<unknown> {
  const response = await http.get(url, {
    ...request,
    accept: 'application/json',
  });
  if (response.status !== 200) {
    if (response.status === 429) {
      throw new ShopRateLimitedError(new URL(url).host);
    }
    if (firstOfSource && CLOSED_STATUSES.has(response.status)) {
      throw new SourceClosedError(url, `HTTP ${response.status}`, response.status);
    }
    throw new Error(`HTTP ${response.status} from ${url}`);
  }
  try {
    return JSON.parse(response.body);
  } catch {
    if (firstOfSource) {
      throw new SourceClosedError(url, 'not JSON', response.status);
    }
    throw new Error(`Not JSON from ${url}`);
  }
}
