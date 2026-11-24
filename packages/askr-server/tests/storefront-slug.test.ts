import { nip19 } from 'nostr-tools';
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure';
import { describe, expect, it } from 'vitest';
import { createAdminApi } from '../src/admin/api';
import { KIND_HTTP_AUTH, sha256Hex } from '../src/admin/nip98';
import { runCli } from '../src/cli';
import { ShopRateLimiter } from '../src/connectors/http';
import { ConnectorService } from '../src/connectors/service';
import {
  SLUG_HOLD_SECS,
  SLUG_IDLE_SECS,
  SLUG_MIN_LIVE_SECS,
  StorefrontDirectory,
  slugFormRefusal,
} from '../src/state/storefront';
import { HOLDER, NOW, stateWith, storeRecord, syntheticStore } from './fixtures';

const DAY = 24 * 60 * 60;
const BASE = 'https://api.askr.test';

async function stores(count: number, status: 'active' | 'pending' = 'active') {
  const synthetic = Array.from({ length: count }, () => syntheticStore());
  const seeded = await stateWith(synthetic.map((store) => storeRecord(store, status)));
  return { ...seeded, synthetic, storefront: new StorefrontDirectory(seeded.db) };
}

const owner = (setup: Awaited<ReturnType<typeof stores>>, index: number) =>
  setup.synthetic[index]?.owner ?? '';

describe('slug form (2.4)', () => {
  it('refuses bad forms, reserved words (hyphens ignored) and denied patterns', () => {
    expect(slugFormRefusal('ab', [])).toBe('invalid');
    expect(slugFormRefusal('-cafe', [])).toBe('invalid');
    expect(slugFormRefusal('cafe-', [])).toBe('invalid');
    expect(slugFormRefusal('Cafe', [])).toBe('invalid');
    expect(slugFormRefusal('a'.repeat(41), [])).toBe('invalid');
    expect(slugFormRefusal('a'.repeat(40), [])).toBeUndefined();
    expect(slugFormRefusal('pay', [])).toBe('reserved');
    expect(slugFormRefusal('pa-y', [])).toBe('reserved');
    expect(slugFormRefusal('best-bank-ever', ['bank'])).toBe('reserved');
    expect(slugFormRefusal('cafe-roma', ['bank'])).toBeUndefined();
  });
});

describe('slug lifecycle (2.4, N6, N14, R3, S3)', () => {
  it('claims a free slug; another store cannot take it or a lookalike of it', async () => {
    const setup = await stores(2);
    const { storefront } = setup;
    expect(await storefront.setSlug(owner(setup, 0), 'cafe-roma', NOW, { limited: true })).toEqual({
      ok: true,
      previous: null,
    });
    expect(await storefront.setSlug(owner(setup, 0), 'cafe-roma', NOW, { limited: true })).toEqual({
      ok: true,
      previous: 'cafe-roma',
    });
    expect(await storefront.setSlug(owner(setup, 1), 'cafe-roma', NOW, { limited: true })).toEqual({
      ok: false,
      reason: 'taken',
    });
    expect(await storefront.setSlug(owner(setup, 1), 'caferoma', NOW, { limited: true })).toEqual({
      ok: false,
      reason: 'confusable',
    });
    expect(await storefront.lookupSlug('cafe-roma', NOW)).toEqual({
      state: 'live',
      owner: owner(setup, 0),
      takenDown: false,
    });
    expect(await storefront.lookupSlug('nothing-here', NOW)).toBeUndefined();
  });

  it('a slug renamed away before 30 days is freed at once, with no moved answer', async () => {
    const setup = await stores(2);
    const { storefront } = setup;
    await storefront.setSlug(owner(setup, 0), 'first', NOW, { limited: true });
    await storefront.setSlug(owner(setup, 0), 'second', NOW + DAY, { limited: true });
    expect(await storefront.lookupSlug('first', NOW + DAY)).toBeUndefined();
    expect(
      await storefront.setSlug(owner(setup, 1), 'first', NOW + DAY, { limited: true }),
    ).toEqual({
      ok: true,
      previous: null,
    });
  });

  it('a slug live 30 days is held for a year: moved for its links, its owner may take it back', async () => {
    const setup = await stores(2);
    const { storefront } = setup;
    const later = NOW + SLUG_MIN_LIVE_SECS;
    await storefront.setSlug(owner(setup, 0), 'old-name', NOW, { limited: true });
    await storefront.setSlug(owner(setup, 0), 'new-name', later, { limited: true });
    expect(await storefront.lookupSlug('old-name', later)).toEqual({
      state: 'moved',
      owner: owner(setup, 0),
      to: 'new-name',
    });
    expect(await storefront.setSlug(owner(setup, 1), 'old-name', later, { limited: true })).toEqual(
      {
        ok: false,
        reason: 'held',
      },
    );
    expect(await storefront.setSlug(owner(setup, 1), 'oldname', later, { limited: true })).toEqual({
      ok: false,
      reason: 'confusable',
    });
    expect(
      await storefront.setSlug(owner(setup, 0), 'old-name', later + DAY, { limited: true }),
    ).toEqual({ ok: true, previous: 'new-name' });
    // A year after release the hold ends: the sweep frees it.
    const state = await storefront.slugState(owner(setup, 0), later + DAY);
    expect(state.slug).toBe('old-name');
    expect(state.held.map((entry) => entry.slug)).toEqual([]);
  });

  it('the hold ends after a year and the slug is free for anyone', async () => {
    const setup = await stores(2);
    const { storefront } = setup;
    await storefront.setSlug(owner(setup, 0), 'roma', NOW, { limited: true });
    await storefront.setSlug(owner(setup, 0), 'roma-two', NOW + SLUG_MIN_LIVE_SECS, {
      limited: true,
    });
    const yearOn = NOW + SLUG_MIN_LIVE_SECS + SLUG_HOLD_SECS + 1;
    await storefront.touchStorefront(owner(setup, 0), yearOn - DAY);
    await storefront.sweep(yearOn);
    expect(await storefront.lookupSlug('roma', yearOn)).toBeUndefined();
    expect(await storefront.setSlug(owner(setup, 1), 'roma', yearOn, { limited: true })).toEqual({
      ok: true,
      previous: null,
    });
  });

  it('a fourth held slug sends the oldest into quarantine, closed to its owner too (N14)', async () => {
    const setup = await stores(2);
    const { storefront } = setup;
    const names = ['one', 'two', 'three', 'four', 'five'];
    for (const [index, name] of names.entries()) {
      await storefront.setSlug(owner(setup, 0), name, NOW + index * SLUG_MIN_LIVE_SECS, {
        limited: false,
      });
    }
    const at = NOW + names.length * SLUG_MIN_LIVE_SECS;
    const state = await storefront.slugState(owner(setup, 0), at);
    expect(state.slug).toBe('five');
    expect(state.held.map((entry) => [entry.slug, entry.quarantinedUntil !== null])).toEqual([
      ['one', true],
      ['two', false],
      ['three', false],
      ['four', false],
    ]);
    expect(await storefront.lookupSlug('one', at)).toBeUndefined();
    expect(await storefront.setSlug(owner(setup, 0), 'one', at, { limited: false })).toEqual({
      ok: false,
      reason: 'held',
    });
    expect(await storefront.setSlug(owner(setup, 1), 'one', at, { limited: false })).toEqual({
      ok: false,
      reason: 'held',
    });
  });

  it('caps changes at 3 a day and renames at 3 a calendar month (R3)', async () => {
    const setup = await stores(1);
    const { storefront } = setup;
    // 2 January: the next day is in the same calendar month.
    const start = Date.UTC(2030, 0, 2) / 1000;
    const store = owner(setup, 0);
    await storefront.setSlug(store, 'a-1', start, { limited: true });
    await storefront.setSlug(store, 'a-2', start + 1, { limited: true });
    await storefront.setSlug(store, 'a-3', start + 2, { limited: true });
    expect(await storefront.setSlug(store, 'a-4', start + 3, { limited: true })).toEqual({
      ok: false,
      reason: 'daily_limit',
    });
    // Next day: one more rename makes three this month; a fourth is refused.
    const nextDay = Math.floor(start / DAY) * DAY + DAY;
    const third = await storefront.setSlug(store, 'a-4', nextDay, { limited: true });
    const fourth = await storefront.setSlug(store, 'a-5', nextDay + 1, { limited: true });
    expect(third).toEqual({ ok: true, previous: 'a-3' });
    expect(fourth).toEqual({ ok: false, reason: 'monthly_limit' });
    // A new month starts a new count.
    expect(
      await storefront.setSlug(store, 'a-5', Date.UTC(2030, 1, 1) / 1000, { limited: true }),
    ).toEqual({ ok: true, previous: 'a-4' });
    // Letting go and claiming again counts like a rename: no way around the month's cap.
    const cycle = await stores(1);
    const cycled = owner(cycle, 0);
    const day1 = Date.UTC(2030, 2, 1) / 1000;
    await cycle.storefront.setSlug(cycled, 'c-0', day1, { limited: true });
    for (let index = 1; index <= 3; index += 1) {
      const at = day1 + index * DAY;
      expect(await cycle.storefront.releaseSlug(cycled, at, { limited: true })).toEqual({
        released: true,
      });
      await cycle.storefront.setSlug(cycled, `c-${index}`, at + 1, { limited: true });
    }
    expect(await cycle.storefront.releaseSlug(cycled, day1 + 5 * DAY, { limited: true })).toEqual({
      released: false,
      refusal: 'monthly_limit',
    });
    // The operator is not limited.
    expect(await storefront.setSlug(store, 'a-9', nextDay + 2, { limited: false })).toMatchObject({
      ok: true,
    });
  });

  it('an idle store loses its slug, held for it; a touch keeps it (S3)', async () => {
    const setup = await stores(2);
    const { storefront } = setup;
    await storefront.setSlug(owner(setup, 0), 'quiet', NOW, { limited: true });
    await storefront.setSlug(owner(setup, 1), 'busy', NOW, { limited: true });
    await storefront.touchStorefront(owner(setup, 1), NOW + SLUG_IDLE_SECS - DAY);
    const released = await storefront.sweep(NOW + SLUG_IDLE_SECS + 1);
    expect(released).toEqual([owner(setup, 0)]);
    expect((await storefront.slugState(owner(setup, 0), NOW + SLUG_IDLE_SECS + 1)).held).toEqual([
      { slug: 'quiet', releasedAt: NOW + SLUG_IDLE_SECS + 1, quarantinedUntil: null },
    ]);
    expect((await storefront.slugState(owner(setup, 1), NOW + SLUG_IDLE_SECS + 1)).slug).toBe(
      'busy',
    );
  });

  it('touches are throttled to one an hour', async () => {
    const setup = await stores(1);
    const { storefront, db } = setup;
    await storefront.setSlug(owner(setup, 0), 'tick', NOW, { limited: true });
    await storefront.touchStorefront(owner(setup, 0), NOW + 10);
    const read = async () =>
      (
        await db.query<{ storefront_active_at: number }>(
          'select storefront_active_at from stores where owner = $1',
          [owner(setup, 0)],
        )
      )[0]?.storefront_active_at;
    expect(await read()).toBe(NOW);
    await storefront.touchStorefront(owner(setup, 0), NOW + 3_600);
    expect(await read()).toBe(NOW + 3_600);
  });

  it('a takedown hides the slug from the store record; the operator release frees at once', async () => {
    const setup = await stores(2);
    const { storefront, state } = setup;
    await storefront.setSlug(owner(setup, 0), 'shady', NOW, { limited: true });
    expect((await state.store(owner(setup, 0)))?.storefrontSlug).toBe('shady');
    await storefront.setTakedown(owner(setup, 0), true, NOW);
    expect((await state.store(owner(setup, 0)))?.storefrontSlug).toBeUndefined();
    expect(await storefront.lookupSlug('shady', NOW)).toMatchObject({ takenDown: true });
    expect(await storefront.operatorReleaseSlug('shady')).toEqual({
      freed: true,
      owner: owner(setup, 0),
    });
    expect(await storefront.setSlug(owner(setup, 1), 'shady', NOW, { limited: true })).toEqual({
      ok: true,
      previous: null,
    });
  });
});

function authHeader(secret: Uint8Array, method: string, url: string, body: string): string {
  const event = finalizeEvent(
    {
      kind: KIND_HTTP_AUTH,
      created_at: NOW,
      tags: [
        ['u', url],
        ['method', method],
        ...(body ? [['payload', sha256Hex(body)]] : []),
        ['nonce', Buffer.from(generateSecretKey()).toString('hex')],
      ],
      content: '',
    },
    secret,
  );
  return `Nostr ${Buffer.from(JSON.stringify(event)).toString('base64')}`;
}

async function adminSetup(status: 'active' | 'pending' = 'active') {
  const setup = await stores(1, status);
  const reloads: string[] = [];
  const client = { query: async () => [], publish: async () => undefined };
  const api = createAdminApi({
    directory: setup.directory,
    publicBase: BASE,
    syncClient: client,
    storeEventsChanged: () => undefined,
    connectors: new ConnectorService({
      directory: setup.directory,
      holder: HOLDER,
      client,
      configFor: () => undefined,
      limiter: new ShopRateLimiter(0),
    }),
    storefront: {
      directory: setup.storefront,
      sideFor: () => undefined,
      reloadStore: (store) => reloads.push(store),
    },
    now: () => NOW,
  });
  const secret = setup.synthetic[0]?.ownerSecret ?? generateSecretKey();
  const call = async (method: string, path: string, body?: unknown, ip = '203.0.113.9') => {
    const text = body === undefined ? '' : JSON.stringify(body);
    const response = await api({
      request: new Request(`http://internal${path}`, {
        method,
        headers: { authorization: authHeader(secret, method, `${BASE}${path}`, text) },
        ...(text ? { body: text } : {}),
      }),
      clientAddress: ip,
    });
    if (response === undefined) {
      throw new Error('not an admin path');
    }
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  return { ...setup, call, reloads };
}

describe('slug admin routes (2.4)', () => {
  it('claims, shows and lets go of the slug, reloading the store each time', async () => {
    const { call, reloads, synthetic } = await adminSetup();
    const store = synthetic[0]?.owner;
    expect(await call('PUT', '/v1/admin/storefront/slug', { slug: ' Cafe-Roma ' })).toEqual({
      status: 200,
      body: {
        slug: 'cafe-roma',
        url: 'https://askr.elisym.network/s/cafe-roma',
        takenDown: false,
        held: [],
        verifiedOrigins: [],
      },
    });
    expect((await call('GET', '/v1/admin/storefront')).body.slug).toBe('cafe-roma');
    expect((await call('DELETE', '/v1/admin/storefront/slug')).body.slug).toBeNull();
    expect(reloads).toEqual([store, store]);
  });

  it('answers a refusal with its reason, and limits changes per IP per day', async () => {
    const { call } = await adminSetup();
    expect(await call('PUT', '/v1/admin/storefront/slug', { slug: 'pay' })).toEqual({
      status: 409,
      body: { error: 'slug_refused', reason: 'reserved' },
    });
    for (let index = 1; index < 10; index += 1) {
      await call('PUT', '/v1/admin/storefront/slug', { slug: 'pay' });
    }
    expect((await call('PUT', '/v1/admin/storefront/slug', { slug: 'roma' })).status).toBe(429);
    expect(
      (await call('PUT', '/v1/admin/storefront/slug', { slug: 'roma' }, '198.51.100.7')).status,
    ).toBe(200);
  });

  it('a pending store may not claim a slug', async () => {
    const { call } = await adminSetup('pending');
    expect((await call('PUT', '/v1/admin/storefront/slug', { slug: 'roma' })).body).toEqual({
      error: 'inactive',
    });
  });
});

describe('operator storefront commands', () => {
  it('rename, show, takedown, restore, release, deny and allow', async () => {
    const setup = await stores(1);
    const deps = { directory: setup.directory, storefront: setup.storefront, now: () => NOW };
    const npub = nip19.npubEncode(owner(setup, 0));
    expect(await runCli(['storefront', 'rename', npub, 'Pay'], deps).catch(String)).toContain(
      'refused: reserved',
    );
    expect(await runCli(['storefront', 'rename', npub, 'roma'], deps)).toBe(
      `${npub} is at https://askr.elisym.network/s/roma`,
    );
    expect(await runCli(['storefront', 'takedown', npub], deps)).toContain('taken down');
    expect(await runCli(['storefront', 'show', npub], deps)).toContain('taken down: yes');
    expect(await runCli(['storefront', 'restore', npub], deps)).toContain('restored');
    expect(await runCli(['storefront', 'release', 'roma'], deps)).toBe(
      `slug roma freed (taken from ${npub})`,
    );
    expect(await runCli(['storefront', 'release', 'roma'], deps).catch(String)).toContain(
      'not in use',
    );
    expect(await runCli(['storefront', 'deny', 'casino'], deps)).toContain('casino');
    expect(
      await runCli(['storefront', 'rename', npub, 'big-casino'], deps).catch(String),
    ).toContain('reserved');
    expect(await runCli(['storefront', 'allow', 'casino'], deps)).toBe('casino allowed again');
    expect(await runCli(['storefront', 'allow', 'casino'], deps).catch(String)).toContain(
      'not denied',
    );
  });

  it('tier set takes the storefront numbers, and tier list shows them', async () => {
    const setup = await stores(0);
    const deps = { directory: setup.directory, storefront: setup.storefront };
    const base = [
      '--messages',
      '10',
      '--monthly',
      '5',
      '--tickets',
      '10',
      '--products',
      '100',
      '--sync-minutes',
      '60',
      '--branding',
      'true',
    ];
    await runCli(['tier', 'set', 'custom', ...base], deps);
    expect(await runCli(['tier', 'list'], deps)).toContain(
      '--qr-codes 3 --sf-languages 1 --job-monthly 0.5 --media-mb 50',
    );
    await runCli(
      [
        'tier',
        'set',
        'custom',
        ...base,
        '--qr-codes',
        '40',
        '--job-monthly',
        '2.5',
        '--media-mb',
        '0',
      ],
      deps,
    );
    expect(await runCli(['tier', 'list'], deps)).toContain(
      '--qr-codes 40 --sf-languages 1 --job-monthly 2.5 --media-mb 0',
    );
    expect(
      await runCli(['tier', 'set', 'custom', ...base, '--sf-languages', '9'], deps).catch(String),
    ).toContain('at most 8');
  });
});
