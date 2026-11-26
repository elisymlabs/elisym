import {
  type CatalogItemInput,
  type SyncRelayClient,
  buildCatalogAuth,
  buildCatalogItemEvent,
  buildCatalogRevocation,
  buildConfigEvent,
  readOwnerCatalog,
} from '@elisym/askr';
import { buildStoreAuthEvent, ownerCatalog } from '@elisym/commerce';
import type { Filter, NostrEvent } from 'nostr-tools';
import { matchFilter } from 'nostr-tools/filter';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { describe, expect, it } from 'vitest';
import { createAdminApi } from '../src/admin/api';
import { KIND_HTTP_AUTH, sha256Hex } from '../src/admin/nip98';
import { ShopRateLimiter } from '../src/connectors/http';
import { ConnectorService } from '../src/connectors/service';
import { buildStoreCatalog } from '../src/worker/catalog';
import { HOLDER, NOW, ORIGIN, TIER, stateWith, storeRecord, syntheticStore } from './fixtures';

const BASE = 'https://api.askr.test';
const ROTATE = '/v1/admin/catalog-key/rotate';

/** A relay in memory: addressable events keep the newest per address. */
function memoryRelay(): SyncRelayClient & { events: NostrEvent[] } {
  const events: NostrEvent[] = [];
  const address = (event: NostrEvent) =>
    `${event.kind}:${event.pubkey}:${event.tags.find((tag) => tag[0] === 'd')?.[1] ?? ''}`;
  return {
    events,
    async query(_relays: readonly string[], filter: Filter) {
      return events.filter((event) => matchFilter(filter, event));
    },
    async publish(_relays: readonly string[], event: NostrEvent) {
      if (event.kind >= 30000 && event.kind < 40000) {
        const index = events.findIndex((stored) => address(stored) === address(event));
        if (index >= 0) {
          events.splice(index, 1);
        }
      }
      events.push(event);
    },
  };
}

function authHeader(secret: Uint8Array, method: string, url: string, body: string, at: number) {
  const tags = [
    ['u', url],
    ['method', method],
    ...(body ? [['payload', sha256Hex(body)]] : []),
    ['nonce', Buffer.from(generateSecretKey()).toString('hex')],
  ];
  const event = finalizeEvent({ kind: KIND_HTTP_AUTH, created_at: at, tags, content: '' }, secret);
  return `Nostr ${Buffer.from(JSON.stringify(event)).toString('base64')}`;
}

async function setup(maxProducts = TIER.maxProducts) {
  const store = syntheticStore();
  const seeded = await stateWith([{ ...storeRecord(store), tier: { ...TIER, maxProducts } }]);
  const relay = memoryRelay();
  relay.events.push(...store.events);
  const clock = { now: NOW };
  const connectors = new ConnectorService({
    directory: seeded.directory,
    holder: HOLDER,
    client: relay,
    configFor: () => undefined,
    limiter: new ShopRateLimiter(0),
  });
  /** A server instance: a crash between two steps is a new one taking the next request. */
  const instance = () =>
    createAdminApi({
      directory: seeded.directory,
      publicBase: BASE,
      syncClient: relay,
      storeEventsChanged: () => undefined,
      connectors,
      now: () => clock.now,
      syncPace: 1_000,
    });
  let api = instance();
  const call = async (method: string, path: string, payload?: unknown) => {
    const text = payload === undefined ? '' : JSON.stringify(payload);
    const response = await api({
      request: new Request(`http://internal:8787${path}`, {
        method,
        headers: {
          authorization: authHeader(store.ownerSecret, method, `${BASE}${path}`, text, clock.now),
        },
        ...(text ? { body: text } : {}),
      }),
      clientAddress: '203.0.113.9',
    });
    if (!response) {
      throw new Error('not an admin path');
    }
    return { status: response.status, body: await response.json() };
  };
  const crash = () => {
    api = instance();
  };
  const sign = (template: Parameters<typeof finalizeEvent>[0]) =>
    finalizeEvent(template, store.ownerSecret);
  const configNaming = (catalogKey: string, createdAt: number) =>
    sign(
      buildConfigEvent(
        {
          assistant: store.assistant,
          origins: [ORIGIN],
          name: 'Example Shop',
          language: 'en',
          currency: 'USD',
          source: { kind: 'admin' },
          catalogKey,
          createdAt,
        },
        store.ownerSecret,
      ),
    );
  /** Step 2 runs on after its 202: wait until the step is recorded or the sync failed. */
  const settled = async () => {
    for (let polls = 0; polls < 200; polls += 1) {
      const view = await call('GET', '/v1/admin/store');
      if (view.body.catalogSync?.state !== 'running') {
        return view.body;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('step 2 did not settle');
  };
  const owned = async () => {
    const query = async (filters: Filter[]) =>
      filters.flatMap((filter) => relay.events.filter((event) => matchFilter(filter, event)));
    const read = await readOwnerCatalog(query, store.owner, { now: clock.now + 60 });
    if (!read.ok) {
      throw new Error('too many writers');
    }
    return ownerCatalog(read.events, read.writers.writers, clock.now + 60);
  };
  return { store, relay, clock, call, crash, sign, configNaming, settled, owned, ...seeded };
}

const ITEMS: CatalogItemInput[] = [
  { d: 'jacket-wool', title: 'Wool jacket', price: { amount: '120', currency: 'USD' } },
  { d: 'jacket-rain', title: 'Rain jacket', price: { amount: '79.90', currency: 'USD' } },
];
const POLICIES = [{ slug: 'returns', title: 'Returns', body: 'Returns within 30 days.' }];

describe('server catalog key rotation (owner catalog D5)', () => {
  it('runs the five steps, a crash after each resumed with the same K', async () => {
    const h = await setup();
    const begun = await h.call('POST', ROTATE, { action: 'begin' });
    expect(begun.status).toBe(200);
    const next: string = begun.body.rotation.next;
    expect(next).toMatch(/^[0-9a-f]{64}$/);
    expect(begun.body.rotation).toMatchObject({ from: h.store.catalogKey, step: 0 });
    h.crash();
    // A retry resumes: the same K', never a second authorized key.
    expect((await h.call('POST', ROTATE, { action: 'begin' })).body.rotation.next).toBe(next);
    // Out of order: refused.
    expect((await h.call('POST', ROTATE, { action: 'swap' })).body.error).toBe('wrong_step');
    expect(
      (await h.call('POST', ROTATE, { action: 'migrate', items: ITEMS, policies: [] })).body.error,
    ).toBe('wrong_step');
    // Step 1: only the owner's grant of K' itself.
    const wrong = h.sign(buildCatalogAuth({ key: h.store.catalogKey, mode: 'hosted' }));
    expect((await h.call('POST', ROTATE, { action: 'authorize', event: wrong })).status).toBe(400);
    const grant = h.sign(buildCatalogAuth({ key: next, mode: 'hosted', createdAt: NOW }));
    const authorized = await h.call('POST', ROTATE, { action: 'authorize', event: grant });
    expect(authorized.body.rotation.step).toBe(1);
    expect(h.relay.events.some((event) => event.id === grant.id)).toBe(true);
    h.crash();
    // Step 2: the reviewed products and policies, re-signed as K'.
    const migrated = await h.call('POST', ROTATE, {
      action: 'migrate',
      items: ITEMS,
      policies: POLICIES,
    });
    expect(migrated.status).toBe(202);
    expect((await h.settled()).catalogRotation.step).toBe(2);
    const afterMigrate = await h.owned();
    for (const item of ITEMS) {
      expect(afterMigrate.get(item.d)?.author).toBe(next);
    }
    h.crash();
    // A retry of step 2 republishes nothing (K''s own last versions match).
    expect(
      (await h.call('POST', ROTATE, { action: 'migrate', items: ITEMS, policies: [] })).body.diff
        .unchanged,
    ).toEqual(['jacket-wool', 'jacket-rain']);
    await h.settled();
    // Step 3: a config still naming K is refused.
    const stale = h.configNaming(h.store.catalogKey, NOW);
    expect((await h.call('POST', ROTATE, { action: 'config', event: stale })).body.reason).toBe(
      'config_names_old_key',
    );
    const config = h.configNaming(next, NOW);
    expect(
      (await h.call('POST', ROTATE, { action: 'config', event: config })).body.rotation.step,
    ).toBe(3);
    h.crash();
    // Step 4: the server's K becomes K'.
    expect((await h.call('POST', ROTATE, { action: 'swap' })).body.rotation.step).toBe(4);
    expect((await h.directory.store(h.store.owner))?.catalogKey).toBe(next);
    h.crash();
    expect((await h.call('POST', ROTATE, { action: 'swap' })).status).toBe(200);
    // An abort after the swap would leave the store without its key: refused.
    const lateAbort = h.sign(buildCatalogRevocation(next, NOW + 1));
    expect((await h.call('POST', ROTATE, { action: 'abort', event: lateAbort })).body.error).toBe(
      'wrong_step',
    );
    // Step 5: the old K revoked; the rotation ends.
    const revocation = h.sign(buildCatalogRevocation(h.store.catalogKey, NOW + 1));
    const revoked = await h.call('POST', ROTATE, { action: 'revoke', event: revocation });
    expect(revoked.body.rotation).toEqual({ next: null, from: null, step: 0, compromised: false });
    // The products are K''s, the policies served from K' through the config naming it.
    const done = await h.owned();
    expect(ITEMS.every((item) => done.get(item.d)?.author === next)).toBe(true);
    const catalog = buildStoreCatalog(
      h.relay.events,
      h.store.owner,
      h.store.assistantSecret,
      NOW + 60,
    );
    expect(catalog?.config.catalogKey).toBe(next);
    expect(catalog?.policies.map((policy) => policy.slug)).toEqual(['returns']);
    expect(catalog?.items.size).toBe(2);
    // Admin writes now sign as K'.
    const write = await h.call('POST', '/v1/admin/catalog', {
      mode: 'upsert',
      items: [{ d: 'scarf', title: 'Scarf', price: { amount: '20', currency: 'USD' } }],
    });
    expect(write.status).toBe(202);
    await h.settled();
    expect((await h.owned()).get('scarf')?.author).toBe(next);
  });

  it('an abort before the swap revokes K and keeps K; a new rotation makes another key', async () => {
    const h = await setup();
    const next: string = (await h.call('POST', ROTATE, { action: 'begin' })).body.rotation.next;
    const grant = h.sign(buildCatalogAuth({ key: next, mode: 'hosted', createdAt: NOW }));
    await h.call('POST', ROTATE, { action: 'authorize', event: grant });
    // Only a revocation of K' aborts.
    const notIt = h.sign(buildCatalogRevocation(h.store.catalogKey, NOW + 1));
    expect((await h.call('POST', ROTATE, { action: 'abort', event: notIt })).status).toBe(400);
    const revocation = h.sign(buildCatalogRevocation(next, NOW + 1));
    const aborted = await h.call('POST', ROTATE, { action: 'abort', event: revocation });
    expect(aborted.body.rotation.next).toBeNull();
    expect((await h.directory.store(h.store.owner))?.catalogKey).toBe(h.store.catalogKey);
    // K' is revoked on the relay: never an abandoned authorized key.
    expect(h.relay.events.some((event) => event.id === revocation.id)).toBe(true);
    const again: string = (await h.call('POST', ROTATE, { action: 'begin' })).body.rotation.next;
    expect(again).not.toBe(next);
  });

  it('a compromised K is revoked at once and nothing writes as it until the swap', async () => {
    const h = await setup();
    // Compromised needs the revocation of the current K with it.
    expect((await h.call('POST', ROTATE, { action: 'begin', compromised: true })).body.reason).toBe(
      'not_a_revocation',
    );
    const revocation = h.sign(buildCatalogRevocation(h.store.catalogKey, NOW));
    const begun = await h.call('POST', ROTATE, {
      action: 'begin',
      compromised: true,
      event: revocation,
    });
    expect(begun.body.rotation.compromised).toBe(true);
    expect(h.relay.events.some((event) => event.id === revocation.id)).toBe(true);
    const next: string = begun.body.rotation.next;
    const record = await h.directory.store(h.store.owner);
    expect(record?.catalogKeyCompromised).toBe(true);
    // No Askr writer: admin writes and policies refused, connectors paused.
    expect(
      (await h.call('POST', '/v1/admin/catalog', { mode: 'upsert', items: ITEMS })).body.error,
    ).toBe('catalog_key_compromised');
    expect(
      (await h.call('PUT', '/v1/admin/policies/returns', { title: 'R', body: 'B' })).body.error,
    ).toBe('catalog_key_compromised');
    expect(
      (await h.call('PUT', '/v1/admin/connector', { platform: 'shopify', url: ORIGIN })).status,
    ).toBe(200);
    const preview = await h.call('POST', '/v1/admin/connector/preview');
    expect(preview.body.result).toEqual({
      status: 'error',
      message: 'The catalog key was revoked as compromised: finish the catalog key rotation',
    });
    // K's products left the owner catalog with its revocation.
    expect((await h.owned()).size).toBe(0);
    // An abort keeps the pause: the store still has no Askr writer.
    const grant = h.sign(buildCatalogAuth({ key: next, mode: 'hosted', createdAt: NOW }));
    await h.call('POST', ROTATE, { action: 'authorize', event: grant });
    await h.call('POST', ROTATE, {
      action: 'abort',
      event: h.sign(buildCatalogRevocation(next, NOW + 1)),
    });
    expect((await h.directory.catalogRotation(h.store.owner)).compromised).toBe(true);
    // A new rotation: the owner kept one of K's products (the review), and the swap resumes writes.
    const second: string = (await h.call('POST', ROTATE, { action: 'begin' })).body.rotation.next;
    await h.call('POST', ROTATE, {
      action: 'authorize',
      event: h.sign(buildCatalogAuth({ key: second, mode: 'hosted', createdAt: NOW + 2 })),
    });
    const [kept] = ITEMS;
    await h.call('POST', ROTATE, { action: 'migrate', items: [kept], policies: [] });
    await h.settled();
    await h.call('POST', ROTATE, { action: 'config', event: h.configNaming(second, NOW + 2) });
    expect((await h.call('POST', ROTATE, { action: 'swap' })).body.rotation.compromised).toBe(
      false,
    );
    expect((await h.directory.store(h.store.owner))?.catalogKeyCompromised).toBe(false);
    const done = await h.owned();
    expect([...done.keys()]).toEqual(['jacket-wool']);
    // The old key was revoked first: step 5 signs it again and ends the rotation.
    const ended = await h.call('POST', ROTATE, {
      action: 'revoke',
      event: h.sign(buildCatalogRevocation(h.store.catalogKey, NOW + 3)),
    });
    expect(ended.body.rotation.next).toBeNull();
  });

  it('keeps the pending K sealed across an owner move', async () => {
    const h = await setup();
    const next: string = (await h.call('POST', ROTATE, { action: 'begin' })).body.rotation.next;
    const secretBefore = await h.directory.nextCatalogSecret(h.store.owner, next);
    const newOwner = getPublicKey(generateSecretKey());
    expect((await h.directory.moveStore(h.store.owner, newOwner, NOW, undefined)).ok).toBe(true);
    const secretAfter = await h.directory.nextCatalogSecret(newOwner, next);
    expect(secretAfter).toEqual(secretBefore);
    expect(secretAfter === undefined ? undefined : getPublicKey(secretAfter)).toBe(next);
  });

  it('refuses a pending store', async () => {
    const store = syntheticStore();
    const seeded = await stateWith([{ ...storeRecord(store), status: 'pending' }]);
    const api = createAdminApi({
      directory: seeded.directory,
      publicBase: BASE,
      syncClient: memoryRelay(),
      storeEventsChanged: () => undefined,
      connectors: new ConnectorService({
        directory: seeded.directory,
        holder: HOLDER,
        client: memoryRelay(),
        configFor: () => undefined,
        limiter: new ShopRateLimiter(0),
      }),
      now: () => NOW,
    });
    const body = JSON.stringify({ action: 'begin' });
    const response = await api({
      request: new Request(`http://internal:8787${ROTATE}`, {
        method: 'POST',
        headers: {
          authorization: authHeader(store.ownerSecret, 'POST', `${BASE}${ROTATE}`, body, NOW),
        },
        body,
      }),
      clientAddress: '203.0.113.9',
    });
    expect(response?.status).toBe(409);
  });
});

describe('the plan cap on an upsert with hides (owner catalog D8)', () => {
  it('counts a hide only when K holds the product: hiding a foreign one frees no place', async () => {
    const h = await setup(3);
    const storeSecret = generateSecretKey();
    const storeKey = getPublicKey(storeSecret);
    h.relay.events.push(
      h.sign(
        buildStoreAuthEvent({ storePubkey: storeKey, mode: 'self-host', createdAt: NOW - 10 }),
      ),
      finalizeEvent(
        buildCatalogItemEvent({
          d: 'paycore-mug',
          title: 'Mug',
          price: { amount: '5', currency: 'USD' },
          createdAt: NOW - 5,
        }),
        storeSecret,
      ),
    );
    const scarf = { d: 'scarf', title: 'Scarf', price: { amount: '20', currency: 'USD' } };
    // Two of K's and PayCore's mug listed: hiding the mug (or a `d` nobody wrote) leaves 4.
    for (const hide of [['paycore-mug'], ['never-written']]) {
      const refused = await h.call('POST', '/v1/admin/catalog', {
        mode: 'upsert',
        items: [scarf],
        hide,
        dryRun: true,
      });
      expect(refused.body).toEqual({ error: 'too_many_products', max: 3 });
    }
    // Hiding one of K's own frees its place.
    const fits = await h.call('POST', '/v1/admin/catalog', {
      mode: 'upsert',
      items: [scarf],
      hide: ['jacket-rain'],
      dryRun: true,
    });
    expect(fits.status).toBe(200);
  });
});
