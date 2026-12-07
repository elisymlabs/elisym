import { describe, expect, it } from 'vitest';
import {
  MAX_RATE_LIMIT_RETRIES,
  RATE_LIMITED_GAP_MS,
  RATE_LIMITED_PACE_MS,
} from '../../src/connectors/constants';
import {
  ShopHttp,
  ShopRateLimitedError,
  ShopRateLimiter,
  SyncDeadlineError,
  getJson,
  rateLimitWait,
} from '../../src/connectors/http';
import { syncConnector } from '../../src/connectors/runner';
import { fetchShopifyProducts } from '../../src/connectors/shopify';
import { verifyOrigin } from '../../src/connectors/verification';
import { FakeWeb, storeKeys } from './helpers';

const SHOP = 'https://tea.example';
const PAGE = `${SHOP}/products.json?limit=250&page=1`;
const REQUEST = { maxBytes: 1_000_000, timeoutMs: 10_000 };

/** A limiter on a manual clock: every wait moves the clock, and is recorded. */
function clockedLimiter(gapMs = 0) {
  const clock = { now: 1_000_000 };
  const waits: number[] = [];
  const limiter = new ShopRateLimiter(
    gapMs,
    () => clock.now,
    async (ms) => {
      waits.push(ms);
      clock.now += ms;
    },
  );
  return { clock, waits, limiter };
}

function limitedThen(times: number, limited: { status: number; headers?: Record<string, string> }) {
  let calls = 0;
  return () => {
    calls += 1;
    return calls <= times
      ? { status: limited.status, headers: limited.headers ?? {}, body: 'slow down' }
      : { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ products: [] }) };
  };
}

describe('a shop that answers "too many requests" (HTTP 429)', () => {
  it('is waited for as it asks and read again, the sync going through', async () => {
    const web = new FakeWeb().route(
      PAGE,
      limitedThen(2, { status: 429, headers: { 'retry-after': '3' } }),
    );
    const { waits, limiter } = clockedLimiter();
    const http = new ShopHttp({ fetch: web.deps(), limiter });
    expect(await fetchShopifyProducts(http, SHOP)).toEqual({ products: [], malformed: 0 });
    expect(web.requests).toHaveLength(3);
    expect(waits).toEqual([3_000, 3_000]);
  });

  it('backs off 2 s, 4 s, ... without Retry-After, and slows every read of the shop', async () => {
    const web = new FakeWeb().route(PAGE, limitedThen(2, { status: 429 }));
    const { clock, waits, limiter } = clockedLimiter();
    const http = new ShopHttp({ fetch: web.deps(), limiter });
    await getJson(http, PAGE, REQUEST, true);
    expect(waits).toEqual([2_000, 4_000]);
    // Another sync's read of the same shop waits out a fresh hold too.
    limiter.holdOff(SHOP, 5_000);
    const before = clock.now;
    await limiter.acquire(SHOP);
    expect(clock.now - before).toBe(5_000);
  });

  it('gives up after its retries with a message that says what happened', async () => {
    const web = new FakeWeb().route(PAGE, {
      status: 429,
      headers: { 'retry-after': '1' },
      body: '',
    });
    const { limiter } = clockedLimiter();
    const http = new ShopHttp({ fetch: web.deps(), limiter });
    const failure = getJson(http, PAGE, REQUEST, true);
    await expect(failure).rejects.toBeInstanceOf(ShopRateLimitedError);
    await expect(failure).rejects.toThrow(
      'tea.example kept answering "too many requests" (HTTP 429): it limits automated readers, and the sync tries again later',
    );
    expect(web.requests).toHaveLength(MAX_RATE_LIMIT_RETRIES + 1);
  });

  it('counts every retry against the sync request budget', async () => {
    const web = new FakeWeb().route(PAGE, {
      status: 429,
      headers: { 'retry-after': '1' },
      body: '',
    });
    const { limiter } = clockedLimiter();
    const http = new ShopHttp({ fetch: web.deps(), limiter, maxRequests: 2 });
    await expect(getJson(http, PAGE, REQUEST, true)).rejects.toThrow(
      'Too many requests for one sync',
    );
  });

  it('reads the wait the shop asks for, and refuses one too long', () => {
    const now = Date.parse('2026-12-05T10:00:00Z');
    const at = (headers: Record<string, string>, status = 429, retry = 0) =>
      rateLimitWait({ status, headers }, retry, now);
    expect(at({ 'retry-after': '7' })).toBe(7_000);
    expect(at({ 'retry-after': 'Sat, 05 Dec 2026 10:00:09 GMT' })).toBe(9_000);
    expect(at({ 'retry-after': 'soon' })).toBe(2_000);
    expect(at({}, 429, 2)).toBe(8_000);
    expect(at({ 'retry-after': '61' })).toBeUndefined();
    expect(at({ 'retry-after': '5' }, 503)).toBe(5_000);
    // A 503 without Retry-After is an outage, not a rate limit: no retry.
    expect(at({}, 503)).toBeUndefined();
    expect(at({ 'retry-after': '5' }, 500)).toBeUndefined();
    expect(at({ 'retry-after': '5' }, 200)).toBeUndefined();
  });
});

describe('rate limits, review round', () => {
  it('lets an owner key proof take a 429 as it is: blocked at once, no waiting', async () => {
    const keys = storeKeys();
    const web = new FakeWeb()
      .route(`${SHOP}/.well-known/askr`, { status: 429, headers: { 'retry-after': '30' } })
      .route(`${SHOP}/`, { status: 429, headers: { 'retry-after': '30' } });
    const { waits, limiter } = clockedLimiter();
    const http = new ShopHttp({ fetch: web.deps(), limiter, maxSlotWaitMs: 10_000 });
    expect(await verifyOrigin(http, SHOP, keys.owner)).toBe('blocked');
    expect(web.requests).toHaveLength(2);
    expect(waits).toEqual([]);
  });

  it('ends a hold-off at the sync deadline', async () => {
    const web = new FakeWeb().route(PAGE, { status: 429, headers: { 'retry-after': '60' } });
    const deadline = new AbortController();
    const http = new ShopHttp({
      fetch: web.deps(),
      limiter: new ShopRateLimiter(0),
      signal: deadline.signal,
    });
    setTimeout(() => deadline.abort(), 50);
    const started = Date.now();
    await expect(getJson(http, PAGE, REQUEST, true)).rejects.toBeInstanceOf(SyncDeadlineError);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('holds off the origin that answered, after a redirect', async () => {
    const OTHER = 'https://www.tea.example';
    const web = new FakeWeb()
      .route(PAGE, {
        status: 301,
        headers: { location: `${OTHER}/products.json?limit=250&page=1` },
      })
      .route(
        `${OTHER}/products.json?limit=250&page=1`,
        limitedThen(1, { status: 429, headers: { 'retry-after': '5' } }),
      );
    const { clock, limiter } = clockedLimiter();
    const http = new ShopHttp({ fetch: web.deps(), limiter });
    await getJson(http, PAGE, REQUEST, true);
    const before = clock.now;
    await limiter.acquire(OTHER);
    // The answering origin is now on the slower pace.
    await limiter.acquire(OTHER);
    expect(clock.now - before).toBeGreaterThanOrEqual(RATE_LIMITED_GAP_MS);
  });

  it('never shortens a longer hold, and keeps a rate-limited shop on the slower pace for a while', async () => {
    const { clock, limiter } = clockedLimiter(500);
    limiter.holdOff(SHOP, 30_000);
    limiter.holdOff(SHOP, 1_000);
    const start = clock.now;
    await limiter.acquire(SHOP);
    expect(clock.now - start).toBe(30_000);
    const next = clock.now;
    await limiter.acquire(SHOP);
    expect(clock.now - next).toBe(RATE_LIMITED_GAP_MS);
    clock.now += RATE_LIMITED_PACE_MS;
    await limiter.acquire(SHOP);
    const after = clock.now;
    await limiter.acquire(SHOP);
    expect(clock.now - after).toBe(500);
  });

  it('honours a Retry-After of exactly the cap', () => {
    expect(rateLimitWait({ status: 429, headers: { 'retry-after': '60' } }, 0)).toBe(60_000);
  });
});

describe('rate limits that cannot be waited out (a shop refusing automated readers)', () => {
  it('takes at once a 429 asking for longer than the caller waits (a preview)', async () => {
    const web = new FakeWeb().route(PAGE, { status: 429, headers: { 'retry-after': '60' } });
    const { waits, limiter } = clockedLimiter();
    const http = new ShopHttp({ fetch: web.deps(), limiter, maxRateLimitWaitMs: 10_000 });
    await expect(getJson(http, PAGE, REQUEST, true)).rejects.toBeInstanceOf(ShopRateLimitedError);
    expect(web.requests).toHaveLength(1);
    expect(waits).toEqual([]);
  });

  it('still waits out a short 429 under that cap', async () => {
    const web = new FakeWeb().route(
      PAGE,
      limitedThen(1, { status: 429, headers: { 'retry-after': '10' } }),
    );
    const { waits, limiter } = clockedLimiter();
    const http = new ShopHttp({ fetch: web.deps(), limiter, maxRateLimitWaitMs: 10_000 });
    expect(await fetchShopifyProducts(http, SHOP)).toEqual({ products: [], malformed: 0 });
    expect(waits).toEqual([10_000]);
  });

  it('takes a 429 as it is when its wait would not end before the deadline', async () => {
    const web = new FakeWeb().route(PAGE, { status: 429, headers: { 'retry-after': '30' } });
    const { clock, waits, limiter } = clockedLimiter();
    const at = (deadlineAt: number) =>
      new ShopHttp({ fetch: web.deps(), limiter, deadlineAt, clock: () => clock.now });
    await expect(getJson(at(clock.now + 30_000), PAGE, REQUEST, true)).rejects.toBeInstanceOf(
      ShopRateLimitedError,
    );
    expect(waits).toEqual([]);
    expect(web.requests).toHaveLength(1);
    // The shop's wait is kept for every later read all the same.
    const held = clock.now;
    await limiter.acquire(SHOP);
    expect(clock.now - held).toBe(30_000);
    // A deadline one wait further off allows that one wait, then the refusal is reported.
    const before = web.requests.length;
    await expect(getJson(at(clock.now + 45_000), PAGE, REQUEST, true)).rejects.toBeInstanceOf(
      ShopRateLimitedError,
    );
    expect(web.requests.length - before).toBe(2);
  });

  it('ends a sync as rate_limited, with the shop named, not as a deadline', async () => {
    const keys = storeKeys();
    const web = new FakeWeb()
      .route(`${SHOP}/`, {
        headers: { 'content-type': 'text/html' },
        body: `<html><head><meta name="askr-verification" content="${keys.ownerNpub}"></head></html>`,
      })
      .route(PAGE, { status: 429, headers: { 'retry-after': '60' } });
    const result = await syncConnector({
      platform: 'shopify',
      url: SHOP,
      owner: keys.owner,
      serverKey: keys.serverKey,
      client: keys.relay,
      origins: [SHOP],
      fetch: web.deps(),
      limiter: new ShopRateLimiter(0),
      maxRateLimitWaitMs: 10_000,
    });
    expect(result).toEqual({
      status: 'error',
      reason: 'rate_limited',
      message:
        'tea.example kept answering "too many requests" (HTTP 429): it limits automated readers, and the sync tries again later',
    });
    expect(keys.relay.published).toEqual([]);
  });
});
