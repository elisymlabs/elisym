import { describe, expect, it } from 'vitest';
import {
  MAX_RATE_LIMIT_RETRIES,
  RATE_LIMITED_GAP_MS,
  RATE_LIMITED_PACE_MS,
} from '../../src/connectors/constants';
import { fetchGoogleFeed } from '../../src/connectors/google-feed';
import {
  ShopBusyError,
  ShopHttp,
  ShopRateLimitedError,
  ShopRateLimiter,
  SyncDeadlineError,
  getJson,
  rateLimitWait,
} from '../../src/connectors/http';
import { type ConnectorSyncOptions, syncConnector } from '../../src/connectors/runner';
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
      'tea.example answered "too many requests" (HTTP 429), as some sites do to automated readers',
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
        'tea.example answered "too many requests" (HTTP 429), as some sites do to automated readers',
    });
    expect(keys.relay.published).toEqual([]);
  });
});

describe('rate limits, review round 2', () => {
  const homeWith = (npub: string) => ({
    headers: { 'content-type': 'text/html' },
    body: `<html><head><meta name="askr-verification" content="${npub}"></head></html>`,
  });
  const LIMITED = { status: 429, headers: { 'retry-after': '60' }, body: '' };
  const PRODUCTS_OK = {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ products: [] }),
  };
  function sync(web: FakeWeb, overrides: Partial<ConnectorSyncOptions> = {}) {
    const keys = storeKeys();
    return {
      keys,
      run: (route?: (npub: string) => void) => {
        route?.(keys.ownerNpub);
        return syncConnector({
          platform: 'shopify',
          url: SHOP,
          owner: keys.owner,
          serverKey: keys.serverKey,
          client: keys.relay,
          origins: [SHOP],
          fetch: web.deps(),
          limiter: new ShopRateLimiter(0),
          importPolicies: false,
          currency: 'USD',
          ...overrides,
        });
      },
    };
  }
  const RATE_LIMITED = {
    status: 'error',
    reason: 'rate_limited',
    message:
      'tea.example answered "too many requests" (HTTP 429), as some sites do to automated readers',
  };

  it('reports a shop answering 429 on every page as rate_limited, not a failed proof', async () => {
    const web = new FakeWeb()
      .route(`${SHOP}/.well-known/askr`, LIMITED)
      .route(`${SHOP}/`, LIMITED)
      .route(PAGE, LIMITED);
    expect(await sync(web, { maxRateLimitWaitMs: 10_000 }).run()).toEqual(RATE_LIMITED);
  });

  it('does not call the meta tag missing when the home page answered 429', async () => {
    const web = new FakeWeb().route(`${SHOP}/`, LIMITED).route(PAGE, PRODUCTS_OK);
    expect(await sync(web, { maxRateLimitWaitMs: 10_000 }).run()).toEqual(RATE_LIMITED);
  });

  it('still says not_found when the home page was read without the tag after a 429', async () => {
    // A scheduled sync: the well-known file is refused with 429 until its retries are spent, then
    // the home page reads, without the tag.
    const web = new FakeWeb()
      .route(`${SHOP}/.well-known/askr`, { status: 429, body: '' })
      .route(`${SHOP}/`, { headers: { 'content-type': 'text/html' }, body: '<html></html>' });
    const { limiter } = clockedLimiter();
    expect(await sync(web, { limiter }).run()).toEqual({
      status: 'verification_failed',
      failures: [{ origin: SHOP, reason: 'not_found' }],
    });
  });

  it('keeps an owner key proof as it was: a 429-hidden home page is not_found or blocked', async () => {
    const keys = storeKeys();
    const limiter = new ShopRateLimiter(0);
    const proof = () => new ShopHttp({ fetch: web.deps(), limiter, maxSlotWaitMs: 10_000 });
    const web = new FakeWeb().route(`${SHOP}/`, LIMITED);
    expect(await verifyOrigin(proof(), SHOP, keys.owner)).toBe('not_found');
  });

  it('a scheduled sync (no cap) waits out a 30 s Retry-After and goes through', async () => {
    let calls = 0;
    const { waits, limiter } = clockedLimiter();
    const web = new FakeWeb();
    const job = sync(web, { limiter });
    const result = await job.run((npub) => {
      web.route(`${SHOP}/`, homeWith(npub)).route(PAGE, () => {
        calls += 1;
        return calls === 1
          ? { status: 429, headers: { 'retry-after': '30' }, body: '' }
          : PRODUCTS_OK;
      });
    });
    // The read went through after the wait (publishing is not this test's concern).
    expect(result).not.toMatchObject({ reason: 'rate_limited' });
    expect(calls).toBe(2);
    expect(waits).toContain(30_000);
  });

  it('a sync whose deadline comes before the wait reports rate_limited at once', async () => {
    const { waits, limiter } = clockedLimiter();
    const web = new FakeWeb();
    const job = sync(web, { limiter, deadlineMs: 20_000 });
    const result = await job.run((npub) => {
      web
        .route(`${SHOP}/`, homeWith(npub))
        .route(PAGE, { status: 429, headers: { 'retry-after': '30' }, body: '' });
    });
    expect(result).toEqual(RATE_LIMITED);
    expect(waits).toEqual([]);
  });

  it('keeps the hold-off a preview did not wait for, for every later read', async () => {
    const web = new FakeWeb().route(PAGE, LIMITED);
    const { clock, limiter } = clockedLimiter();
    const http = new ShopHttp({ fetch: web.deps(), limiter, maxRateLimitWaitMs: 10_000 });
    await expect(getJson(http, PAGE, REQUEST, true)).rejects.toBeInstanceOf(ShopRateLimitedError);
    expect(limiter.rateLimited(SHOP)).toBe(true);
    const before = clock.now;
    await limiter.acquire(SHOP);
    expect(clock.now - before).toBe(60_000);
  });

  it('does not queue a preview behind a hold-off longer than its cap', async () => {
    const web = new FakeWeb().route(PAGE, PRODUCTS_OK);
    const { waits, limiter } = clockedLimiter();
    limiter.holdOff(SHOP, 60_000);
    const http = new ShopHttp({ fetch: web.deps(), limiter, maxRateLimitWaitMs: 10_000 });
    await expect(getJson(http, PAGE, REQUEST, true)).rejects.toBeInstanceOf(ShopRateLimitedError);
    expect(waits).toEqual([]);
    expect(web.requests).toHaveLength(0);
  });

  it('does not book a slot after the deadline: rate_limited behind a hold-off, else the deadline', async () => {
    const web = new FakeWeb().route(PAGE, PRODUCTS_OK);
    const held = clockedLimiter();
    held.limiter.holdOff(SHOP, 60_000);
    const behindHold = new ShopHttp({
      fetch: web.deps(),
      limiter: held.limiter,
      deadlineAt: held.clock.now + 30_000,
      clock: () => held.clock.now,
    });
    await expect(getJson(behindHold, PAGE, REQUEST, true)).rejects.toBeInstanceOf(
      ShopRateLimitedError,
    );
    expect(held.waits).toEqual([]);
    const busy = clockedLimiter(60_000);
    await busy.limiter.acquire(SHOP);
    const behindQueue = new ShopHttp({
      fetch: web.deps(),
      limiter: busy.limiter,
      deadlineAt: busy.clock.now + 30_000,
      clock: () => busy.clock.now,
    });
    await expect(getJson(behindQueue, PAGE, REQUEST, true)).rejects.toBeInstanceOf(
      SyncDeadlineError,
    );
    expect(busy.waits).toEqual([]);
    expect(web.requests).toHaveLength(0);
  });

  it('reports a product feed answering 429 as the rate limit', async () => {
    const FEED = 'https://feeds.tea.example/products.xml';
    const web = new FakeWeb().route(FEED, LIMITED);
    const http = new ShopHttp({
      fetch: web.deps(),
      limiter: new ShopRateLimiter(0),
      maxRateLimitWaitMs: 10_000,
    });
    await expect(fetchGoogleFeed(http, FEED)).rejects.toBeInstanceOf(ShopRateLimitedError);
  });
});

describe('rate limits, review round 3', () => {
  const html = (body: string) => ({ headers: { 'content-type': 'text/html' }, body });
  function run(web: FakeWeb, overrides: Partial<ConnectorSyncOptions> = {}) {
    const keys = storeKeys();
    return syncConnector({
      platform: 'shopify',
      url: SHOP,
      owner: keys.owner,
      serverKey: keys.serverKey,
      client: keys.relay,
      origins: [SHOP],
      fetch: web.deps(),
      limiter: clockedLimiter().limiter,
      importPolicies: false,
      currency: 'USD',
      ...overrides,
    });
  }
  const RATE_LIMITED = {
    status: 'error',
    reason: 'rate_limited',
    message:
      'tea.example answered "too many requests" (HTTP 429), as some sites do to automated readers',
  };

  it('keeps a bot check (403) a blocked proof, not a rate limit', async () => {
    const web = new FakeWeb()
      .route(`${SHOP}/.well-known/askr`, { status: 403, body: '' })
      .route(`${SHOP}/`, { status: 403, body: '' });
    expect(await run(web)).toEqual({
      status: 'verification_failed',
      failures: [{ origin: SHOP, reason: 'blocked' }],
    });
  });

  it('keeps a 503 with Retry-After an outage in a preview: blocked, never "429"', async () => {
    const outage = { status: 503, headers: { 'retry-after': '30' }, body: '' };
    const web = new FakeWeb().route(`${SHOP}/.well-known/askr`, outage).route(`${SHOP}/`, outage);
    expect(await run(web, { maxRateLimitWaitMs: 10_000 })).toEqual({
      status: 'verification_failed',
      failures: [{ origin: SHOP, reason: 'blocked' }],
    });
  });

  it('reports a scheduled sync answered 429 on every page, after its retries, as rate_limited', async () => {
    const limited = { status: 429, headers: { 'retry-after': '1' }, body: '' };
    const web = new FakeWeb().route(`${SHOP}/.well-known/askr`, limited).route(`${SHOP}/`, limited);
    expect(await run(web)).toEqual(RATE_LIMITED);
  });

  it('reports rate_limited when the well-known file answered 429 and the home page is missing', async () => {
    const web = new FakeWeb()
      .route(`${SHOP}/.well-known/askr`, { status: 429, body: '' })
      .route(`${SHOP}/`, { status: 404, body: '' });
    expect(await run(web)).toEqual(RATE_LIMITED);
  });

  it('lets a preview wait in an ordinary queue longer than its cap: the cap is for rate limits', async () => {
    const web = new FakeWeb().route(PAGE, {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ products: [] }),
    });
    const { waits, limiter } = clockedLimiter(60_000);
    await limiter.acquire(SHOP);
    const http = new ShopHttp({ fetch: web.deps(), limiter, maxRateLimitWaitMs: 10_000 });
    expect(await getJson(http, PAGE, REQUEST, true)).toEqual({ products: [] });
    expect(waits).toEqual([60_000]);
  });

  it('forgets a rate limit after the slower pace ends', () => {
    const { clock, limiter } = clockedLimiter();
    limiter.holdOff(SHOP, 1_000);
    expect(limiter.rateLimited(SHOP)).toBe(true);
    clock.now += RATE_LIMITED_PACE_MS;
    expect(limiter.rateLimited(SHOP)).toBe(false);
    limiter.holdOff(SHOP, 1_000, false);
    expect(limiter.rateLimited(SHOP)).toBe(false);
  });

  it('keeps a slot wait cap of its own (a proof): ShopBusyError, whatever the deadline', async () => {
    const web = new FakeWeb().route(PAGE, html(''));
    const { clock, waits, limiter } = clockedLimiter(60_000);
    await limiter.acquire(SHOP);
    const proof = new ShopHttp({ fetch: web.deps(), limiter, maxSlotWaitMs: 10_000 });
    await expect(proof.get(PAGE, REQUEST)).rejects.toBeInstanceOf(ShopBusyError);
    // With both, the nearer bound decides: a deadline before the slot wait cap is the deadline.
    const both = new ShopHttp({
      fetch: web.deps(),
      limiter,
      maxSlotWaitMs: 90_000,
      deadlineAt: clock.now + 30_000,
      clock: () => clock.now,
    });
    await expect(both.get(PAGE, REQUEST)).rejects.toBeInstanceOf(SyncDeadlineError);
    expect(waits).toEqual([]);
    expect(web.requests).toHaveLength(0);
  });
});

describe('rate limits, review round 4', () => {
  it('keeps a 503 outage on the slower pace without calling it a rate limit', async () => {
    const { clock, limiter } = clockedLimiter(500);
    limiter.holdOff(SHOP, 0, false);
    expect(limiter.rateLimited(SHOP)).toBe(false);
    await limiter.acquire(SHOP);
    const before = clock.now;
    await limiter.acquire(SHOP);
    expect(clock.now - before).toBe(RATE_LIMITED_GAP_MS);
  });

  it('prunes expired slots and rate-limit marks once many shops are tracked', async () => {
    const { clock, limiter } = clockedLimiter();
    for (let index = 0; index <= 10_000; index += 1) {
      limiter.holdOff(`https://shop${index}.example`, 1_000);
    }
    expect(limiter.trackedEntries).toBe(3 * 10_001);
    clock.now += RATE_LIMITED_PACE_MS;
    await limiter.acquire('https://fresh.example');
    expect(limiter.trackedEntries).toBe(1);
  });
});
