import {
  type EffectiveFieldSchema,
  FIELD_SCHEMA_D_TAG,
  KIND_FIELD_SCHEMA,
  effectiveFieldSchema,
  parseFieldSchema,
} from '@elisym/askr';
import type { StoreCatalog } from '@elisym/askr-agent';
import type { Filter, NostrEvent } from 'nostr-tools';
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure';
import { describe, expect, it } from 'vitest';
import { createAdminApi } from '../src/admin/api';
import { KIND_HTTP_AUTH, sha256Hex } from '../src/admin/nip98';
import { ShopRateLimiter } from '../src/connectors/http';
import { ConnectorService } from '../src/connectors/service';
import type { Db, Queryable } from '../src/db/db';
import { SCHEMA_LOCK_CLASS, StorefrontDirectory, schemaLockKey } from '../src/state/storefront';
import { keepRetired } from '../src/worker/schema';
import { MemoryRelay } from './connectors/helpers';
import { HOLDER, NOW, stateWith, storeRecord, syntheticStore } from './fixtures';

const BASE = 'https://api.askr.test';
const SCHEMA = {
  fields: [
    {
      name: 'allergens',
      label: 'Allergens',
      type: 'multi-enum',
      strict: true,
      values: [{ id: 'milk', label: 'Milk' }],
    },
  ],
};

async function setup(
  source: 'admin' | 'catalog',
  status: 'active' | 'pending' = 'active',
  schema?: EffectiveFieldSchema,
  options: { db?: (db: Db) => Db; relay?: MemoryRelay; reloaded?: () => void } = {},
) {
  const store = syntheticStore();
  const seeded = await stateWith([storeRecord(store, status)]);
  const relay = options.relay ?? new MemoryRelay();
  const storefront = new StorefrontDirectory(options.db?.(seeded.db) ?? seeded.db);
  const reloads: string[] = [];
  const api = createAdminApi({
    directory: seeded.directory,
    publicBase: BASE,
    syncClient: relay,
    storeEventsChanged: () => undefined,
    connectors: new ConnectorService({
      directory: seeded.directory,
      holder: HOLDER,
      client: relay,
      configFor: () => undefined,
      limiter: new ShopRateLimiter(0),
    }),
    storefront: {
      directory: storefront,
      sideFor: () => (schema === undefined ? undefined : { schema: { schema, hash: 'h' } }),
      reloadStore: (owner: string) => {
        reloads.push(owner);
        options.reloaded?.();
      },
      catalogFor: () => ({ config: { source: { kind: source } } }) as unknown as StoreCatalog,
    } as never,
    now: () => NOW,
  });
  const call = async (body: unknown, path = '/v1/admin/schema', method = 'PUT') => {
    const text = JSON.stringify(body);
    const event = finalizeEvent(
      {
        kind: KIND_HTTP_AUTH,
        created_at: NOW,
        tags: [
          ['u', `${BASE}${path}`],
          ['method', method],
          ['payload', sha256Hex(text)],
          ['nonce', Buffer.from(generateSecretKey()).toString('hex')],
        ],
        content: '',
      },
      store.ownerSecret,
    );
    const response = await api({
      request: new Request(`http://internal${path}`, {
        method,
        headers: {
          authorization: `Nostr ${Buffer.from(JSON.stringify(event)).toString('base64')}`,
        },
        body: text,
      }),
      clientAddress: '203.0.113.9',
    });
    return { status: response?.status, body: (await response?.json()) as Record<string, unknown> };
  };
  return { store, seeded, relay, storefront, reloads, call };
}

describe('PUT /v1/admin/schema (4.5)', () => {
  it('publishes the schema signed by the server K, unstricts what the merchant removed, reloads', async () => {
    const { call, relay, store, seeded, storefront, reloads } = await setup('admin');
    await seeded.db.query("insert into schema_strict_names (owner, name) values ($1, 'halal')", [
      store.owner,
    ]);
    const result = await call({ schema: SCHEMA, unstrict: ['halal'] });
    expect(result.status).toBe(200);
    const [event] = relay.published;
    expect(event?.pubkey).toBe(store.catalogKey);
    expect(event?.kind).toBe(KIND_FIELD_SCHEMA);
    expect(event?.tags).toContainEqual(['d', FIELD_SCHEMA_D_TAG]);
    expect(event && parseFieldSchema(event)?.fields.map((field) => field.name)).toEqual([
      'allergens',
    ]);
    expect((await storefront.storedSchema(store.owner)).stickyStrictNames).toEqual([]);
    expect(reloads).toEqual([store.owner]);
  });

  it('refuses a bad schema, a catalog-source store and an inactive one', async () => {
    const admin = await setup('admin');
    expect(
      (await admin.call({ schema: { fields: [{ name: 'x', label: 'X', type: 'enum' }] } })).body,
    ).toMatchObject({ error: 'bad_schema' });
    expect((await (await setup('catalog')).call({ schema: SCHEMA })).body).toEqual({
      error: 'schema_by_merchant_key',
    });
    expect((await (await setup('admin', 'pending')).call({ schema: SCHEMA })).body).toEqual({
      error: 'inactive',
    });
  });
});

describe('POST /v1/admin/catalog against the store schema (4.2)', () => {
  const schema = effectiveFieldSchema({
    fields: [
      {
        name: 'allergens',
        label: 'Allergens',
        type: 'multi-enum',
        values: [{ id: 'milk', label: 'Milk', aliases: [] }],
        retired: [],
        facet: false,
        onCard: false,
        strict: true,
      },
    ],
  });
  const item = (attrs: { name: string; value: string }[]) => ({
    d: 'latte',
    title: 'Latte',
    price: { amount: '4', currency: 'USD' },
    attrs,
  });

  it('refuses a value the schema does not take, before any sync', async () => {
    const { call, relay } = await setup('admin', 'active', schema);
    const result = await call(
      { items: [item([{ name: 'allergens', value: 'nuts' }])], dryRun: true },
      '/v1/admin/catalog',
      'POST',
    );
    expect(result).toEqual({
      status: 400,
      body: {
        error: 'invalid_values',
        problems: ['latte: Allergens (allergens): "nuts" is not one of milk'],
      },
    });
    expect(relay.published).toEqual([]);
  });

  it('lets schema values past the 30 free attrs through; with no schema loaded, 30 is the cap', async () => {
    const free = Array.from({ length: 30 }, (_, index) => ({ name: `f${index}`, value: 'x' }));
    const attrs = [...free, { name: 'allergens', value: 'milk' }];
    const loaded = await setup('admin', 'active', schema);
    const passed = await loaded.call(
      { items: [item(attrs)], dryRun: true },
      '/v1/admin/catalog',
      'POST',
    );
    expect(passed.body.error).not.toBe('invalid_items');
    expect(passed.body.error).not.toBe('invalid_values');
    const unloaded = await setup('admin');
    const capped = await unloaded.call(
      { items: [item(attrs)], dryRun: true },
      '/v1/admin/catalog',
      'POST',
    );
    expect(capped.body.error).toBe('invalid_items');
  });
});

/** A relay whose reads wait for `gate`, and whose publishes can be made to fail. */
class GatedRelay extends MemoryRelay {
  gate: Promise<void> | undefined;
  failPublish = false;
  reads = 0;

  override async query(relays: readonly string[], filter: Filter): Promise<NostrEvent[]> {
    this.reads += 1;
    await this.gate;
    return super.query(relays, filter);
  }

  override async publish(relays: readonly string[], event: NostrEvent): Promise<void> {
    if (this.failPublish) {
      throw new Error('relay down');
    }
    await super.publish(relays, event);
  }
}

/**
 * A database whose transactions note their statements and their commit in `events`; a try of
 * a schema lock whose key is in `held` reads as taken (another request holds it).
 */
function lockingDb(db: Db, events: string[], held: Set<number>): Db {
  return {
    query: (sql, params) => db.query(sql, params),
    script: (sql) => db.script(sql),
    transaction: async (work) => {
      const result = await db.transaction((tx) =>
        work({
          query: async <Row extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
            events.push(`${sql.split(' ')[0] ?? ''} ${JSON.stringify(params ?? [])}`);
            if (sql.includes('pg_try_advisory_xact_lock') && held.has(Number(params?.[1]))) {
              return [{ locked: false }] as unknown as Row[];
            }
            return tx.query<Row>(sql, params);
          },
          script: (sql) => tx.script(sql),
        } satisfies Queryable),
      );
      events.push('commit');
      return result;
    },
    listen: (channel, onNotify) => db.listen(channel, onNotify),
    close: () => db.close(),
  };
}

describe('PUT /v1/admin/schema holds nothing while it reads and publishes (round 3 F3)', () => {
  it('a second save of the store while one runs is refused at once, then saves go through again', async () => {
    const relay = new GatedRelay();
    let open = () => undefined as void;
    relay.gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const { call } = await setup('admin', 'active', undefined, { relay });
    const first = call({ schema: SCHEMA });
    while (relay.reads === 0) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(await call({ schema: SCHEMA })).toEqual({ status: 409, body: { error: 'schema_busy' } });
    open();
    expect((await first).status).toBe(200);
    expect((await call({ schema: SCHEMA })).status).toBe(200);
    expect(relay.published).toHaveLength(2);
  });

  it('at most 60 saves of a store an hour; a busy refusal does not count', async () => {
    const { call } = await setup('admin');
    for (let index = 0; index < 60; index += 1) {
      expect((await call({ schema: SCHEMA })).status).toBe(200);
    }
    expect(await call({ schema: SCHEMA })).toEqual({
      status: 429,
      body: { error: 'rate_limited' },
    });
  });

  it('unstricts in a short transaction under its schema lock, after the publish, and reloads once committed (S9)', async () => {
    const events: string[] = [];
    const { call, store, seeded, storefront } = await setup('admin', 'active', undefined, {
      db: (db) => lockingDb(db, events, new Set()),
      reloaded: () => events.push('reload'),
    });
    await seeded.db.query("insert into schema_strict_names (owner, name) values ($1, 'halal')", [
      store.owner,
    ]);
    expect((await call({ schema: SCHEMA, unstrict: ['halal'] })).status).toBe(200);
    const lock = `select ${JSON.stringify([SCHEMA_LOCK_CLASS, schemaLockKey(store.owner)])}`;
    expect(events[0]).toBe(lock);
    expect(events.filter((event) => event.startsWith('delete'))).toHaveLength(1);
    expect(events.indexOf('commit')).toBeGreaterThan(
      events.findIndex((event) => event.startsWith('delete')),
    );
    expect(events.at(-1)).toBe('reload');
    expect(events.at(-2)).toBe('commit');
    expect((await storefront.storedSchema(store.owner)).stickyStrictNames).toEqual([]);
  });

  it('a publish the relay refused unstricts nothing and reloads nothing', async () => {
    const relay = new GatedRelay();
    relay.failPublish = true;
    const { call, store, seeded, storefront, reloads } = await setup('admin', 'active', undefined, {
      relay,
    });
    await seeded.db.query("insert into schema_strict_names (owner, name) values ($1, 'halal')", [
      store.owner,
    ]);
    expect((await call({ schema: SCHEMA, unstrict: ['halal'] })).body).toMatchObject({
      error: 'publish_refused',
    });
    expect((await storefront.storedSchema(store.owner)).stickyStrictNames).toEqual(['halal']);
    expect(reloads).toEqual([]);
  });

  it("the lock is the store's own: taken, a save and an unstrict answer schema_busy (S20)", async () => {
    const events: string[] = [];
    const held = new Set<number>();
    const { call, relay, store, seeded, storefront, reloads } = await setup(
      'admin',
      'active',
      undefined,
      { db: (db) => lockingDb(db, events, held) },
    );
    await seeded.db.query("insert into schema_strict_names (owner, name) values ($1, 'halal')", [
      store.owner,
    ]);
    // Another store's lock is another key: it takes nothing from this one.
    const other = syntheticStore();
    expect(schemaLockKey(other.owner)).not.toBe(schemaLockKey(store.owner));
    held.add(schemaLockKey(other.owner));
    expect((await call({ schema: SCHEMA })).status).toBe(200);
    held.add(schemaLockKey(store.owner));
    const busy = await call({ schema: SCHEMA, unstrict: ['halal'] });
    // Published, only the unstrict was busy: the answer names the event, and the store reloads it.
    expect(relay.published).toHaveLength(2);
    expect(busy).toEqual({
      status: 409,
      body: { error: 'schema_busy', id: relay.published.at(-1)?.id },
    });
    expect(await call({ names: ['halal'] }, '/v1/admin/schema/unstrict', 'POST')).toEqual({
      status: 409,
      body: { error: 'schema_busy' },
    });
    expect((await storefront.storedSchema(store.owner)).stickyStrictNames).toEqual(['halal']);
    expect(reloads).toEqual([store.owner, store.owner]);
  });

  it('a save that throws midway frees the store: the next one is not refused as busy', async () => {
    const { call, storefront } = await setup('admin');
    const storedSchema = storefront.storedSchema.bind(storefront);
    storefront.storedSchema = async () => {
      throw new Error('database down');
    };
    await expect(call({ schema: SCHEMA })).rejects.toThrow('database down');
    storefront.storedSchema = storedSchema;
    expect(await call({ schema: SCHEMA })).toMatchObject({ status: 200 });
  });

  it('busy refusals while a save runs do not count toward the 60 an hour', async () => {
    const relay = new GatedRelay();
    let open = () => undefined as void;
    relay.gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const { call } = await setup('admin', 'active', undefined, { relay });
    const first = call({ schema: SCHEMA });
    while (relay.reads === 0) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    for (let index = 0; index < 5; index += 1) {
      expect((await call({ schema: SCHEMA })).body).toEqual({ error: 'schema_busy' });
    }
    open();
    expect((await first).status).toBe(200);
    for (let index = 0; index < 59; index += 1) {
      expect((await call({ schema: SCHEMA })).status).toBe(200);
    }
    expect((await call({ schema: SCHEMA })).status).toBe(429);
  });
});

describe('sticky strict names compare folded on the server (round 3 F4)', () => {
  it('unstricting "allergens" drops a sticky "Allergens"; the route answers what it removed', async () => {
    const { call, store, seeded, storefront, reloads } = await setup('admin');
    for (const name of ['Allergens', 'halal']) {
      await seeded.db.query('insert into schema_strict_names (owner, name) values ($1, $2)', [
        store.owner,
        name,
      ]);
    }
    expect(await call({ names: ['allergens'] }, '/v1/admin/schema/unstrict', 'POST')).toEqual({
      status: 200,
      body: { removed: ['Allergens'] },
    });
    expect((await storefront.storedSchema(store.owner)).stickyStrictNames).toEqual(['halal']);
    expect(reloads).toEqual([store.owner]);
    expect(await call({ names: ['nothing'] }, '/v1/admin/schema/unstrict', 'POST')).toEqual({
      status: 200,
      body: { removed: [] },
    });
  });

  it('unstricting "ALLERGENS" drops a sticky "allergens"', async () => {
    const { call, store, seeded, storefront } = await setup('admin');
    await seeded.db.query(
      "insert into schema_strict_names (owner, name) values ($1, 'allergens')",
      [store.owner],
    );
    expect(await call({ names: ['ALLERGENS'] }, '/v1/admin/schema/unstrict', 'POST')).toEqual({
      status: 200,
      body: { removed: ['allergens'] },
    });
    expect((await storefront.storedSchema(store.owner)).stickyStrictNames).toEqual([]);
  });

  it('a field saved under another case of its name keeps its retired ids', () => {
    const current = effectiveFieldSchema({
      fields: [
        {
          name: 'Allergens',
          label: 'Allergens',
          type: 'multi-enum',
          strict: true,
          values: [
            { id: 'milk', label: 'Milk', aliases: [] },
            { id: 'nuts', label: 'Nuts', aliases: [] },
          ],
          retired: ['soy'],
          facet: false,
          onCard: false,
        },
      ],
    });
    const kept = keepRetired(current, [
      { name: 'allergens', values: [{ id: 'milk' }], retired: ['soy'] },
    ]);
    expect(kept).toEqual({
      fields: [{ name: 'allergens', values: [{ id: 'milk' }], retired: ['soy', 'nuts'] }],
    });
    expect(
      keepRetired(current, [
        { name: 'ALLERGENS', values: [{ id: 'milk' }, { id: 'nuts' }], retired: [] },
      ]),
    ).toMatchObject({ issues: [expect.stringContaining('soy')] });
  });

  it('a retired id named twice is published once, though nothing else changed (S22)', () => {
    const field = { name: 'size', values: [{ id: 's' }], retired: ['old', 'old'] };
    expect(keepRetired(effectiveFieldSchema(undefined), [field])).toEqual({
      fields: [{ ...field, retired: ['old'] }],
    });
    const plain = { name: 'size', values: [{ id: 's' }], retired: ['old'] };
    const same = keepRetired(effectiveFieldSchema(undefined), [plain]);
    expect('fields' in same && same.fields[0]).toBe(plain);
  });
});
