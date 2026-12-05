import { describe, expect, it } from 'vitest';
import { MAX_RATE_LIMIT_RETRIES } from '../../src/connectors/constants';
import { ShopHttp, ShopRateLimiter, getJson, rateLimitWait } from '../../src/connectors/http';
import { fetchShopifyProducts } from '../../src/connectors/shopify';
import { FakeWeb } from './helpers';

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
    await expect(getJson(http, PAGE, REQUEST, true)).rejects.toThrow(
      'The shop is limiting how fast tea.example can be read (HTTP 429): the sync tries again later',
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
