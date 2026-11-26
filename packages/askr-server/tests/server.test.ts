import {
  LIMITS,
  buildCatalogItemEvent,
  buildPolicyEvent,
  buildTicket,
  wrapChatMessage,
} from '@elisym/askr';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { describe, expect, it } from 'vitest';
import { createGateway } from '../src/gateway/gateway';
import { WindowLimiter, ipKey, personKey } from '../src/gateway/limits';
import { widgetBundle } from '../src/gateway/widget';
import { Backoff } from '../src/relay/backoff';
import { passesWrapPreCheck } from '../src/relay/pool';
import type { LeasedStore } from '../src/state/types';
import { buildStoreCatalog, listedAddress } from '../src/worker/catalog';
import { intakeWrap } from '../src/worker/intake';
import {
  HOLDER,
  NOW,
  ORIGIN,
  TIER,
  askWrap,
  leaseEpoch,
  scriptedProvider,
  stateWith,
  storeRecord,
  syntheticStore,
} from './fixtures';

const ASK_ID = 'a'.repeat(32);
const VISITOR = 'b'.repeat(64);

describe('wrap pre-check (2.4)', () => {
  const assistant = 'f'.repeat(64);
  const leased = (pubkey: string) => pubkey === assistant;
  const wrap = (overrides: { tags?: string[][]; content?: string; created_at?: number } = {}) => ({
    kind: 1059,
    content: overrides.content ?? 'x',
    created_at: overrides.created_at ?? NOW - 60,
    tags: overrides.tags ?? [
      ['p', assistant],
      ['expiration', String(NOW + 3_600)],
    ],
  });

  it('passes a well-formed wrap to a leased assistant', () => {
    expect(passesWrapPreCheck(wrap(), leased, NOW)).toBe(true);
  });

  it.each([
    ['no expiration', { tags: [['p', assistant]] }],
    [
      'expired',
      {
        tags: [
          ['p', assistant],
          ['expiration', String(NOW - 1)],
        ],
      },
    ],
    [
      'too far ahead',
      {
        tags: [
          ['p', assistant],
          ['expiration', String(NOW + 25 * 3_600)],
        ],
      },
    ],
    [
      'two expirations',
      {
        tags: [
          ['p', assistant],
          ['expiration', String(NOW + 10)],
          ['expiration', String(NOW + 20)],
        ],
      },
    ],
    ['created too far ahead', { created_at: NOW + 3 * 60 }],
    ['oversized content', { content: 'x'.repeat(76_549) }],
    [
      'two recipients',
      {
        tags: [
          ['p', assistant],
          ['p', assistant],
          ['expiration', String(NOW + 60)],
        ],
      },
    ],
    [
      'an assistant not leased',
      {
        tags: [
          ['p', 'e'.repeat(64)],
          ['expiration', String(NOW + 60)],
        ],
      },
    ],
  ])('drops a wrap with %s', (_label, overrides) => {
    expect(passesWrapPreCheck(wrap(overrides), leased, NOW)).toBe(false);
  });

  it('leaves other kinds to the normal verification', () => {
    expect(
      passesWrapPreCheck({ kind: 30402, content: '', created_at: NOW, tags: [] }, leased, NOW),
    ).toBe(true);
  });
});

describe('limits', () => {
  it('keys IPv4 by address and IPv6 by its /64', () => {
    expect(ipKey('203.0.113.7')).toBe('203.0.113.7');
    expect(ipKey('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(ipKey('2001:db8:1:2:3:4:5:6')).toBe(ipKey('2001:db8:1:2:aaaa::1'));
    expect(ipKey('2001:db8:1:2::1')).not.toBe(ipKey('2001:db8:1:3::1'));
  });

  it('keys a person by IPv4 address, and by IPv6 /56: one home connection is one person', () => {
    expect(personKey('203.0.113.7')).toBe('203.0.113.7');
    expect(personKey('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(personKey('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:0::/56');
    // The 256 /64s of one /56 share the key; the next /56 does not.
    expect(personKey('2001:db8:1:ff::1')).toBe(personKey('2001:db8:1:2::1'));
    expect(personKey('2001:db8:1:1ff::1')).not.toBe(personKey('2001:db8:1:ff::1'));
    expect(personKey('2001:db8:1:ab12::1')).toBe('2001:db8:1:ab00::/56');
  });

  it('counts a fixed window', () => {
    const limiter = new WindowLimiter(2, 60_000);
    expect(limiter.hit('k', 0)).toBe(true);
    expect(limiter.hit('k', 1)).toBe(true);
    expect(limiter.hit('k', 2)).toBe(false);
    expect(limiter.hit('k', 60_000)).toBe(true);
  });

  it('backs off from 1 s doubling to 60 s with jitter', () => {
    const backoff = new Backoff(() => 1);
    expect([backoff.next(), backoff.next(), backoff.next()]).toEqual([1_000, 2_000, 4_000]);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      backoff.next();
    }
    expect(backoff.next()).toBe(60_000);
    backoff.reset();
    expect(backoff.next()).toBe(1_000);
    expect(new Backoff(() => 0).next()).toBe(500);
  });
});

describe('catalog build (5.1)', () => {
  it('reads listings and policies of the authorized key', () => {
    const store = syntheticStore();
    const catalog = buildStoreCatalog(store.events, store.owner, store.assistantSecret, NOW);
    expect(catalog?.items.size).toBe(2);
    expect(catalog?.policies).toHaveLength(1);
  });

  it('uses at most MAX_POLICIES policies, the Shopify-imported slugs first, then by slug', () => {
    const store = syntheticStore();
    const extra = Array.from({ length: LIMITS.MAX_POLICIES }, (_unused, index) =>
      finalizeEvent(
        buildPolicyEvent({
          slug: `p${String(index).padStart(2, '0')}`,
          title: `Policy ${index}`,
          body: 'Text.',
          createdAt: NOW - 50,
        }),
        store.catalogSecret,
      ),
    );
    const catalog = buildStoreCatalog(
      [...store.events, ...extra],
      store.owner,
      store.assistantSecret,
      NOW,
    );
    const slugs = catalog?.policies.map((policy) => policy.slug) ?? [];
    expect(slugs).toHaveLength(LIMITS.MAX_POLICIES);
    // The slugs a Shopify import brings come first, so `returns` stays and `p49` is left out.
    expect(slugs[0]).toBe('returns');
    expect(slugs[1]).toBe('p00');
    expect(slugs).not.toContain('p49');
  });

  it("indexes at most the tier's products, the first by product ID", () => {
    const store = syntheticStore();
    const capped = buildStoreCatalog(store.events, store.owner, store.assistantSecret, NOW, 1);
    expect([...(capped?.items.keys() ?? [])]).toEqual(['jacket-rain']);
    for (const cap of [2, 3, undefined]) {
      expect(
        buildStoreCatalog(store.events, store.owner, store.assistantSecret, NOW, cap)?.items.size,
      ).toBe(2);
    }
  });

  it('counts only products in the store currency against the cap, and keeps the others named', () => {
    const store = syntheticStore();
    const euro = ['a-euro-1', 'a-euro-2'].map((d) =>
      finalizeEvent(
        buildCatalogItemEvent({
          d,
          title: d,
          price: { amount: '5', currency: 'EUR' },
          createdAt: NOW - 50,
        }),
        store.catalogSecret,
      ),
    );
    const catalog = buildStoreCatalog(
      [...store.events, ...euro],
      store.owner,
      store.assistantSecret,
      NOW,
      2,
    );
    expect([...(catalog?.items.keys() ?? [])].sort()).toEqual(['jacket-rain', 'jacket-wool']);
    expect([...(catalog?.otherCurrency ?? [])].sort()).toEqual(['a-euro-1', 'a-euro-2']);
    // Over the cap, the other-currency listings are still named.
    const capped = buildStoreCatalog(
      [...store.events, ...euro],
      store.owner,
      store.assistantSecret,
      NOW,
      1,
    );
    expect([...(capped?.items.keys() ?? [])]).toEqual(['jacket-rain']);
    expect([...(capped?.otherCurrency ?? [])].sort()).toEqual(['a-euro-1', 'a-euro-2']);
  });

  it('refuses a config naming another assistant', () => {
    const store = syntheticStore();
    expect(buildStoreCatalog(store.events, store.owner, generateSecretKey(), NOW)).toBeUndefined();
  });

  it('ignores listings of a key the owner never authorized', () => {
    const store = syntheticStore();
    const withoutAuth = store.events.filter((event) => event.kind !== 30497);
    expect(
      buildStoreCatalog(withoutAuth, store.owner, store.assistantSecret, NOW)?.items.size,
    ).toBe(0);
  });

  it('drops a listing with a newer deletion', () => {
    const store = syntheticStore();
    const deletion = finalizeEvent(
      {
        kind: 5,
        created_at: NOW,
        tags: [['a', `30402:${store.catalogKey}:jacket-wool`]],
        content: '',
      },
      store.catalogSecret,
    );
    const catalog = buildStoreCatalog(
      [...store.events, deletion],
      store.owner,
      store.assistantSecret,
      NOW,
    );
    expect([...(catalog?.items.keys() ?? [])]).toEqual(['jacket-rain']);
  });
});

describe('deletions dated ahead (one rule for the server, the admin and the widget)', () => {
  const SKEW = 15 * 60;

  function deletionOf(address: string, secret: Uint8Array, createdAt: number) {
    return finalizeEvent(
      { kind: 5, created_at: createdAt, tags: [['a', address]], content: '' },
      secret,
    );
  }

  it('a listing deletion by its own writer counts however far ahead it is dated (owner catalog)', () => {
    const store = syntheticStore();
    const address = `30402:${store.catalogKey}:jacket-wool`;
    const ids = (createdAt: number) =>
      [
        ...(buildStoreCatalog(
          [...store.events, deletionOf(address, store.catalogSecret, createdAt)],
          store.owner,
          store.assistantSecret,
          NOW,
        )?.items.keys() ?? []),
      ].sort();
    expect(ids(NOW + SKEW - 60)).toEqual(['jacket-rain']);
    expect(ids(NOW + SKEW + 60)).toEqual(['jacket-rain']);
  });

  it('a config deletion within the clock skew counts; one further ahead is ignored', () => {
    const store = syntheticStore();
    const address = `30496:${store.owner}:askr`;
    const servable = (createdAt: number) =>
      buildStoreCatalog(
        [...store.events, deletionOf(address, store.ownerSecret, createdAt)],
        store.owner,
        store.assistantSecret,
        NOW,
      ) !== undefined;
    expect(servable(NOW + SKEW - 60)).toBe(false);
    expect(servable(NOW + SKEW + 60)).toBe(true);
  });

  it('a far-ahead deletion does not mask one within the skew', () => {
    const store = syntheticStore();
    const address = `30496:${store.owner}:askr`;
    const catalog = buildStoreCatalog(
      [
        ...store.events,
        deletionOf(address, store.ownerSecret, NOW),
        deletionOf(address, store.ownerSecret, NOW + 86_400),
      ],
      store.owner,
      store.assistantSecret,
      NOW,
    );
    expect(catalog).toBeUndefined();
  });

  it('a policy deletion within the clock skew counts; one further ahead is ignored', () => {
    const store = syntheticStore();
    const address = `30495:${store.catalogKey}:returns`;
    const policies = (createdAt: number) =>
      buildStoreCatalog(
        [...store.events, deletionOf(address, store.catalogSecret, createdAt)],
        store.owner,
        store.assistantSecret,
        NOW,
      )?.policies.length;
    expect(policies(NOW + SKEW - 60)).toBe(0);
    expect(policies(NOW + SKEW + 60)).toBe(1);
  });
});

describe('gateway (3)', () => {
  async function setup(status: 'active' | 'suspended' = 'active') {
    const store = syntheticStore();
    const { state } = await stateWith([storeRecord(store, status)]);
    const gatewaySecret = generateSecretKey();
    const catalog = buildStoreCatalog(store.events, store.owner, store.assistantSecret, NOW);
    const handler = createGateway({
      state,
      gatewaySecretKey: gatewaySecret,
      configFor: (owner) => (owner === store.owner ? catalog?.config : undefined),
      listedAddress: (owner, address) =>
        owner === store.owner ? listedAddress(catalog, address) : undefined,
      isUnservable: () => false,
      now: () => NOW,
    });
    const post = (path: string, body: unknown, origin = ORIGIN, address = '203.0.113.7') =>
      handler({
        request: new Request(`http://localhost${path}`, {
          method: 'POST',
          headers: { origin, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
        clientAddress: address,
      });
    return { store, state, gatewaySecret, post };
  }

  it('issues a ticket signed by G for the visitor, with the assistant key', async () => {
    const { store, gatewaySecret, post } = await setup();
    const visitor = getPublicKey(generateSecretKey());
    const response = await post('/v1/session', { store: store.owner, visitor });
    expect(response.status).toBe(200);
    expect(response.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    const body = (await response.json()) as {
      ticket: { pubkey: string; tags: string[][] };
      assistant: string;
      branding: boolean;
    };
    expect(body.assistant).toBe(store.assistant);
    expect(body.branding).toBe(true);
    expect(body.ticket.pubkey).toBe(getPublicKey(gatewaySecret));
    expect(body.ticket.tags).toContainEqual(['p', visitor]);
    expect(body.ticket.tags).toContainEqual(['store', store.owner]);
  });

  it('serves the widget script when configured, and nothing otherwise', async () => {
    const store = syntheticStore();
    const { state } = await stateWith([storeRecord(store)]);
    const deps = {
      state,
      gatewaySecretKey: generateSecretKey(),
      configFor: () => undefined,
      listedAddress: () => undefined,
      isUnservable: () => false,
    };
    const get = () => ({
      request: new Request('http://localhost/widget.js'),
      clientAddress: '203.0.113.7',
    });
    const widget = {
      current: widgetBundle('/* widget */'),
      earlier: async () => ({ state: 'missing' as const }),
    };
    const served = await createGateway({ ...deps, widget })(get());
    expect(served.status).toBe(200);
    expect(served.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(await served.text()).toBe('/* widget */');
    expect((await createGateway(deps)(get())).status).toBe(404);
  });

  it('refuses an origin the config does not list', async () => {
    const { store, post } = await setup();
    const response = await post(
      '/v1/session',
      { store: store.owner, visitor: 'a'.repeat(64) },
      'https://evil.example',
    );
    expect(response.status).toBe(403);
  });

  it('refuses a store that is not active', async () => {
    const { store, post } = await setup('suspended');
    const response = await post('/v1/session', { store: store.owner, visitor: 'a'.repeat(64) });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ unavailable: true, reason: 'inactive', contact: null });
  });

  it('limits tickets per IP, sharing an IPv6 /64', async () => {
    const { store, post } = await setup();
    const statuses: number[] = [];
    for (let index = 0; index < 21; index += 1) {
      const response = await post(
        '/v1/session',
        { store: store.owner, visitor: 'a'.repeat(64) },
        ORIGIN,
        `2001:db8::${index + 1}`,
      );
      statuses.push(response.status);
    }
    expect(statuses.slice(0, 20).every((status) => status === 200)).toBe(true);
    expect(statuses[20]).toBe(429);
  });

  it('counts a click under a valid ticket only', async () => {
    const { store, state, post } = await setup();
    const visitor = getPublicKey(generateSecretKey());
    const session = (await (await post('/v1/session', { store: store.owner, visitor })).json()) as {
      ticket: unknown;
    };
    const address = `30402:${store.catalogKey}:jacket-wool`;
    expect((await post('/v1/click', { ticket: session.ticket, address })).status).toBe(204);
    expect(await state.clicksFor(store.owner, address)).toBe(1);
    const forged = finalizeEvent(
      {
        kind: 27495,
        created_at: NOW,
        content: '',
        tags: [
          ['p', visitor],
          ['store', store.owner],
          ['expiration', String(NOW + 60)],
        ],
      },
      generateSecretKey(),
    );
    expect((await post('/v1/click', { ticket: forged, address })).status).toBe(403);
  });

  it('never counts a click under a key that writes nothing for the store', async () => {
    const { store, state, post } = await setup();
    const visitor = getPublicKey(generateSecretKey());
    const session = (await (await post('/v1/session', { store: store.owner, visitor })).json()) as {
      ticket: unknown;
    };
    const stranger = getPublicKey(generateSecretKey());
    const made = `30402:${stranger}:jacket-wool`;
    expect((await post('/v1/click', { ticket: session.ticket, address: made })).status).toBe(204);
    expect(await state.clicksFor(store.owner, made)).toBe(0);
    expect(await state.clicksFor(store.owner, `30402:${store.catalogKey}:jacket-wool`)).toBe(0);
  });

  it('counts an add to cart press apart from a link open, and a click with no kind as a link', async () => {
    const { store, state, post } = await setup();
    const visitor = getPublicKey(generateSecretKey());
    const session = (await (await post('/v1/session', { store: store.owner, visitor })).json()) as {
      ticket: unknown;
    };
    const address = `30402:${store.catalogKey}:jacket-wool`;
    const click = (kind?: unknown) =>
      post('/v1/click', {
        ticket: session.ticket,
        address,
        ...(kind === undefined ? {} : { kind }),
      });
    expect((await click('cart')).status).toBe(204);
    expect(await state.clicksFor(store.owner, address, 'cart')).toBe(1);
    expect(await state.clicksFor(store.owner, address, 'link')).toBe(0);
    expect((await click()).status).toBe(204);
    expect((await click('link')).status).toBe(204);
    expect((await click('cart')).status).toBe(204);
    expect(await state.clicksFor(store.owner, address, 'link')).toBe(2);
    expect(await state.clicksFor(store.owner, address, 'cart')).toBe(2);
    expect((await click('buy')).status).toBe(204);
    expect((await click('paid')).status).toBe(204);
    expect(await state.clicksFor(store.owner, address, 'buy')).toBe(1);
    expect(await state.clicksFor(store.owner, address, 'paid')).toBe(1);
    for (const kind of ['purchase', 'BUY', '', 7, null]) {
      expect((await click(kind)).status).toBe(400);
    }
    expect(await state.clicksFor(store.owner, address, 'cart')).toBe(2);
    expect(await state.clicksFor(store.owner, address, 'buy')).toBe(1);
  });
});

describe('intake drop order (5.8)', () => {
  async function setup() {
    const store = syntheticStore();
    const { state } = await stateWith([storeRecord(store)]);
    const leases = new Map<string, LeasedStore>(
      (await state.acquireLeases(HOLDER, NOW, 60)).map((lease) => [lease.store.assistant, lease]),
    );
    const leaseOf = (assistant: string) => leases.get(assistant);
    const gatewaySecret = generateSecretKey();
    return { store, state, leaseOf, gatewaySecret, gatewayKeys: [getPublicKey(gatewaySecret)] };
  }

  it('admits a fresh ask with a valid ticket', async () => {
    const { store, state, leaseOf, gatewaySecret, gatewayKeys } = await setup();
    const wrap = askWrap({
      store,
      visitorSecret: generateSecretKey(),
      gatewaySecret,
      askId: ASK_ID,
      text: 'hi',
    });
    expect((await intakeWrap(wrap, leaseOf, state, gatewayKeys, NOW)).action).toBe('ask');
  });

  it('drops a replayed rumor, a stale rumor and an unknown gateway silently', async () => {
    const { store, state, leaseOf, gatewaySecret, gatewayKeys } = await setup();
    const visitorSecret = generateSecretKey();
    const wrap = askWrap({ store, visitorSecret, gatewaySecret, askId: ASK_ID, text: 'hi' });
    expect((await intakeWrap(wrap, leaseOf, state, gatewayKeys, NOW)).action).toBe('ask');
    expect((await intakeWrap(wrap, leaseOf, state, gatewayKeys, NOW)).action).toBe('drop');
    const stale = askWrap({
      store,
      visitorSecret,
      gatewaySecret,
      askId: ASK_ID,
      text: 'old',
      now: NOW - 6 * 60,
    });
    expect((await intakeWrap(stale, leaseOf, state, gatewayKeys, NOW)).action).toBe('drop');
    const foreign = askWrap({
      store,
      visitorSecret,
      gatewaySecret: generateSecretKey(),
      askId: ASK_ID,
      text: 'x',
    });
    expect((await intakeWrap(foreign, leaseOf, state, gatewayKeys, NOW)).action).toBe('drop');
  });

  it('answers an expired but otherwise valid ticket with unavailable: expired', async () => {
    const { store, state, leaseOf, gatewaySecret, gatewayKeys } = await setup();
    const wrap = askWrap({
      store,
      visitorSecret: generateSecretKey(),
      gatewaySecret,
      askId: ASK_ID,
      text: 'hi',
      ticketNow: NOW - 31 * 60,
    });
    expect((await intakeWrap(wrap, leaseOf, state, gatewayKeys, NOW)).action).toBe('unavailable');
  });

  it('drops a ticket issued to someone else', async () => {
    const { store, state, leaseOf, gatewaySecret, gatewayKeys } = await setup();
    const victim = getPublicKey(generateSecretKey());
    const ticket = finalizeEvent(
      buildTicket({ visitor: victim, store: store.owner, now: NOW }),
      gatewaySecret,
    );
    const { wrap } = wrapChatMessage({
      message: { type: 'ask', ask_id: ASK_ID, text: 'hi', ticket },
      senderSecretKey: generateSecretKey(),
      recipientPubkey: store.assistant,
      expiresAt: NOW + 3_600,
      now: NOW,
    });
    expect((await intakeWrap(wrap, leaseOf, state, gatewayKeys, NOW)).action).toBe('drop');
  });
});

describe('ask records and budget (5.8)', () => {
  it('admits, answers once and refuses past the quota', async () => {
    const store = syntheticStore();
    const { state } = await stateWith([
      { ...storeRecord(store), tier: { ...TIER, messagesPerSessionPerDay: 1 } },
    ]);
    const epoch = await leaseEpoch(state, store.assistant);
    const session = await state.session(store.owner, store.assistant, VISITOR, NOW);
    const first = await state.admitAsk(session, ASK_ID, '0.05', epoch, NOW);
    expect(first.admitted).toBe(true);
    expect(await state.admitAsk(session, 'c'.repeat(32), '0.05', epoch, NOW)).toEqual({
      admitted: false,
      reason: 'quota',
    });
  });

  it('reserves, clips to what is left, settles to actual spend and refuses past the budget', async () => {
    const store = syntheticStore();
    const { state } = await stateWith([
      { ...storeRecord(store), tier: { ...TIER, monthlyBudgetUsd: '0.1' } },
    ]);
    const epoch = await leaseEpoch(state, store.assistant);
    const session = await state.session(store.owner, store.assistant, VISITOR, NOW);
    const admitted = await state.admitAsk(session, ASK_ID, '0.06', epoch, NOW);
    if (!admitted.admitted) {
      throw new Error('not admitted');
    }
    expect(await state.dayTotals(store.owner, NOW)).toEqual({ spent: '0', reserved: '0.06' });
    const clipped = await state.admitAsk(session, 'c'.repeat(32), '0.06', epoch, NOW);
    expect(clipped.admitted && clipped.reservedUsd).toBe('0.04');
    expect(await state.admitAsk(session, 'd'.repeat(32), '0.06', epoch, NOW)).toEqual({
      admitted: false,
      reason: 'budget',
    });
    const { attemptId } = admitted.record;
    expect(await state.startAsk(session, ASK_ID, attemptId, epoch, NOW * 1000 + 60_000)).toBe(true);
    const wrap = {
      id: '0',
      pubkey: '0',
      created_at: NOW,
      kind: 1059,
      tags: [],
      content: '',
      sig: '0',
    };
    expect(await state.answerAsk(session, ASK_ID, attemptId, epoch, wrap, '0.01', NOW)).toBe(true);
    expect(await state.dayTotals(store.owner, NOW)).toEqual({ spent: '0.01', reserved: '0.04' });
    // A superseded attempt cannot answer twice.
    expect(await state.answerAsk(session, ASK_ID, attemptId, epoch, wrap, '0.01', NOW)).toBe(false);
  });

  it('a retry charges a running attempt in full and releases a queued one', async () => {
    const store = syntheticStore();
    const { state } = await stateWith([storeRecord(store)]);
    const epoch = await leaseEpoch(state, store.assistant);
    const session = await state.session(store.owner, store.assistant, VISITOR, NOW);
    const first = await state.admitAsk(session, ASK_ID, '0.05', epoch, NOW);
    if (!first.admitted) {
      throw new Error('not admitted');
    }
    await state.startAsk(session, ASK_ID, first.record.attemptId, epoch, NOW * 1000 - 1);
    const retry = await state.retryAsk(session, ASK_ID, first.record.attemptId, '0.05', epoch, NOW);
    expect(retry.admitted).toBe(true);
    expect(await state.dayTotals(store.owner, NOW)).toEqual({ spent: '0.05', reserved: '0.05' });
  });

  it('starts a new session within the end margin', async () => {
    const store = syntheticStore();
    const { state } = await stateWith([storeRecord(store)]);
    const first = await state.session(store.owner, store.assistant, VISITOR, NOW);
    expect((await state.session(store.owner, store.assistant, VISITOR, NOW + 60)).id).toBe(
      first.id,
    );
    const later = await state.session(
      store.owner,
      store.assistant,
      VISITOR,
      first.sessionEnd - 4 * 60,
    );
    expect(later.id).not.toBe(first.id);
  });
});

describe('security review fixes', () => {
  it('reads the last forwarded hop behind the proxy, never a spoofed first one', async () => {
    const { clientAddressOf } = await import('../src/gateway/http');
    const request = {
      headers: { 'x-forwarded-for': '198.51.100.9, 203.0.113.7' },
      socket: { remoteAddress: '10.0.0.2' },
    };
    expect(clientAddressOf(request, true)).toBe('203.0.113.7');
    expect(clientAddressOf(request, false)).toBe('10.0.0.2');
  });

  it('a retry counts against the session quota', async () => {
    const store = syntheticStore();
    const { state } = await stateWith([
      { ...storeRecord(store), tier: { ...TIER, messagesPerSessionPerDay: 1 } },
    ]);
    const epoch = await leaseEpoch(state, store.assistant);
    const session = await state.session(store.owner, store.assistant, VISITOR, NOW);
    const first = await state.admitAsk(session, ASK_ID, '0.01', epoch, NOW);
    if (!first.admitted) {
      throw new Error('not admitted');
    }
    await state.startAsk(session, ASK_ID, first.record.attemptId, epoch, NOW * 1000 + 60_000);
    await state.failAsk(session, ASK_ID, first.record.attemptId, epoch, '0');
    expect(
      await state.retryAsk(session, ASK_ID, first.record.attemptId, '0.01', epoch, NOW),
    ).toEqual({
      admitted: false,
      reason: 'quota',
    });
  });
  it('a turn stops calling the model once its spend passes the ceiling', async () => {
    const { cappedProvider } = await import('../src/worker/worker');
    const provider = cappedProvider(
      scriptedProvider(['x']),
      () => ({ input: '1', cachedInput: '0', cacheWrite: '0', output: '0' }),
      '0.0001',
    );
    const request = { system: [], messages: [], tools: [], maxTokens: 10 };
    await provider.turn(request);
    await expect(provider.turn(request)).rejects.toThrow('spend ceiling');
  });
});
