import {
  type EffectiveFieldSchema,
  FIELD_SCHEMA_D_TAG,
  KIND_FIELD_SCHEMA,
  LIMITS,
  STOREFRONT_ORIGIN,
  type StoreConfig,
  buildCatalogItemEvent,
  buildFieldSchemaEvent,
  effectiveFieldSchema,
  parseFieldSchema,
} from '@elisym/askr';
import type { StoreCatalog } from '@elisym/askr-agent';
import { nip19 } from 'nostr-tools';
import type { NostrEvent } from 'nostr-tools';
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure';
import { describe, expect, it, vi } from 'vitest';
import { createAdminApi } from '../src/admin/api';
import { KIND_HTTP_AUTH, sha256Hex } from '../src/admin/nip98';
import { runCli } from '../src/cli';
import { ShopRateLimiter } from '../src/connectors/http';
import { ConnectorService } from '../src/connectors/service';
import type { Db } from '../src/db/db';
import { createQrRoute } from '../src/gateway/qr';
import { createStorefrontApi } from '../src/gateway/storefront';
import {
  SCHEMA_LOCK_CLASS,
  SLUG_HOLD_SECS,
  SLUG_IDLE_SECS,
  SLUG_MIN_LIVE_SECS,
  StorefrontDirectory,
  schemaLockKey,
  slugFormRefusal,
} from '../src/state/storefront';
import { schemaAddress } from '../src/worker/schema';
import { MemoryRelay } from './connectors/helpers';
import { HOLDER, NOW, ORIGIN, stateWith, storeRecord, syntheticStore } from './fixtures';

const DAY = 24 * 60 * 60;
const BASE = 'https://api.askr.test';

async function stores(count: number) {
  const synthetic = Array.from({ length: count }, () => syntheticStore());
  const seeded = await stateWith(synthetic.map((store) => storeRecord(store)));
  return { ...seeded, synthetic, storefront: new StorefrontDirectory(seeded.db) };
}

type Setup = Awaited<ReturnType<typeof stores>>;

const ownerOf = (setup: Setup, index = 0) => setup.synthetic[index]?.owner ?? '';

async function column<Value>(db: Db, sql: string, params: unknown[]): Promise<Value | undefined> {
  const [row] = await db.query<{ value: Value }>(sql, params);
  return row?.value;
}

const changesOf = (setup: Setup, owner: string) =>
  column<number>(setup.db, 'select count(*)::int as value from slug_changes where owner = $1', [
    owner,
  ]);

/** `db` recording every statement each transaction runs, in order, by transaction. */
function recordingDb(db: Db, transactions: string[][]): Db {
  return {
    query: (sql, params) => db.query(sql, params),
    script: (sql) => db.script(sql),
    transaction: (work) =>
      db.transaction((tx) => {
        const seen: string[] = [];
        transactions.push(seen);
        return work({
          query: (sql, params) => {
            seen.push(`${sql} ${JSON.stringify(params ?? [])}`);
            return tx.query(sql, params);
          },
          script: (sql) => tx.script(sql),
        });
      }),
    listen: (channel, onNotify) => db.listen(channel, onNotify),
    close: () => db.close(),
  };
}

/** A database that runs `hook` once, right after the sweep has picked its idle stores. */
function racingDb(db: Db, hook: () => Promise<void>): Db {
  let fired = false;
  return {
    query: async <Row extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
      const rows = await db.query<Row>(sql, params);
      if (!fired && sql.includes('select owner from stores')) {
        fired = true;
        await hook();
      }
      return rows;
    },
    script: (sql) => db.script(sql),
    transaction: (work) => db.transaction(work),
    listen: (channel, onNotify) => db.listen(channel, onNotify),
    close: () => db.close(),
  };
}

describe('storefront preflight (F1)', () => {
  it('answers the preflight of the report and of the pages for the storefront origin', async () => {
    const lookups: string[] = [];
    const api = createStorefrontApi({
      lookupSlug: async (slug) => {
        lookups.push(slug);
        return undefined;
      },
      store: async () => undefined,
      catalogFor: () => undefined,
      sideFor: () => undefined,
      isUnservable: () => false,
      report: async () => undefined,
      secretKey: generateSecretKey(),
      now: () => NOW,
    });
    const preflight = async (path: string) => {
      const response = await api({
        request: new Request(`http://internal${path}`, {
          method: 'OPTIONS',
          headers: {
            origin: STOREFRONT_ORIGIN,
            'access-control-request-method': 'POST',
            'access-control-request-headers': 'content-type',
          },
        }),
        clientAddress: '203.0.113.9',
      });
      if (response === undefined) {
        throw new Error('not a storefront path');
      }
      return response;
    };
    const report = await preflight('/v1/storefront/cafe-roma/report');
    expect(report.status).toBe(204);
    expect(report.headers.get('access-control-allow-origin')).toBe(STOREFRONT_ORIGIN);
    expect(report.headers.get('access-control-allow-methods')).toBe('POST');
    expect(report.headers.get('access-control-allow-headers')).toBe('content-type');
    expect(report.headers.get('access-control-max-age')).toBe('600');
    const page = await preflight('/v1/storefront/cafe-roma/p/soup');
    expect(page.status).toBe(204);
    expect(page.headers.get('access-control-allow-methods')).toBe('GET');
    expect(page.headers.get('access-control-allow-origin')).toBe(STOREFRONT_ORIGIN);
    // A preflight costs no lookup.
    expect(lookups).toEqual([]);
  });
});

describe('the idle sweep against a change meanwhile (F2)', () => {
  it('keeps a slug the merchant set after the sweep picked the store', async () => {
    const setup = await stores(1);
    const owner = ownerOf(setup);
    await setup.storefront.setSlug(owner, 'quiet', NOW, { limited: true });
    const at = NOW + SLUG_IDLE_SECS + 1;
    const sweeper = new StorefrontDirectory(
      racingDb(setup.db, async () => {
        await setup.storefront.setSlug(owner, 'fresh', at, { limited: true });
      }),
    );
    expect(await sweeper.sweep(at)).toEqual([]);
    const state = await setup.storefront.slugState(owner, at);
    expect(state.slug).toBe('fresh');
    expect(state.setAt).toBe(at);
    // The old one went by the merchant's rename: held for it, as a rename holds it.
    expect(state.held.map((entry) => entry.slug)).toEqual(['quiet']);
  });

  it('keeps a slug the store used after the sweep picked it', async () => {
    const setup = await stores(1);
    const owner = ownerOf(setup);
    await setup.storefront.setSlug(owner, 'quiet', NOW, { limited: true });
    const at = NOW + SLUG_IDLE_SECS + 1;
    const sweeper = new StorefrontDirectory(
      racingDb(setup.db, () => setup.storefront.touchStorefront(owner, at)),
    );
    expect(await sweeper.sweep(at)).toEqual([]);
    expect((await setup.storefront.slugState(owner, at)).slug).toBe('quiet');
  });

  it('a release told the cutoff leaves a store active at the cutoff exactly', async () => {
    const setup = await stores(1);
    const owner = ownerOf(setup);
    await setup.storefront.setSlug(owner, 'edge', NOW, { limited: true });
    expect(
      await setup.storefront.releaseSlug(owner, NOW + DAY, { limited: false, idleBefore: NOW }),
    ).toEqual({ released: false });
    expect(
      await setup.storefront.releaseSlug(owner, NOW + DAY, { limited: false, idleBefore: NOW + 1 }),
    ).toEqual({ released: true });
  });
});

describe('deny patterns of hyphens alone (F3)', () => {
  it('a pattern with an empty skeleton denies nothing; one with a letter still denies', () => {
    expect(slugFormRefusal('cafe-roma', ['-'])).toBeUndefined();
    expect(slugFormRefusal('cafe-roma', ['---'])).toBeUndefined();
    expect(slugFormRefusal('cafe-roma', ['-r-'])).toBe('reserved');
  });

  it('the CLI refuses such a pattern and checks the form of every pattern', async () => {
    const setup = await stores(1);
    const deps = { directory: setup.directory, storefront: setup.storefront, now: () => NOW };
    expect(await runCli(['storefront', 'deny', '---'], deps).catch(String)).toContain(
      'hyphens alone',
    );
    expect(await setup.storefront.denylist()).toEqual([]);
    expect(await runCli(['storefront', 'deny', 'ca$ino'], deps).catch(String)).toContain(
      'A pattern is 1 to 40',
    );
    expect(await runCli(['storefront', 'deny', 'a'.repeat(41)], deps).catch(String)).toContain(
      'A pattern is 1 to 40',
    );
    expect(await runCli(['storefront', 'deny', 'Casino'], deps)).toContain('casino');
    expect(await setup.storefront.denylist()).toEqual(['casino']);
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

const ALLERGENS = {
  name: 'allergens',
  label: 'Allergens',
  type: 'multi-enum' as const,
  strict: true,
  values: [
    { id: 'milk', label: 'Milk' },
    { id: 'nuts', label: 'Nuts' },
  ],
};

async function adminSetup(
  input: {
    schema?: EffectiveFieldSchema;
    served?: NostrEvent[];
    /** Wraps the database the storefront directory runs on. */
    storefrontDb?: (db: Db) => Db;
  } = {},
) {
  const store = syntheticStore();
  const seeded = await stateWith([storeRecord(store)]);
  const relay = new MemoryRelay();
  const storefront = new StorefrontDirectory(input.storefrontDb?.(seeded.db) ?? seeded.db);
  const items = new Map(
    (input.served ?? []).map((event) => {
      const d = event.tags.find((tag) => tag[0] === 'd')?.[1] ?? '';
      const rawAttrs = event.tags
        .filter((tag) => tag[0] === 'attr')
        .map((tag) => ({ name: tag[1] ?? '', value: tag[2] ?? '' }));
      return [d, { d, rawAttrs }] as const;
    }),
  );
  const catalog = { config: { source: { kind: 'admin' }, currency: 'USD' }, items };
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
      sideFor: () =>
        input.schema === undefined ? undefined : { schema: { schema: input.schema, hash: 'h' } },
      reloadStore: () => undefined,
      catalogFor: () => catalog as unknown as StoreCatalog,
    } as never,
    now: () => NOW,
  });
  const call = async (method: string, path: string, body: unknown) => {
    const text = JSON.stringify(body);
    const response = await api({
      request: new Request(`http://internal${path}`, {
        method,
        headers: { authorization: authHeader(store.ownerSecret, method, `${BASE}${path}`, text) },
        body: text,
      }),
      clientAddress: '203.0.113.9',
    });
    return { status: response?.status, body: (await response?.json()) as Record<string, unknown> };
  };
  return { store, seeded, relay, storefront, call };
}

function listing(
  store: ReturnType<typeof syntheticStore>,
  d: string,
  attrs: { name: string; value: string }[],
  visibility: 'on-sale' | 'hidden' = 'on-sale',
): NostrEvent {
  return finalizeEvent(
    buildCatalogItemEvent({
      d,
      title: d,
      price: { amount: '4', currency: 'USD' },
      attrs,
      visibility,
      createdAt: NOW - 50,
    }),
    store.catalogSecret,
  );
}

describe('POST /v1/admin/catalog takes field names and preserved sources from the server (F4)', () => {
  const schema = effectiveFieldSchema({
    fields: [
      {
        ...ALLERGENS,
        values: ALLERGENS.values.map((value) => ({ ...value, aliases: [] })),
        retired: [],
        facet: false,
        onCard: false,
      },
    ],
  });
  const free = (count: number, value = 'x') =>
    Array.from({ length: count }, (_, index) => ({ name: `f${index}`, value }));
  const post = (setup: Awaited<ReturnType<typeof adminSetup>>, item: Record<string, unknown>) =>
    setup.call('POST', '/v1/admin/catalog', {
      items: [{ title: 'Latte', price: { amount: '4', currency: 'USD' }, ...item }],
      dryRun: true,
    });

  it("a client's field names never lift the free-attr cap, schema loaded or not", async () => {
    const attrs = [...free(30), { name: 'extra', value: 'x' }];
    const loaded = await adminSetup({ schema });
    expect(
      (await post(loaded, { d: 'latte', attrs, fieldNames: ['extra', 'allergens'] })).body.error,
    ).toBe('invalid_items');
    const unloaded = await adminSetup();
    expect((await post(unloaded, { d: 'latte', attrs, fieldNames: ['extra'] })).body.error).toBe(
      'invalid_items',
    );
  });

  it('preserved attrs must be in the listing the server serves, whatever source the client names', async () => {
    const store = syntheticStore();
    const served = [listing(store, 'latte', [...free(29), { name: 'kept', value: 'old' }])];
    const setup = await adminSetup({ served });
    const forged = await post(setup, {
      d: 'latte',
      attrs: free(29),
      preservedAttrs: [{ name: 'made-up', value: 'x' }],
      preservedSource: [{ name: 'made-up', value: 'x' }],
    });
    expect(forged.body.error).toBe('invalid_items');
    const genuine = await post(setup, {
      d: 'latte',
      attrs: free(29),
      preservedAttrs: [{ name: 'kept', value: 'old' }],
      preservedSource: [],
    });
    expect(genuine.body.error).not.toBe('invalid_items');
    // A new product has no listing to preserve from.
    const fresh = await post(setup, {
      d: 'new-one',
      attrs: free(1),
      preservedAttrs: [{ name: 'kept', value: 'old' }],
      preservedSource: [{ name: 'kept', value: 'old' }],
    });
    expect(fresh.body.error).toBe('invalid_items');
  });

  it('a product the loaded catalog does not hold (hidden) is checked against the relay', async () => {
    const setup = await adminSetup();
    setup.relay.events.push(
      listing(setup.store, 'secret', [{ name: 'kept', value: 'old' }], 'hidden'),
    );
    const genuine = await post(setup, {
      d: 'secret',
      attrs: [],
      preservedAttrs: [{ name: 'kept', value: 'old' }],
    });
    expect(genuine.body.error).not.toBe('invalid_items');
    const forged = await post(setup, {
      d: 'secret',
      attrs: [],
      preservedAttrs: [{ name: 'kept', value: 'new' }],
      preservedSource: [{ name: 'kept', value: 'new' }],
    });
    expect(forged.body.error).toBe('invalid_items');
  });

  it("only the writer's own values are checked against the schema, never the preserved copy", async () => {
    const store = syntheticStore();
    const served = [listing(store, 'latte', [{ name: 'allergens', value: 'soy' }])];
    const setup = await adminSetup({ schema, served });
    // The store's own events (its key authorization), so the dry run reaches its diff.
    setup.relay.events.push(...setup.store.events);
    // A value the schema no longer has, preserved verbatim from the listing: already the relay's.
    const preserved = await post(setup, {
      d: 'latte',
      attrs: [],
      preservedAttrs: [{ name: 'allergens', value: 'soy' }],
    });
    expect(preserved.status).toBe(200);
    expect(preserved.body).toHaveProperty('diff');
    const written = await post(setup, {
      d: 'latte',
      attrs: [{ name: 'allergens', value: 'soy' }],
    });
    expect(written).toEqual({
      status: 400,
      body: {
        error: 'invalid_values',
        problems: ['latte: Allergens (allergens): "soy" is not one of milk, nuts'],
      },
    });
  });

  it("two hidden products: each one's preserved source is its own listing", async () => {
    const setup = await adminSetup();
    setup.relay.events.push(
      ...setup.store.events,
      listing(setup.store, 'first', [{ name: 'kept', value: 'one' }], 'hidden'),
      listing(setup.store, 'second', [{ name: 'kept', value: 'two' }], 'hidden'),
    );
    const both = await setup.call('POST', '/v1/admin/catalog', {
      items: [
        {
          d: 'first',
          title: 'First',
          price: { amount: '4', currency: 'USD' },
          attrs: [],
          preservedAttrs: [{ name: 'kept', value: 'one' }],
        },
        {
          d: 'second',
          title: 'Second',
          price: { amount: '4', currency: 'USD' },
          attrs: [],
          preservedAttrs: [{ name: 'kept', value: 'two' }],
        },
      ],
      dryRun: true,
    });
    expect(both.status).toBe(200);
    // The other product's value is not in this one's listing.
    const crossed = await post(setup, {
      d: 'second',
      attrs: [],
      preservedAttrs: [{ name: 'kept', value: 'one' }],
    });
    expect(crossed.body.error).toBe('invalid_items');
  });

  it('a relay that cannot be read for a preserved source answers 503, never an empty source', async () => {
    const setup = await adminSetup();
    setup.relay.events.push(
      listing(setup.store, 'secret', [{ name: 'kept', value: 'old' }], 'hidden'),
    );
    setup.relay.query = async () => {
      throw new Error('relay down');
    };
    expect(
      await post(setup, {
        d: 'secret',
        attrs: [],
        preservedAttrs: [{ name: 'kept', value: 'old' }],
      }),
    ).toEqual({ status: 503, body: { error: 'not_ready' } });
  });
});

describe('PUT /v1/admin/schema against the current schema (F5, F6)', () => {
  const put = (setup: Awaited<ReturnType<typeof adminSetup>>, fields: unknown[]) =>
    setup.call('PUT', '/v1/admin/schema', { schema: { fields } });
  const fieldOf = (event: NostrEvent | undefined) =>
    event === undefined ? undefined : parseFieldSchema(event)?.fields[0];

  it('retires a value the new schema drops, and refuses to bring a retired id back', async () => {
    const setup = await adminSetup();
    expect((await put(setup, [ALLERGENS])).status).toBe(200);
    const dropped = await put(setup, [{ ...ALLERGENS, values: [{ id: 'milk', label: 'Milk' }] }]);
    expect(dropped.status).toBe(200);
    const second = fieldOf(setup.relay.published[1]);
    expect(second?.values.map((value) => value.id)).toEqual(['milk']);
    expect(second?.retired).toEqual(['nuts']);
    // `nuts` again, now as something else: refused.
    const reused = await put(setup, [
      { ...ALLERGENS, values: [...ALLERGENS.values.slice(0, 1), { id: 'nuts', label: 'Nutmeg' }] },
    ]);
    expect(reused).toEqual({
      status: 400,
      body: {
        error: 'bad_schema',
        issues: [
          {
            code: 'custom',
            path: ['fields'],
            message: 'allergens: retired value ids stay retired, never used again: nuts',
          },
        ],
      },
    });
    expect(setup.relay.published).toHaveLength(2);
    // Kept retired, it saves; a deleted field takes nothing along.
    expect(
      (await put(setup, [{ ...ALLERGENS, values: [ALLERGENS.values[0]], retired: ['nuts'] }]))
        .status,
    ).toBe(200);
    expect((await put(setup, [])).status).toBe(200);
  });

  it('reads the current schema from the stored last valid one when the relay has none', async () => {
    const setup = await adminSetup();
    const accepted = finalizeEvent(
      { ...buildFieldSchemaEvent({ fields: [ALLERGENS] }), created_at: NOW },
      setup.store.catalogSecret,
    );
    await setup.storefront.recordSchema(setup.store.owner, setup.store.catalogKey, {
      schema: effectiveFieldSchema(undefined),
      hash: 'h',
      accepted,
      newStrictNames: [],
    });
    expect((await put(setup, [{ ...ALLERGENS, values: [ALLERGENS.values[1]] }])).status).toBe(200);
    const [event] = setup.relay.published;
    expect(fieldOf(event)?.retired).toEqual(['milk']);
    // Saved in the second the stored one was: dated after it, so it is never read as older.
    expect(event?.created_at).toBe(NOW + 1);
  });

  it('two saves in the same second: the second is dated after the first', async () => {
    const setup = await adminSetup();
    await put(setup, [ALLERGENS]);
    await put(setup, [{ ...ALLERGENS, label: 'Allergy' }]);
    expect(setup.relay.published.map((event) => event.created_at)).toEqual([NOW, NOW + 1]);
  });

  it('two saves at once of one store: the second is refused as busy, never queued (round 3 F3)', async () => {
    const transactions: string[][] = [];
    const setup = await adminSetup({ storefrontDb: (db) => recordingDb(db, transactions) });
    const [first, second] = await Promise.all([
      put(setup, [ALLERGENS]),
      put(setup, [{ ...ALLERGENS, label: 'Allergy' }]),
    ]);
    expect([first.status, second.status]).toEqual([200, 409]);
    expect(second.body).toEqual({ error: 'schema_busy' });
    expect(setup.relay.published.map((event) => event.created_at)).toEqual([NOW]);
    // Only the store write runs in a transaction, under the store's own lock, never waiting.
    const owner = setup.store.owner;
    expect(transactions).toHaveLength(1);
    expect(transactions[0]?.[0]).toBe(
      `select pg_try_advisory_xact_lock($1, $2) as locked ${JSON.stringify([SCHEMA_LOCK_CLASS, schemaLockKey(owner)])}`,
    );
  });

  it('retired ids: at most the cap, a duplicate counted and published once', async () => {
    const setup = await adminSetup();
    const ids = Array.from({ length: LIMITS.MAX_RETIRED_VALUES - 1 }, (_, index) => `r${index}`);
    const size = (values: string[], retired: string[]) => ({
      name: 'size',
      label: 'Size',
      type: 'enum',
      values: values.map((id) => ({ id, label: id })),
      retired,
    });
    expect((await put(setup, [size(['a', 'b'], ids)])).status).toBe(200);
    // Dropping `a` (named twice among the retired ids) makes exactly the cap: saved, once each.
    const atCap = await put(setup, [size(['b'], [...ids, ids[0] ?? ''])]);
    expect(atCap.status).toBe(200);
    const retired = fieldOf(setup.relay.published[1])?.retired ?? [];
    expect(retired).toHaveLength(LIMITS.MAX_RETIRED_VALUES);
    expect(new Set(retired).size).toBe(retired.length);
    // One more past the cap: refused.
    expect(await put(setup, [size(['c'], [...ids, 'a'])])).toEqual({
      status: 400,
      body: {
        error: 'bad_schema',
        issues: [
          {
            code: 'custom',
            path: ['fields'],
            message: `size: at most ${LIMITS.MAX_RETIRED_VALUES} retired value ids`,
          },
        ],
      },
    });
  });

  it('a schema deleted in the future of the clock is outdated by the next save', async () => {
    const setup = await adminSetup();
    setup.relay.events.push(
      finalizeEvent(
        {
          kind: 5,
          created_at: NOW + 5,
          tags: [['a', schemaAddress(setup.store.catalogKey)]],
          content: '',
        },
        setup.store.catalogSecret,
      ),
    );
    await put(setup, [ALLERGENS]);
    const [event] = setup.relay.published;
    expect(event?.created_at).toBe(NOW + 6);
    expect(event?.kind).toBe(KIND_FIELD_SCHEMA);
    expect(event?.tags).toContainEqual(['d', FIELD_SCHEMA_D_TAG]);
  });
});

describe('slug changes and holds (F7)', () => {
  it('an operator rename and the idle sweep do not count against the merchant caps', async () => {
    const setup = await stores(1);
    const owner = ownerOf(setup);
    await setup.storefront.setSlug(owner, 'by-operator', NOW, { limited: false });
    const at = NOW + SLUG_IDLE_SECS + 1;
    expect(await setup.storefront.sweep(at)).toEqual([owner]);
    expect(await changesOf(setup, owner)).toBe(0);
    // An operator rename the same day and month as three of the merchant's: those three pass.
    const day = Math.floor(at / DAY) * DAY + DAY;
    await setup.storefront.setSlug(owner, 'by-operator-2', day, { limited: false });
    for (const [index, slug] of ['m-1', 'm-2', 'm-3'].entries()) {
      expect(
        await setup.storefront.setSlug(owner, slug, day + 1 + index, { limited: true }),
      ).toMatchObject({ ok: true });
    }
    expect(await setup.storefront.setSlug(owner, 'm-4', day + 4, { limited: true })).toEqual({
      ok: false,
      reason: 'daily_limit',
    });
    expect(await changesOf(setup, owner)).toBe(3);
  });

  it('the sweep drops slug changes older than the longest window they count in', async () => {
    const setup = await stores(1);
    const owner = ownerOf(setup);
    const at = NOW + 100 * DAY;
    await setup.db.query(
      `insert into slug_changes (owner, kind, changed_at)
       values ($1, 'rename', $2), ($1, 'rename', $3)`,
      [owner, at - 40 * DAY, at - 40 * DAY + 1],
    );
    await setup.storefront.sweep(at);
    expect(
      await column<number>(setup.db, 'select min(changed_at) as value from slug_changes', []),
    ).toBe(at - 40 * DAY + 1);
    expect(await changesOf(setup, owner)).toBe(1);
  });

  it('a held slug taken back keeps its first set time, so it is held again, not freed', async () => {
    const setup = await stores(2);
    const owner = ownerOf(setup);
    const { storefront } = setup;
    await storefront.setSlug(owner, 'old-name', NOW, { limited: false });
    await storefront.setSlug(owner, 'new-name', NOW + SLUG_MIN_LIVE_SECS, { limited: false });
    const back = NOW + SLUG_MIN_LIVE_SECS + DAY;
    await storefront.setSlug(owner, 'old-name', back, { limited: false });
    expect((await storefront.slugState(owner, back)).setAt).toBe(NOW);
    const again = back + DAY;
    await storefront.setSlug(owner, 'third-name', again, { limited: false });
    expect(await storefront.lookupSlug('old-name', again)).toEqual({
      state: 'moved',
      owner,
      to: 'third-name',
    });
    expect(
      await storefront.setSlug(ownerOf(setup, 1), 'old-name', again, { limited: false }),
    ).toEqual({ ok: false, reason: 'held' });
  });
});

describe('/q/<id> counts scans only (F8)', () => {
  it('a HEAD is answered like a GET but neither counted nor a sign of life', async () => {
    const setup = await stores(1);
    const owner = ownerOf(setup);
    const created = await setup.storefront.createQrCode(owner, 'Door', 3, NOW);
    const id = typeof created === 'object' ? created.id : '';
    await setup.storefront.setSlug(owner, 'cafe', NOW, { limited: false });
    const touches: string[] = [];
    const route = createQrRoute({
      activeQrCode: (code) => setup.storefront.activeQrCode(code),
      store: (store) => setup.state.store(store),
      configFor: () =>
        ({
          origins: [ORIGIN],
          storefront: { handoff: 'link', languages: [], listTotal: true },
        }) as unknown as StoreConfig,
      verifiedOrigins: async () => [],
      recordOpen: (store, code, ipHash, now) =>
        setup.storefront.recordQrOpen(store, code, ipHash, now),
      touch: async (store) => {
        touches.push(store);
      },
      secretKey: generateSecretKey(),
      now: () => NOW,
    });
    const open = async (method: string) =>
      route({ request: new Request(`http://internal/q/${id}`, { method }), clientAddress: '::1' });
    const head = await open('HEAD');
    expect(head?.status).toBe(302);
    expect(head?.headers.get('location')).toBe(`${STOREFRONT_ORIGIN}/s/cafe?askr_src=${id}`);
    expect(touches).toEqual([]);
    expect((await setup.storefront.qrCodes(owner, NOW - 60))[0]?.opens).toBe(0);
    expect((await open('GET'))?.status).toBe(302);
    expect(touches).toEqual([owner]);
    expect((await setup.storefront.qrCodes(owner, NOW - 60))[0]?.opens).toBe(1);
  });
});

describe('storefront state edges', () => {
  it('a slug live 30 days to the second is held; one second short, freed', async () => {
    const setup = await stores(1);
    const owner = ownerOf(setup);
    const { storefront } = setup;
    await storefront.setSlug(owner, 'held-one', NOW, { limited: false });
    await storefront.setSlug(owner, 'freed-one', NOW + SLUG_MIN_LIVE_SECS, { limited: false });
    const set = NOW + SLUG_MIN_LIVE_SECS;
    await storefront.setSlug(owner, 'last-one', set + SLUG_MIN_LIVE_SECS - 1, { limited: false });
    const held = (await storefront.slugState(owner, set + SLUG_MIN_LIVE_SECS)).held;
    expect(held.map((entry) => entry.slug)).toEqual(['held-one']);
  });

  it('quarantine lasts to a year after the release of the slug it holds', async () => {
    const setup = await stores(1);
    const owner = ownerOf(setup);
    const names = ['one', 'two', 'three', 'four', 'five'];
    for (const [index, name] of names.entries()) {
      await setup.storefront.setSlug(owner, name, NOW + index * SLUG_MIN_LIVE_SECS, {
        limited: false,
      });
    }
    const [oldest] = (await setup.storefront.slugState(owner, NOW + 5 * SLUG_MIN_LIVE_SECS)).held;
    expect(oldest).toEqual({
      slug: 'one',
      releasedAt: NOW + SLUG_MIN_LIVE_SECS,
      quarantinedUntil: NOW + SLUG_MIN_LIVE_SECS + SLUG_HOLD_SECS,
    });
  });

  it('a hold past its year answers nothing, swept or not', async () => {
    const setup = await stores(1);
    const owner = ownerOf(setup);
    await setup.storefront.setSlug(owner, 'gone', NOW, { limited: false });
    const released = NOW + SLUG_MIN_LIVE_SECS;
    await setup.storefront.setSlug(owner, 'here', released, { limited: false });
    expect(await setup.storefront.lookupSlug('gone', released + SLUG_HOLD_SECS - 1)).toEqual({
      state: 'moved',
      owner,
      to: 'here',
    });
    expect(await setup.storefront.lookupSlug('gone', released + SLUG_HOLD_SECS)).toBeUndefined();
  });

  it('a touch needs a slug', async () => {
    const setup = await stores(1);
    const owner = ownerOf(setup);
    await setup.storefront.touchStorefront(owner, NOW);
    expect(
      await column<number | null>(
        setup.db,
        'select storefront_active_at as value from stores where owner = $1',
        [owner],
      ),
    ).toBeNull();
  });

  it('the sweep drops QR open dedupe and QR ask counters before yesterday', async () => {
    const setup = await stores(1);
    const owner = ownerOf(setup);
    const created = await setup.storefront.createQrCode(owner, 'Door', 3, NOW);
    const id = typeof created === 'object' ? created.id : '';
    const today = Math.floor(NOW / DAY);
    for (const day of [today - 2, today - 1, today]) {
      await setup.db.query(
        'insert into qr_code_open_ips (qr_code_id, day, ip_hash) values ($1, $2, $3)',
        [id, day, 'ip'],
      );
      await setup.db.query(
        'insert into ip_store_days (client, owner, day, asks) values ($1, $2, $3, 1)',
        ['client', owner, day],
      );
    }
    await setup.storefront.sweep(NOW);
    const days = async (table: string) =>
      (await setup.db.query<{ day: number }>(`select day from ${table} order by day`)).map(
        (row) => row.day,
      );
    expect(await days('qr_code_open_ips')).toEqual([today - 1, today]);
    expect(await days('ip_store_days')).toEqual([today - 1, today]);
  });

  it('archiving an archived code keeps when it was first archived', async () => {
    const setup = await stores(1);
    const owner = ownerOf(setup);
    const created = await setup.storefront.createQrCode(owner, 'Door', 3, NOW);
    const id = typeof created === 'object' ? created.id : '';
    await setup.storefront.setQrCodeArchived(owner, id, true, 3, NOW);
    await setup.storefront.setQrCodeArchived(owner, id, true, 3, NOW + 100);
    expect((await setup.storefront.qrCodes(owner, NOW))[0]?.archivedAt).toBe(NOW);
  });

  it('a proof checked out again starts its failure count over', async () => {
    const setup = await stores(1);
    const owner = ownerOf(setup);
    const { storefront } = setup;
    await storefront.markVerified(owner, ORIGIN, NOW);
    await storefront.recordRecheck(owner, ORIGIN, 'unreadable', NOW + 1);
    await storefront.recordRecheck(owner, ORIGIN, 'unreadable', NOW + 2);
    await storefront.markVerified(owner, ORIGIN, NOW + 3);
    await storefront.recordRecheck(owner, ORIGIN, 'unreadable', NOW + 4);
    expect(await storefront.verifiedOrigins(owner)).toEqual([ORIGIN]);
    expect(
      await column<number>(
        setup.db,
        'select failures as value from verified_origins where owner = $1',
        [owner],
      ),
    ).toBe(1);
  });
});

describe('operator storefront commands (notify, limits, media)', () => {
  it('notifies the server after a rename, a takedown, a restore and a release', async () => {
    const setup = await stores(1);
    const owner = ownerOf(setup);
    const notify = vi.spyOn(setup.directory, 'notifyStoresChanged');
    const deps = { directory: setup.directory, storefront: setup.storefront, now: () => NOW };
    const npub = nip19.npubEncode(owner);
    await runCli(['storefront', 'rename', npub, 'roma'], deps);
    expect(notify).toHaveBeenCalledTimes(1);
    await runCli(['storefront', 'takedown', npub], deps);
    await runCli(['storefront', 'restore', npub], deps);
    expect(notify).toHaveBeenCalledTimes(3);
    await runCli(['storefront', 'release', 'roma'], deps);
    expect(notify.mock.calls).toEqual([[owner], [owner], [owner], [owner]]);
  });

  it('operator renames are not limited per day', async () => {
    const setup = await stores(1);
    const owner = ownerOf(setup);
    const deps = { directory: setup.directory, storefront: setup.storefront, now: () => NOW };
    const npub = nip19.npubEncode(owner);
    for (const slug of ['r-1', 'r-2', 'r-3', 'r-4', 'r-5']) {
      expect(await runCli(['storefront', 'rename', npub, slug], deps)).toContain(`/s/${slug}`);
    }
  });

  it('tier set --media-mb is stored in bytes', async () => {
    const setup = await stores(0);
    const deps = { directory: setup.directory, storefront: setup.storefront };
    await runCli(
      [
        'tier',
        'set',
        'custom',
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
        '--media-mb',
        '3',
      ],
      deps,
    );
    expect((await setup.storefront.tierLimits('custom'))?.mediaBytes).toBe(3 * 1024 * 1024);
  });
});
