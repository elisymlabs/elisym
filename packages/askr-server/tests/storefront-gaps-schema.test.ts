import { type FieldSchemaInput, type StoreConfig, buildFieldSchemaEvent } from '@elisym/askr';
import type { NostrEvent } from 'nostr-tools';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { afterEach, describe, expect, it } from 'vitest';
import { createAdminApi } from '../src/admin/api';
import { KIND_HTTP_AUTH, sha256Hex } from '../src/admin/nip98';
import { ShopRateLimiter } from '../src/connectors/http';
import { ConnectorService } from '../src/connectors/service';
import { recheckVerifiedOrigins } from '../src/connectors/site-recheck';
import { StorefrontDirectory } from '../src/state/storefront';
import { deletionFilters } from '../src/worker/catalog';
import { CatalogLoader } from '../src/worker/catalog-loader';
import { type SchemaReading, readSchema, schemaAddress } from '../src/worker/schema';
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

const RELAY = 'wss://relay.test';
const BASE = 'https://api.askr.test';

const ALLERGENS: FieldSchemaInput = {
  fields: [
    {
      name: 'allergens',
      label: 'Allergens',
      type: 'multi-enum',
      strict: true,
      values: [{ id: 'nuts', label: 'Nuts' }],
    },
  ],
};
const SPICY: FieldSchemaInput = {
  fields: [{ name: 'spicy', label: 'Spicy', type: 'bool' }],
};
const BOTH: FieldSchemaInput = {
  fields: [...ALLERGENS.fields, { name: 'halal', label: 'Halal', type: 'bool', strict: true }],
};

function schemaEvent(secret: Uint8Array, input: FieldSchemaInput, createdAt: number): NostrEvent {
  return finalizeEvent({ ...buildFieldSchemaEvent(input), created_at: createdAt }, secret);
}

function deletion(secret: Uint8Array, address: string, createdAt: number): NostrEvent {
  return finalizeEvent(
    { kind: 5, created_at: createdAt, tags: [['a', address]], content: '' },
    secret,
  );
}

const fieldNamesOf = (reading: SchemaReading) => reading.schema.fields.map((field) => field.name);

describe('readSchema gaps (4.1)', () => {
  const secret = generateSecretKey();
  const key = getPublicKey(secret);

  it('a deletion dated the same second as the newest schema deletes it', () => {
    const newest = schemaEvent(secret, ALLERGENS, NOW - 10);
    const reading = readSchema(
      [newest, deletion(secret, schemaAddress(key), NOW - 10)],
      key,
      { stickyStrictNames: [] },
      NOW,
    );
    expect(reading.schema.fields).toEqual([]);
    expect(reading.accepted).toBeUndefined();
    const before = readSchema(
      [newest, deletion(secret, schemaAddress(key), NOW - 11)],
      key,
      { stickyStrictNames: [] },
      NOW,
    );
    expect(fieldNamesOf(before)).toEqual(['allergens']);
  });

  it('a sticky name in another case holds the strict field: no new name, no second field (round 3 F4)', () => {
    const nonStrict: FieldSchemaInput = {
      fields: [{ ...ALLERGENS.fields[0], name: 'allergens', label: 'Allergens', strict: false }],
    } as FieldSchemaInput;
    const reading = readSchema(
      [schemaEvent(secret, nonStrict, NOW - 10)],
      key,
      { stickyStrictNames: ['Allergens'] },
      NOW,
    );
    expect(reading.schema.fields.map((field) => [field.name, field.strict])).toEqual([
      ['allergens', true],
    ]);
    expect(reading.schema.undefinedStrict).toEqual([]);
    const strict = readSchema(
      [schemaEvent(secret, ALLERGENS, NOW - 10)],
      key,
      { stickyStrictNames: ['Allergens'] },
      NOW,
    );
    expect(strict.newStrictNames).toEqual([]);
  });

  it('a stored row of another catalog key is ignored, even holding a genuine event', () => {
    const other = generateSecretKey();
    const reading = readSchema(
      [],
      key,
      {
        stickyStrictNames: [],
        lastValid: { catalogKey: getPublicKey(other), event: schemaEvent(secret, SPICY, NOW - 5) },
      },
      NOW,
    );
    expect(reading.schema.fields).toEqual([]);
  });

  it('a stored row of the right key whose event another key signed is ignored', () => {
    const other = generateSecretKey();
    const reading = readSchema(
      [],
      key,
      {
        stickyStrictNames: [],
        lastValid: { catalogKey: key, event: schemaEvent(other, SPICY, NOW - 5) },
      },
      NOW,
    );
    expect(reading.schema.fields).toEqual([]);
    // The same row signed by the key itself is read.
    const own = readSchema(
      [],
      key,
      {
        stickyStrictNames: [],
        lastValid: { catalogKey: key, event: schemaEvent(secret, SPICY, NOW - 5) },
      },
      NOW,
    );
    expect(fieldNamesOf(own)).toEqual(['spicy']);
  });

  it('the stored event read again from the relay is not accepted twice', () => {
    const event = schemaEvent(secret, ALLERGENS, NOW - 10);
    const reading = readSchema(
      [event],
      key,
      { stickyStrictNames: ['allergens'], lastValid: { catalogKey: key, event } },
      NOW,
    );
    expect(fieldNamesOf(reading)).toEqual(['allergens']);
    expect(reading.accepted).toBeUndefined();
  });

  it('new strict names are only those not sticky already', () => {
    const reading = readSchema(
      [schemaEvent(secret, BOTH, NOW - 10)],
      key,
      { stickyStrictNames: ['allergens'] },
      NOW,
    );
    expect(reading.newStrictNames).toEqual(['halal']);
  });

  it('a deleted newest schema that differs from the stored one falls back to the stored one', () => {
    const stored = schemaEvent(secret, SPICY, NOW - 50);
    const newest = schemaEvent(secret, ALLERGENS, NOW - 10);
    const reading = readSchema(
      [stored, newest, deletion(secret, schemaAddress(key), NOW - 5)],
      key,
      { stickyStrictNames: [], lastValid: { catalogKey: key, event: stored } },
      NOW,
    );
    expect(fieldNamesOf(reading)).toEqual(['spicy']);
    expect(reading.accepted).toBeUndefined();
    expect(reading.newStrictNames).toEqual([]);
  });
});

describe('catalog read: schema deletions (4.1)', () => {
  it('deletion filters address the schema of the catalog key', () => {
    const secret = generateSecretKey();
    const key = getPublicKey(secret);
    const filters = deletionFilters([schemaEvent(secret, ALLERGENS, NOW - 10)], key, undefined);
    expect(filters).toEqual([{ kinds: [5], authors: [key], '#a': [schemaAddress(key)] }]);
    // Another key's schema is not asked about.
    expect(
      deletionFilters([schemaEvent(generateSecretKey(), ALLERGENS, NOW - 10)], key, undefined),
    ).toEqual([]);
  });
});

const loaders: CatalogLoader[] = [];
afterEach(() => {
  for (const loader of loaders.splice(0)) {
    loader.stop();
  }
});

async function load(
  store: SyntheticStore,
  events: NostrEvent[],
  stored: { stickyStrictNames: string[]; lastValid?: { catalogKey: string; event: NostrEvent } },
) {
  const seeded = await stateWith([storeRecord(store)]);
  const pool = new FakePool();
  for (const event of events) {
    pool.relay(RELAY).accept(event);
  }
  const record = await seeded.state.store(store.owner);
  if (record === undefined) {
    throw new Error('no store');
  }
  const recorded: { owner: string; key: string; reading: SchemaReading }[] = [];
  const pruned: { owner: string; origins: readonly string[] }[] = [];
  const loader = new CatalogLoader({
    relayUrl: RELAY,
    pool,
    leased: () => [record],
    now: () => NOW,
    log: () => undefined,
    side: {
      storedSchema: async () => stored,
      recordSchema: async (owner, key, reading) => {
        recorded.push({ owner, key, reading });
      },
      pruneVerified: async (owner, origins) => {
        pruned.push({ owner, origins });
      },
    },
  });
  loaders.push(loader);
  loader.start();
  await loader.settled();
  return { loader, recorded, pruned };
}

describe('the catalog loader persists schema news (4.1)', () => {
  it('a deletion on the relay makes the loaded schema fall back to the stored one', async () => {
    const store = syntheticStore();
    const stored = schemaEvent(store.catalogSecret, SPICY, NOW - 50);
    const newest = schemaEvent(store.catalogSecret, ALLERGENS, NOW - 10);
    const { loader } = await load(
      store,
      [
        ...store.events,
        newest,
        deletion(store.catalogSecret, schemaAddress(store.catalogKey), NOW - 5),
      ],
      { stickyStrictNames: [], lastValid: { catalogKey: store.catalogKey, event: stored } },
    );
    expect(loader.sides.get(store.owner)?.schema.schema.fields.map((field) => field.name)).toEqual([
      'spicy',
    ]);
  });

  it('new strict names alone (nothing newly accepted) are persisted', async () => {
    const store = syntheticStore();
    const event = schemaEvent(store.catalogSecret, BOTH, NOW - 10);
    const { recorded } = await load(store, [...store.events, event], {
      stickyStrictNames: ['allergens'],
      lastValid: { catalogKey: store.catalogKey, event },
    });
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.owner).toBe(store.owner);
    expect(recorded[0]?.key).toBe(store.catalogKey);
    expect(recorded[0]?.reading.accepted).toBeUndefined();
    expect(recorded[0]?.reading.newStrictNames).toEqual(['halal']);
  });

  it('an accepted schema alone (no new strict names) is persisted', async () => {
    const store = syntheticStore();
    const event = schemaEvent(store.catalogSecret, SPICY, NOW - 10);
    const { recorded } = await load(store, [...store.events, event], { stickyStrictNames: [] });
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.reading.accepted?.id).toBe(event.id);
    expect(recorded[0]?.reading.newStrictNames).toEqual([]);
  });

  it('nothing new is not written', async () => {
    const store = syntheticStore();
    const event = schemaEvent(store.catalogSecret, SPICY, NOW - 10);
    const { recorded } = await load(store, [...store.events, event], {
      stickyStrictNames: [],
      lastValid: { catalogKey: store.catalogKey, event },
    });
    expect(recorded).toEqual([]);
  });

  it('prunes site proofs to the loaded config origins', async () => {
    const store = syntheticStore();
    const { pruned } = await load(store, store.events, { stickyStrictNames: [] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pruned).toEqual([{ owner: store.owner, origins: [ORIGIN] }]);
  });
});

describe('site proof re-checks (3, N19)', () => {
  async function recheck(input: {
    reason: 'not_configured' | 'fetch_failed' | 'not_found';
    served: boolean;
  }) {
    const recorded: { owner: string; origin: string; outcome: string }[] = [];
    await recheckVerifiedOrigins({
      storefront: {
        verifiedDue: async () => [{ owner: 'o'.repeat(64), origin: ORIGIN, failures: 0 }],
        recordRecheck: async (owner, origin, outcome) => {
          recorded.push({ owner, origin, outcome });
        },
      },
      proveSite: async () => ({
        failures: [{ origin: ORIGIN, reason: input.reason }],
      }),
      configFor: () => (input.served ? ({ origins: [ORIGIN] } as StoreConfig) : undefined),
      servedOwners: () => ['o'.repeat(64)],
      now: () => NOW,
      log: () => undefined,
    });
    return recorded.map((entry) => entry.outcome);
  }

  it('a proof that is no longer configured is removed, not counted as unreadable', async () => {
    expect(await recheck({ reason: 'not_configured', served: true })).toEqual(['removed']);
    expect(await recheck({ reason: 'not_found', served: true })).toEqual(['removed']);
    expect(await recheck({ reason: 'fetch_failed', served: true })).toEqual(['unreadable']);
  });

  it('a store not served here is left alone, never read as removed', async () => {
    expect(await recheck({ reason: 'not_configured', served: false })).toEqual([]);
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

describe('an admin action touches the storefront (S3)', () => {
  it('a call of the owner marks the store active', async () => {
    const store = syntheticStore();
    const seeded = await stateWith([storeRecord(store)]);
    const storefront = new StorefrontDirectory(seeded.db);
    await storefront.setSlug(store.owner, 'cafe-roma', NOW - 100 * 86_400, { limited: false });
    const client = { query: async () => [], publish: async () => undefined };
    const api = createAdminApi({
      directory: seeded.directory,
      publicBase: BASE,
      syncClient: client,
      storeEventsChanged: () => undefined,
      connectors: new ConnectorService({
        directory: seeded.directory,
        holder: HOLDER,
        client,
        configFor: () => undefined,
        limiter: new ShopRateLimiter(0),
      }),
      storefront: { directory: storefront, sideFor: () => undefined, reloadStore: () => undefined },
      now: () => NOW,
    } as never);
    const activeAt = async () =>
      (
        await seeded.db.query<{ storefront_active_at: number | null }>(
          'select storefront_active_at from stores where owner = $1',
          [store.owner],
        )
      )[0]?.storefront_active_at;
    expect(await activeAt()).toBe(NOW - 100 * 86_400);
    const path = '/v1/admin/store';
    const response = await api({
      request: new Request(`http://internal${path}`, {
        headers: { authorization: authHeader(store.ownerSecret, 'GET', `${BASE}${path}`, '') },
      }),
      clientAddress: '203.0.113.9',
    });
    expect(response?.status).toBe(200);
    expect(await activeAt()).toBe(NOW);
    // The idle sweep now keeps the slug.
    expect(await storefront.sweep(NOW + 1)).toEqual([]);
  });
});

describe('an owner move carries the storefront rows (migrations)', () => {
  it('QR code days, per-client QR asks and sticky strict names follow the store', async () => {
    const store = syntheticStore();
    const seeded = await stateWith([storeRecord(store)]);
    const { db, directory } = seeded;
    const storefront = new StorefrontDirectory(db);
    const created = await storefront.createQrCode(store.owner, 'Table', 5, NOW);
    const id = typeof created === 'object' ? created.id : '';
    expect(await storefront.recordQrOpen(store.owner, id, 'ip-a', NOW)).toBe(true);
    await db.query("insert into ip_store_days (client, owner, day, asks) values ('c', $1, 1, 2)", [
      store.owner,
    ]);
    await db.query("insert into schema_strict_names (owner, name) values ($1, 'halal')", [
      store.owner,
    ]);
    const moved = getPublicKey(generateSecretKey());
    expect(await directory.moveStore(store.owner, moved, NOW, undefined)).toEqual({ ok: true });
    for (const table of ['qr_code_days', 'ip_store_days', 'schema_strict_names']) {
      const rows = await db.query<{ owner: string }>(`select owner from ${table}`);
      expect(rows.map((row) => row.owner)).toEqual([moved]);
    }
    expect((await storefront.qrCodes(moved, NOW - 60))[0]?.opens).toBe(1);
    expect((await storefront.storedSchema(moved)).stickyStrictNames).toEqual(['halal']);
  });
});
