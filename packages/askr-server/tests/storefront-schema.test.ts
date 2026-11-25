import { PGlite } from '@electric-sql/pglite';
import {
  type FieldSchemaInput,
  FIELD_SCHEMA_D_TAG,
  KIND_FIELD_SCHEMA,
  KIND_CONFIG,
  buildCatalogItemEvent,
  buildConfigEvent,
  buildFieldSchemaEvent,
} from '@elisym/askr';
import type { NostrEvent } from 'nostr-tools';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { afterEach, describe, expect, it } from 'vitest';
import { createAdminApi } from '../src/admin/api';
import { KIND_HTTP_AUTH, sha256Hex } from '../src/admin/nip98';
import { ShopRateLimiter } from '../src/connectors/http';
import { ConnectorService } from '../src/connectors/service';
import { MIGRATIONS, migrate } from '../src/db/migrations';
import { createGateway } from '../src/gateway/gateway';
import { StorefrontDirectory } from '../src/state/storefront';
import { buildStore } from '../src/worker/catalog';
import { CatalogLoader, type StoreSide } from '../src/worker/catalog-loader';
import { readSchema, schemaAddress } from '../src/worker/schema';
import { FakePool } from './fake-pool';
import {
  HOLDER,
  NOW,
  ORIGIN,
  type SyntheticStore,
  stateWith,
  storeRecord,
  syntheticStore,
} from './fixtures';
import { pgliteDb } from './pglite-db';

const RELAY = 'wss://relay.test';
const BASE = 'https://api.askr.test';

const ALLERGENS: FieldSchemaInput = {
  fields: [
    {
      name: 'allergens',
      label: 'Allergens',
      type: 'multi-enum',
      strict: true,
      values: [
        { id: 'nuts', label: 'Nuts' },
        { id: 'milk', label: 'Milk' },
      ],
    },
    { name: 'spicy', label: 'Spicy', type: 'bool' },
  ],
};

function schemaEvent(secret: Uint8Array, input: FieldSchemaInput, createdAt: number): NostrEvent {
  return finalizeEvent({ ...buildFieldSchemaEvent(input), created_at: createdAt }, secret);
}

function brokenSchema(secret: Uint8Array, createdAt: number): NostrEvent {
  return finalizeEvent(
    {
      kind: KIND_FIELD_SCHEMA,
      created_at: createdAt,
      tags: [['d', FIELD_SCHEMA_D_TAG]],
      content: '{not json',
    },
    secret,
  );
}

function deletion(secret: Uint8Array, address: string, createdAt: number): NostrEvent {
  return finalizeEvent(
    { kind: 5, created_at: createdAt, tags: [['a', address]], content: '' },
    secret,
  );
}

const names = (reading: ReturnType<typeof readSchema>) =>
  reading.schema.fields.map((field) => `${field.name}:${field.strict ? 'strict' : 'plain'}`);

describe('readSchema: the effective schema (4.1)', () => {
  const secret = generateSecretKey();
  const key = getPublicKey(secret);
  const valid = schemaEvent(secret, ALLERGENS, NOW - 10);

  it('takes the newest valid schema, to persist with its new strict names', () => {
    const reading = readSchema([valid], key, { stickyStrictNames: [] }, NOW);
    expect(names(reading)).toEqual(['allergens:strict', 'spicy:plain']);
    expect(reading.accepted?.id).toBe(valid.id);
    expect(reading.newStrictNames).toEqual(['allergens']);
    expect(reading.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('a broken or deleted newest falls back to the last valid one of the same key', () => {
    const stored = {
      stickyStrictNames: ['allergens'],
      lastValid: { catalogKey: key, event: valid },
    };
    const broken = readSchema([valid, brokenSchema(secret, NOW - 5)], key, stored, NOW);
    expect(names(broken)).toEqual(['allergens:strict', 'spicy:plain']);
    expect(broken.accepted).toBeUndefined();
    const deleted = readSchema(
      [valid, deletion(secret, schemaAddress(key), NOW - 5)],
      key,
      stored,
      NOW,
    );
    expect(names(deleted)).toEqual(['allergens:strict', 'spicy:plain']);
    // Nothing on the relay at all (a lost event, a fresh relay): the stored one stands.
    expect(names(readSchema([], key, stored, NOW))).toEqual(['allergens:strict', 'spicy:plain']);
  });

  it('a stored schema of another key (a source switch) is ignored; sticky names still apply', () => {
    const other = generateSecretKey();
    const stored = {
      stickyStrictNames: ['allergens'],
      lastValid: {
        catalogKey: getPublicKey(other),
        event: schemaEvent(other, ALLERGENS, NOW - 20),
      },
    };
    const reading = readSchema([], key, stored, NOW);
    expect(names(reading)).toEqual(['allergens:strict']);
    expect(reading.schema.undefinedStrict).toEqual(['allergens']);
  });

  it('a stored event that is not genuinely signed by the key is ignored', () => {
    // Read back from the database: plain JSON, no cached verification on the object.
    const forged: NostrEvent = {
      ...JSON.parse(JSON.stringify(valid)),
      content: valid.content.replace('Nuts', 'Nutz'),
    };
    const reading = readSchema(
      [],
      key,
      {
        stickyStrictNames: [],
        lastValid: { catalogKey: key, event: forged },
      },
      NOW,
    );
    expect(reading.schema.fields).toEqual([]);
  });

  it('a sticky strict name stays strict when the schema drops the flag or the field', () => {
    const relaxed = schemaEvent(
      secret,
      {
        fields: [{ ...ALLERGENS.fields[0], strict: false } as FieldSchemaInput['fields'][number]],
      },
      NOW - 5,
    );
    const reading = readSchema([relaxed], key, { stickyStrictNames: ['allergens', 'halal'] }, NOW);
    expect(names(reading)).toEqual(['allergens:strict', 'halal:strict']);
    expect(reading.schema.undefinedStrict).toEqual(['halal']);
    expect(reading.newStrictNames).toEqual([]);
  });

  it('a relay copy older than the stored schema never undoes it', () => {
    const newer = schemaEvent(
      secret,
      { fields: [ALLERGENS.fields[1] as FieldSchemaInput['fields'][number]] },
      NOW - 1,
    );
    const reading = readSchema(
      [valid],
      key,
      {
        stickyStrictNames: [],
        lastValid: { catalogKey: key, event: newer },
      },
      NOW,
    );
    expect(names(reading)).toEqual(['spicy:plain']);
    expect(reading.accepted).toBeUndefined();
  });

  it('no schema anywhere reads as no fields; the hash changes with the schema', () => {
    const none = readSchema([], key, { stickyStrictNames: [] }, NOW);
    expect(none.schema.fields).toEqual([]);
    expect(none.hash).not.toBe(readSchema([valid], key, { stickyStrictNames: [] }, NOW).hash);
  });

  it('a schema of a key the owner does not authorize is not read', () => {
    const store = syntheticStore();
    const foreign = generateSecretKey();
    const built = buildStore(
      [...store.events, schemaEvent(foreign, ALLERGENS, NOW - 10)],
      store.owner,
      store.assistantSecret,
      NOW,
    );
    expect(built?.schema.schema.fields).toEqual([]);
    const own = buildStore(
      [...store.events, schemaEvent(store.catalogSecret, ALLERGENS, NOW - 10)],
      store.owner,
      store.assistantSecret,
      NOW,
    );
    expect(own?.catalog.schema?.fields.map((field) => field.name)).toEqual(['allergens', 'spicy']);
  });
});

describe('StorefrontDirectory schema memory', () => {
  it('persists the last valid schema and sticky names; an older one never replaces it', async () => {
    const store = syntheticStore();
    const seeded = await stateWith([storeRecord(store)]);
    const directory = new StorefrontDirectory(seeded.db);
    expect(await directory.storedSchema(store.owner)).toEqual({ stickyStrictNames: [] });
    const newer = schemaEvent(store.catalogSecret, ALLERGENS, NOW - 5);
    const older = schemaEvent(store.catalogSecret, ALLERGENS, NOW - 50);
    const reading = readSchema([newer], store.catalogKey, { stickyStrictNames: [] }, NOW);
    await directory.recordSchema(store.owner, store.catalogKey, reading);
    await directory.recordSchema(store.owner, store.catalogKey, {
      ...reading,
      accepted: older,
      newStrictNames: ['allergens'],
    });
    const stored = await directory.storedSchema(store.owner);
    expect(stored.stickyStrictNames).toEqual(['allergens']);
    expect(stored.lastValid?.event.id).toBe(newer.id);
    // Another key's schema replaces it whatever its date (a source switch).
    const other = generateSecretKey();
    const switched = schemaEvent(other, ALLERGENS, NOW - 500);
    await directory.recordSchema(store.owner, getPublicKey(other), {
      ...reading,
      accepted: switched,
      newStrictNames: [],
    });
    expect((await directory.storedSchema(store.owner)).lastValid?.event.id).toBe(switched.id);
    expect(await directory.unstrict(store.owner, ['allergens', 'nope'])).toEqual(['allergens']);
    expect((await directory.storedSchema(store.owner)).stickyStrictNames).toEqual([]);
  });
});

const loaders: CatalogLoader[] = [];
afterEach(() => {
  for (const loader of loaders.splice(0)) {
    loader.stop();
  }
});

async function loaded(
  store: SyntheticStore,
  events: NostrEvent[],
  db?: Awaited<ReturnType<typeof stateWith>>,
) {
  const seeded = db ?? (await stateWith([storeRecord(store)]));
  const pool = new FakePool();
  for (const event of events) {
    pool.relay(RELAY).accept(event);
  }
  const found = await seeded.state.store(store.owner);
  if (found === undefined) {
    throw new Error('no store');
  }
  const record = { ...found, storefrontSlug: 'cafe' };
  const directory = new StorefrontDirectory(seeded.db);
  const logs: string[] = [];
  const loader = new CatalogLoader({
    relayUrl: RELAY,
    pool,
    leased: () => [record],
    now: () => NOW,
    log: (message) => logs.push(message),
    side: {
      storedSchema: (owner) => directory.storedSchema(owner),
      recordSchema: (owner, key, reading) => directory.recordSchema(owner, key, reading),
    },
  });
  loaders.push(loader);
  loader.start();
  await loader.settled();
  return { seeded, loader, directory, pool, logs };
}

describe('the catalog loader with schemas (4.1, N12)', () => {
  it('serves the schema, persists it, and keeps it across a restart when the newest breaks', async () => {
    const store = syntheticStore();
    const valid = schemaEvent(store.catalogSecret, ALLERGENS, NOW - 10);
    const first = await loaded(store, [...store.events, valid]);
    const catalog = first.loader.catalogs.get(store.owner);
    expect(catalog?.schema?.fields.map((field) => field.name)).toEqual(['allergens', 'spicy']);
    // The config does not turn the storefront on: no storefront links, whatever the slug.
    expect(catalog?.storefrontBase).toBeUndefined();
    expect(first.loader.sides.get(store.owner)?.productKey).toBe(store.catalogKey);
    expect((await first.directory.storedSchema(store.owner)).stickyStrictNames).toEqual([
      'allergens',
    ]);
    first.loader.stop();
    // A new instance on the same database, the relay holding only a broken newer schema.
    const second = await loaded(
      store,
      [...store.events, brokenSchema(store.catalogSecret, NOW - 1)],
      first.seeded,
    );
    expect(
      second.loader.catalogs.get(store.owner)?.schema?.fields.map((field) => field.name),
    ).toEqual(['allergens', 'spicy']);
  });

  it('links products to the storefront only when the config turns it on and a slug is live', async () => {
    const store = syntheticStore();
    const config = finalizeEvent(
      buildConfigEvent(
        {
          assistant: store.assistant,
          origins: [ORIGIN],
          name: 'Cafe',
          language: 'en',
          currency: 'USD',
          source: { kind: 'catalog' },
          catalogKey: store.catalogKey,
          storefront: {},
          createdAt: NOW - 90,
        },
        store.ownerSecret,
      ),
      store.ownerSecret,
    );
    const hosted = finalizeEvent(
      buildCatalogItemEvent({
        d: 'google:h1',
        title: 'Hosted only',
        description: 'No page of its own.',
        price: { amount: '5', currency: 'USD' },
        createdAt: NOW - 40,
      }),
      store.catalogSecret,
    );
    const events = [...store.events.filter((event) => event.kind !== KIND_CONFIG), config, hosted];
    const { loader } = await loaded(store, events);
    const catalog = loader.catalogs.get(store.owner);
    expect(catalog?.storefrontBase).toBe('https://askr.elisym.network/s/cafe');
    const item = catalog?.items.get('google:h1');
    expect(item && catalog?.pageUrl(item)).toBe('https://askr.elisym.network/s/cafe/p/google%3Ah1');
  });

  it('a strict value past the 30th attr tag reads after the schema loads (B1)', async () => {
    const store = syntheticStore();
    const attrs = [
      ...Array.from({ length: 30 }, (_unused, index) => ({ name: `extra-${index}`, value: 'x' })),
      { name: 'allergens', value: 'none' },
    ];
    const dish = finalizeEvent(
      buildCatalogItemEvent({
        d: 'dish',
        title: 'Dish',
        description: 'A dish.',
        price: { amount: '9', currency: 'USD' },
        attrs,
        fieldNames: ['allergens'],
        createdAt: NOW - 40,
      }),
      store.catalogSecret,
    );
    const { loader } = await loaded(store, [
      ...store.events,
      dish,
      schemaEvent(store.catalogSecret, ALLERGENS, NOW - 10),
    ]);
    const catalog = loader.catalogs.get(store.owner);
    const item = catalog?.items.get('dish');
    expect(item && catalog?.viewOf(item).fields[0]?.state).toBe('none');
  });

  it('an unreadable schema state keeps the old cache rather than serving without strictness', async () => {
    const store = syntheticStore();
    const seeded = await stateWith([storeRecord(store)]);
    const record = await seeded.state.store(store.owner);
    if (record === undefined) {
      throw new Error('no store');
    }
    const pool = new FakePool();
    for (const event of store.events) {
      pool.relay(RELAY).accept(event);
    }
    const logs: string[] = [];
    const loader = new CatalogLoader({
      relayUrl: RELAY,
      pool,
      leased: () => [record],
      now: () => NOW,
      log: (message) => logs.push(message),
      side: {
        storedSchema: async () => {
          throw new Error('db down');
        },
        recordSchema: async () => undefined,
      },
    });
    loaders.push(loader);
    loader.start();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(loader.catalogs.has(store.owner)).toBe(false);
    expect(logs.some((line) => line.includes('schema state') && line.includes('db down'))).toBe(
      true,
    );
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

describe('schema routes (4.2, N11) and the public schema file (N25)', () => {
  async function setup() {
    const store = syntheticStore();
    const other = syntheticStore();
    const valid = schemaEvent(store.catalogSecret, ALLERGENS, NOW - 10);
    const seeded = await stateWith([storeRecord(store), storeRecord(other)]);
    const { loader, directory } = await loaded(store, [...store.events, valid], seeded);
    const sideFor = (owner: string): StoreSide | undefined => loader.sides.get(owner);
    const reloads: string[] = [];
    const api = createAdminApi({
      directory: seeded.directory,
      publicBase: BASE,
      syncClient: { query: async () => [], publish: async () => undefined },
      storeEventsChanged: () => undefined,
      connectors: new ConnectorService({
        directory: seeded.directory,
        holder: HOLDER,
        client: { query: async () => [], publish: async () => undefined },
        configFor: () => undefined,
        limiter: new ShopRateLimiter(0),
      }),
      storefront: {
        directory,
        sideFor,
        reloadStore: (owner) => reloads.push(owner),
      },
      now: () => NOW,
    });
    const call = async (method: string, path: string, secret: Uint8Array, body?: unknown) => {
      const text = body === undefined ? '' : JSON.stringify(body);
      const response = await api({
        request: new Request(`http://internal${path}`, {
          method,
          headers: { authorization: authHeader(secret, method, `${BASE}${path}`, text) },
          ...(text ? { body: text } : {}),
        }),
        clientAddress: '203.0.113.9',
      });
      if (response === undefined) {
        throw new Error('not an admin path');
      }
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    const gateway = createGateway({
      state: seeded.state,
      gatewaySecretKey: generateSecretKey(),
      configFor: (owner) => loader.catalogs.get(owner)?.config,
      isUnservable: () => false,
      isListed: () => false,
      sideFor,
      now: () => NOW,
    });
    return { store, other, api, call, gateway, sideFor, reloads, directory };
  }

  it('O and the store K read the effective schema; another store K is refused', async () => {
    const { store, other, call } = await setup();
    const byOwner = await call('GET', '/v1/admin/schema', store.ownerSecret);
    expect(byOwner.status).toBe(200);
    expect(byOwner.body.stickyStrictNames).toEqual(['allergens']);
    const byKey = await call('GET', `/v1/admin/schema?store=${store.owner}`, store.catalogSecret);
    expect(byKey.body).toEqual(byOwner.body);
    // K never names a store by itself, and another store's K is refused for this one.
    expect((await call('GET', '/v1/admin/schema', store.catalogSecret)).status).toBe(404);
    expect(
      (await call('GET', `/v1/admin/schema?store=${store.owner}`, other.catalogSecret)).status,
    ).toBe(404);
    expect(
      (await call('GET', `/v1/admin/schema?store=${other.owner}`, store.catalogSecret)).status,
    ).toBe(404);
    // A store not loaded here yet answers not_ready, never an empty schema.
    expect((await call('GET', '/v1/admin/schema', other.ownerSecret)).status).toBe(503);
    // K is accepted on the schema routes only.
    expect((await call('GET', '/v1/admin/store', store.catalogSecret)).status).toBe(404);
  });

  it('unstrict drops sticky names and reloads the store', async () => {
    const { store, call, reloads, directory } = await setup();
    const result = await call(
      'POST',
      `/v1/admin/schema/unstrict?store=${store.owner}`,
      store.catalogSecret,
      {
        names: ['allergens'],
      },
    );
    expect(result).toEqual({ status: 200, body: { removed: ['allergens'] } });
    expect(reloads).toEqual([store.owner]);
    expect((await directory.storedSchema(store.owner)).stickyStrictNames).toEqual([]);
    expect(
      (await call('POST', '/v1/admin/schema/unstrict', store.ownerSecret, { names: [] })).status,
    ).toBe(400);
  });

  it('serves the schema by its current hash only, immutable and readable from any origin', async () => {
    const { store, gateway, sideFor } = await setup();
    const hash = sideFor(store.owner)?.schema.hash ?? '';
    const response = await gateway({
      request: new Request(`http://internal/v1/schema/${store.owner}/${hash}`),
      clientAddress: '203.0.113.9',
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('immutable');
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    const body = (await response.json()) as { hash: string; schema: { fields: unknown[] } };
    expect(body.hash).toBe(hash);
    expect(body.schema.fields).toHaveLength(2);
    const stale = await gateway({
      request: new Request(`http://internal/v1/schema/${store.owner}/${'0'.repeat(64)}`),
      clientAddress: '203.0.113.9',
    });
    expect(stale.status).toBe(404);
    expect(stale.headers.get('cache-control')).toBe('no-store');
  });

  it('the session answer names the schema hash', async () => {
    const { store, gateway, sideFor } = await setup();
    const response = await gateway({
      request: new Request('http://internal/v1/session', {
        method: 'POST',
        headers: { origin: 'https://shop.example.com' },
        body: JSON.stringify({ store: store.owner, visitor: getPublicKey(generateSecretKey()) }),
      }),
      clientAddress: '203.0.113.9',
    });
    expect(response.status).toBe(200);
    expect(((await response.json()) as { schemaHash: string }).schemaHash).toBe(
      sideFor(store.owner)?.schema.hash,
    );
  });
});

describe('migration 0014_storefront', () => {
  it("gives the paid plans their numbers (Q1) and every other tier Free's", async () => {
    const client = await PGlite.create();
    const db = pgliteDb(client);
    const before = MIGRATIONS.slice(
      0,
      MIGRATIONS.findIndex((entry) => entry.id === '0014_storefront'),
    );
    await db.script(
      'create table migrations (id text primary key, applied_at timestamptz not null default now())',
    );
    for (const migration of before) {
      await db.script(migration.sql);
      await db.query('insert into migrations (id) values ($1)', [migration.id]);
    }
    for (const name of ['starter', 'growth', 'pro', 'scale', 'free', 'enterprise']) {
      await db.query(
        `insert into tiers (name, messages_per_session_per_day, monthly_budget_usd,
           tickets_per_store_per_minute, max_products, sync_interval_minutes, branding)
         values ($1, 10, 1, 10, 10, 60, true)`,
        [name],
      );
    }
    await migrate(db);
    const rows = await db.query<{
      name: string;
      max_qr_codes: number;
      storefront_languages: number;
      job_budget_usd: string;
      media_bytes: number;
    }>(
      'select name, max_qr_codes, storefront_languages, job_budget_usd, media_bytes from tiers order by name',
    );
    expect(
      rows.map((row) => [
        row.name,
        row.max_qr_codes,
        row.storefront_languages,
        Number(row.job_budget_usd),
        row.media_bytes / 1024 / 1024,
      ]),
    ).toEqual([
      ['enterprise', 3, 1, 0.5, 50],
      ['free', 3, 1, 0.5, 50],
      ['growth', 50, 5, 10, 1024],
      ['pro', 200, 8, 25, 5120],
      ['scale', 1000, 8, 75, 20480],
      ['starter', 10, 3, 3, 250],
    ]);
    await client.close();
  });
});
