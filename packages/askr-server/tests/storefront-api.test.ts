import {
  type FieldSchemaInput,
  KIND_CONFIG,
  STOREFRONT_ORIGIN,
  buildCatalogItemEvent,
  buildConfigEvent,
  buildFieldSchemaEvent,
} from '@elisym/askr';
import type { StoreCatalog } from '@elisym/askr-agent';
import { nip19 } from 'nostr-tools';
import type { NostrEvent } from 'nostr-tools';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli';
import { createGateway } from '../src/gateway/gateway';
import { STOREFRONT_PAGE_BYTES, createStorefrontApi } from '../src/gateway/storefront';
import { REPORT_KEEP_SECS, StorefrontDirectory } from '../src/state/storefront';
import { CatalogLoader } from '../src/worker/catalog-loader';
import { FakePool } from './fake-pool';
import {
  NOW,
  ORIGIN,
  type SyntheticStore,
  stateWith,
  storeRecord,
  syntheticStore,
} from './fixtures';

const RELAY = 'wss://relay.test';

const SCHEMA: FieldSchemaInput = {
  fields: [
    {
      name: 'allergens',
      label: 'Allergens',
      type: 'multi-enum',
      strict: true,
      values: [{ id: 'nuts', label: 'Nuts' }],
    },
    { name: 'spicy', label: 'Spicy', type: 'bool', onCard: true },
    { name: 'origin', label: 'Origin', type: 'text' },
  ],
};

function storefrontConfig(store: SyntheticStore, storefront: boolean): NostrEvent {
  return finalizeEvent(
    buildConfigEvent(
      {
        assistant: store.assistant,
        origins: storefront ? [] : [ORIGIN],
        name: 'Cafe Roma',
        language: 'en',
        currency: 'USD',
        source: { kind: 'catalog' },
        catalogKey: store.catalogKey,
        ...(storefront
          ? {
              storefront: {
                handoff: 'list',
                languages: ['de'],
                strictNote: 'Ask the staff.',
                logo: 'a'.repeat(64),
              },
            }
          : {}),
        createdAt: NOW - 90,
      },
      store.ownerSecret,
    ),
    store.ownerSecret,
  );
}

function dish(
  store: SyntheticStore,
  d: string,
  extra: Partial<Parameters<typeof buildCatalogItemEvent>[0]> = {},
): NostrEvent {
  return finalizeEvent(
    buildCatalogItemEvent({
      d,
      title: `Dish ${d}`,
      description: `About ${d}.`,
      price: { amount: '9.50', currency: 'USD' },
      fieldNames: ['allergens', 'spicy', 'origin'],
      createdAt: NOW - 40,
      ...extra,
    }),
    store.catalogSecret,
  );
}

const loaders: CatalogLoader[] = [];
afterEach(() => {
  for (const loader of loaders.splice(0)) {
    loader.stop();
  }
});

async function setup(
  input: {
    dishes?: (store: SyntheticStore) => NostrEvent[];
    storefront?: boolean;
    status?: 'active' | 'suspended';
  } = {},
) {
  const store = syntheticStore();
  const seeded = await stateWith([storeRecord(store, input.status ?? 'active')]);
  const directory = new StorefrontDirectory(seeded.db);
  await directory.setSlug(store.owner, 'cafe-roma', NOW, { limited: false });
  const events = [
    ...store.events.filter((event) => event.kind !== KIND_CONFIG && event.kind !== 30402),
    storefrontConfig(store, input.storefront ?? true),
    finalizeEvent({ ...buildFieldSchemaEvent(SCHEMA), created_at: NOW - 30 }, store.catalogSecret),
    ...(input.dishes?.(store) ?? [
      dish(store, 'soup', { attrs: [{ name: 'spicy', value: 'yes' }] }),
      dish(store, 'google:h1', {
        attrs: [
          { name: 'allergens', value: 'none' },
          { name: 'origin', value: 'Italy' },
        ],
        images: ['https://cdn.example.com/h1.jpg'],
      }),
    ]),
  ];
  const pool = new FakePool();
  for (const event of events) {
    pool.relay(RELAY).accept(event);
  }
  const record = await seeded.state.store(store.owner);
  if (record === undefined) {
    throw new Error('no store');
  }
  const loader = new CatalogLoader({
    relayUrl: RELAY,
    pool,
    leased: () => [record],
    now: () => NOW,
    log: () => undefined,
    side: {
      storedSchema: (owner) => directory.storedSchema(owner),
      recordSchema: (owner, key, reading) => directory.recordSchema(owner, key, reading),
    },
  });
  loaders.push(loader);
  loader.start();
  await loader.settled();
  const catalogs = new Map<string, StoreCatalog>(loader.catalogs);
  const api = createStorefrontApi({
    lookupSlug: (slug, now) => directory.lookupSlug(slug, now),
    store: (owner) => seeded.state.store(owner),
    catalogFor: (owner) => catalogs.get(owner),
    sideFor: (owner) => loader.sides.get(owner),
    isUnservable: () => false,
    report: (owner, reason, ipHash, now) => directory.report(owner, reason, ipHash, now),
    languagesFor: async () => ['de'],
    mediaUrl: async (_owner, sha256) => `https://media.askr.test/abcdefghijkl/${sha256}.webp`,
    secretKey: generateSecretKey(),
    now: () => NOW,
  });
  const get = async (path: string, ip = '203.0.113.9') => {
    const response = await api({
      request: new Request(`http://internal${path}`),
      clientAddress: ip,
    });
    if (response === undefined) {
      throw new Error('not a storefront path');
    }
    return response;
  };
  return { store, seeded, directory, loader, catalogs, api, get };
}

describe('GET /v1/storefront/<slug> (2.5)', () => {
  it('answers the header, the effective schema and card fields, readable by the storefront only', async () => {
    const { get, store } = await setup();
    const response = await get('/v1/storefront/cafe-roma');
    expect(response.status).toBe(200);
    expect(response.headers.get('access-control-allow-origin')).toBe(STOREFRONT_ORIGIN);
    expect(response.headers.get('cache-control')).toBe('public, max-age=60');
    const body = (await response.json()) as {
      store: Record<string, unknown>;
      schema: { fields: { name: string }[] };
      items: { d: string; fields: { name: string; state: string }[]; image?: string }[];
      total: number;
      cursor: string | null;
    };
    expect(body.store).toMatchObject({
      name: 'Cafe Roma',
      languages: ['en', 'de'],
      handoff: 'list',
      strictNote: 'Ask the staff.',
      listTotal: true,
      logo: `https://media.askr.test/abcdefghijkl/${'a'.repeat(64)}.webp`,
      branding: true,
      owner: store.owner,
      assistant: store.assistant,
    });
    expect(body.schema.fields.map((field) => field.name)).toEqual(['allergens', 'spicy', 'origin']);
    expect(body.total).toBe(2);
    expect(body.cursor).toBeNull();
    const byD = new Map(body.items.map((item) => [item.d, item]));
    // Strict fields always, unknown written out; onCard ones with data; other fields not on cards.
    expect(byD.get('soup')?.fields.map((field) => [field.name, field.state])).toEqual([
      ['allergens', 'unknown'],
      ['spicy', 'values'],
    ]);
    expect(byD.get('google:h1')?.fields.map((field) => [field.name, field.state])).toEqual([
      ['allergens', 'none'],
    ]);
    expect(byD.get('google:h1')?.image).toBe('https://cdn.example.com/h1.jpg');
  });

  it('pages by 200 items with a cursor, and cuts a page at its byte cap', async () => {
    const many = await setup({
      dishes: (store) =>
        Array.from({ length: 205 }, (_unused, index) =>
          dish(store, `d-${String(index).padStart(3, '0')}`),
        ),
    });
    const first = (await (await many.get('/v1/storefront/cafe-roma')).json()) as {
      items: { d: string }[];
      cursor: string | null;
    };
    expect(first.items).toHaveLength(200);
    expect(first.cursor).toBe('d-199');
    const second = (await (
      await many.get(`/v1/storefront/cafe-roma?cursor=${first.cursor}`)
    ).json()) as { items: { d: string }[]; cursor: string | null };
    expect(second.items.map((item) => item.d)).toEqual([
      'd-200',
      'd-201',
      'd-202',
      'd-203',
      'd-204',
    ]);
    expect(second.cursor).toBeNull();

    // About 2 KB a card (two-byte letters, a long image URL): 200 of them pass the byte cap.
    const heavy = await setup({
      dishes: (store) =>
        Array.from({ length: 200 }, (_unused, index) =>
          dish(store, `h-${String(index).padStart(3, '0')}`, {
            title: 'ж'.repeat(100),
            summary: 'ж'.repeat(300),
            images: [`https://cdn.example.com/${'x'.repeat(950)}/${index}.jpg`],
          }),
        ),
    });
    const response = await heavy.get('/v1/storefront/cafe-roma');
    const text = await response.text();
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(STOREFRONT_PAGE_BYTES);
    const page = JSON.parse(text) as { items: { d: string }[]; cursor: string | null };
    expect(page.items.length).toBeLessThan(200);
    expect(page.cursor).toBe(page.items.at(-1)?.d);
  });

  it('pages in d order however the catalog was loaded, every product once', async () => {
    // Loaded newest-first and shuffled: the cursor is a d, so pages must follow d order.
    const order = Array.from({ length: 205 }, (_unused, index) => (index * 37) % 205);
    const shuffled = await setup({
      dishes: (store) => order.map((index) => dish(store, `d-${String(index).padStart(3, '0')}`)),
    });
    const seen: string[] = [];
    let cursor: string | null = '';
    while (cursor !== null) {
      const page = (await (
        await shuffled.get(`/v1/storefront/cafe-roma${cursor === '' ? '' : `?cursor=${cursor}`}`)
      ).json()) as { items: { d: string }[]; cursor: string | null };
      seen.push(...page.items.map((item) => item.d));
      cursor = page.cursor;
    }
    expect(seen).toHaveLength(205);
    expect(seen).toEqual([...seen].sort());
    expect(new Set(seen).size).toBe(205);
  });

  it('says why a slug shows nothing: unknown, moved, taken down, suspended, turned off, loading', async () => {
    const { get, directory, store, seeded, catalogs } = await setup();
    expect((await get('/v1/storefront/nobody')).status).toBe(404);
    await directory.setTakedown(store.owner, true, NOW);
    expect(await (await get('/v1/storefront/cafe-roma')).json()).toEqual({
      unavailable: true,
      reason: 'taken_down',
    });
    await directory.setTakedown(store.owner, false, NOW);
    catalogs.clear();
    expect((await get('/v1/storefront/cafe-roma')).status).toBe(503);
    await seeded.db.query("update stores set status = 'suspended' where owner = $1", [store.owner]);
    expect(await (await get('/v1/storefront/cafe-roma')).json()).toEqual({
      unavailable: true,
      reason: 'inactive',
    });

    const off = await setup({ storefront: false });
    expect(await (await off.get('/v1/storefront/cafe-roma')).json()).toEqual({
      unavailable: true,
      reason: 'disabled',
    });

    const moved = await setup();
    await moved.directory.setSlug(moved.store.owner, 'roma-new', NOW + 31 * 86_400, {
      limited: false,
    });
    const answer = await moved.api({
      request: new Request('http://internal/v1/storefront/cafe-roma'),
      clientAddress: '203.0.113.9',
    });
    // Looked up at the test clock (NOW): the rename is dated later, so the old slug was live 30 days.
    expect(answer?.status).toBe(200);
    expect(await answer?.json()).toEqual({ moved: 'roma-new' });
  });

  it('serves one product by its encoded d, with every field it has and every strict one', async () => {
    const { get } = await setup();
    const response = await get(`/v1/storefront/cafe-roma/p/${encodeURIComponent('google:h1')}`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      product: { d: string; description: string; fields: { name: string; labels: string[] }[] };
    };
    expect(body.product.d).toBe('google:h1');
    expect(body.product.description).toBe('About google:h1.');
    expect(body.product.fields.map((field) => field.name)).toEqual(['allergens', 'origin']);
    expect((await get('/v1/storefront/cafe-roma/p/nothing')).status).toBe(404);
    expect((await get('/v1/storefront/cafe-roma/p/%E0%A4%A')).status).toBe(404);
  });

  it('limits requests per IP', async () => {
    const { get } = await setup();
    for (let index = 0; index < 120; index += 1) {
      await get('/v1/storefront/nobody');
    }
    expect((await get('/v1/storefront/nobody')).status).toBe(429);
    expect((await get('/v1/storefront/nobody', '198.51.100.7')).status).toBe(404);
  });
});

describe('POST /v1/storefront/<slug>/report (2.6)', () => {
  it('stores a reason and an IP hash, limited per IP; the operator lists them', async () => {
    const { api, directory, seeded, store } = await setup();
    const report = (reason: unknown, ip = '203.0.113.9') =>
      api({
        request: new Request('http://internal/v1/storefront/cafe-roma/report', {
          method: 'POST',
          body: JSON.stringify({ reason }),
        }),
        clientAddress: ip,
      });
    expect((await report('nonsense'))?.status).toBe(400);
    for (let index = 0; index < 5; index += 1) {
      expect((await report('scam'))?.status).toBe(204);
    }
    expect((await report('scam'))?.status).toBe(429);
    expect((await report('illegal', '198.51.100.7'))?.status).toBe(204);
    const listed = await runCli(['storefront', 'reports'], {
      directory: seeded.directory,
      storefront: directory,
      now: () => NOW,
    });
    expect(listed).toBe(
      `${nip19.npubEncode(store.owner)} 6 reports from 2 addresses: illegal, scam`,
    );
    const rows = await seeded.db.query<{ ip_hash: string }>(
      'select ip_hash from storefront_reports',
    );
    expect(rows.every((row) => /^[0-9a-f]{32}$/.test(row.ip_hash))).toBe(true);
    // Kept 90 days, then gone.
    await directory.sweep(NOW + REPORT_KEEP_SECS - 1);
    expect(await seeded.db.query('select 1 from storefront_reports')).toHaveLength(6);
    await directory.sweep(NOW + REPORT_KEEP_SECS);
    expect(await seeded.db.query('select 1 from storefront_reports')).toEqual([]);
  });
});

describe('the gateway and the storefront origin (M5, 2.3)', () => {
  async function session(gateway: ReturnType<typeof createGateway>, owner: string, origin: string) {
    const response = await gateway({
      request: new Request('http://internal/v1/session', {
        method: 'POST',
        headers: { origin },
        body: JSON.stringify({ store: owner, visitor: getPublicKey(generateSecretKey()) }),
      }),
      clientAddress: '203.0.113.9',
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }

  it('issues tickets to the storefront origin while the storefront is live, with its base', async () => {
    const { store, seeded, catalogs, directory } = await setup();
    let live = true;
    const gateway = createGateway({
      state: seeded.state,
      gatewaySecretKey: generateSecretKey(),
      configFor: (owner) => catalogs.get(owner)?.config,
      isUnservable: () => false,
      isListed: () => false,
      storefrontBaseFor: (owner) => (live ? catalogs.get(owner)?.storefrontBase : undefined),
      now: () => NOW,
    });
    const ok = await session(gateway, store.owner, STOREFRONT_ORIGIN);
    expect(ok.status).toBe(200);
    expect(ok.body.storefrontBase).toBe('https://askr.elisym.network/s/cafe-roma');
    // Another origin is still refused: the config lists none.
    expect((await session(gateway, store.owner, 'https://evil.example.com')).status).toBe(403);
    // A takedown counts at once, before the catalog reloads.
    await directory.setTakedown(store.owner, true, NOW);
    expect((await session(gateway, store.owner, STOREFRONT_ORIGIN)).status).toBe(403);
    await directory.setTakedown(store.owner, false, NOW);
    live = false;
    expect((await session(gateway, store.owner, STOREFRONT_ORIGIN)).status).toBe(403);
  });
});
