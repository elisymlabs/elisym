import {
  type EffectiveFieldSchema,
  type FieldSchemaInput,
  KIND_CONFIG,
  STOREFRONT_ORIGIN,
  type StoreConfig,
  buildCatalogItemEvent,
  buildConfigEvent,
  buildFieldSchemaEvent,
  unwrapChatMessage,
} from '@elisym/askr';
import type { StoreCatalog } from '@elisym/askr-agent';
import type { NostrEvent } from 'nostr-tools';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { afterEach, describe, expect, it } from 'vitest';
import { STOREFRONT_TAG } from '../src/constants';
import { createGateway } from '../src/gateway/gateway';
import { createQrRoute } from '../src/gateway/qr';
import { STOREFRONT_PRODUCT_BYTES, createStorefrontApi } from '../src/gateway/storefront';
import { passesWrapPreCheck } from '../src/relay/pool';
import { utcDay } from '../src/state/pg-state';
import { StorefrontDirectory } from '../src/state/storefront';
import type { StoreSide } from '../src/worker/catalog-loader';
import { CatalogLoader } from '../src/worker/catalog-loader';
import { Worker } from '../src/worker/worker';
import { FakePool } from './fake-pool';
import {
  HOLDER,
  NOW,
  ORIGIN,
  type SyntheticStore,
  askWrap,
  leaseEpoch,
  scriptedProvider,
  stateWith,
  storeRecord,
  syntheticStore,
} from './fixtures';

const RELAY = 'wss://relay.test';
const PRICE = { input: '1', cachedInput: '0.1', cacheWrite: '1.25', output: '5' };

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

function configEvent(store: SyntheticStore, origins: string[]): NostrEvent {
  return finalizeEvent(
    buildConfigEvent(
      {
        assistant: store.assistant,
        origins,
        name: 'Cafe Roma',
        language: 'en',
        currency: 'USD',
        source: { kind: 'catalog' },
        catalogKey: store.catalogKey,
        storefront: { handoff: 'list', languages: ['de'] },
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
  links: string[] = [],
): NostrEvent {
  const template = buildCatalogItemEvent({
    d,
    title: `Dish ${d}`,
    description: `About ${d}.`,
    price: { amount: '9.50', currency: 'USD' },
    fieldNames: ['allergens', 'spicy', 'origin'],
    createdAt: NOW - 40,
    ...extra,
  });
  template.tags.push(...links.map((link) => ['r', link]));
  return finalizeEvent(template, store.catalogSecret);
}

const loaders: CatalogLoader[] = [];
const running: Worker[] = [];
afterEach(() => {
  for (const loader of loaders.splice(0)) {
    loader.stop();
  }
  for (const worker of running.splice(0)) {
    worker.stop();
  }
});

type Lookup = (
  owner: string,
  lang: string,
  hashes: readonly string[],
) => Promise<Map<string, string>>;

async function storefrontSetup(input: {
  dishes: (store: SyntheticStore) => NostrEvent[];
  origins?: string[];
  lookup?: Lookup;
}) {
  const store = syntheticStore();
  const seeded = await stateWith([storeRecord(store)]);
  const directory = new StorefrontDirectory(seeded.db);
  await directory.setSlug(store.owner, 'cafe-roma', NOW, { limited: false });
  const events = [
    ...store.events.filter((event) => event.kind !== KIND_CONFIG && event.kind !== 30402),
    configEvent(store, input.origins ?? []),
    finalizeEvent({ ...buildFieldSchemaEvent(SCHEMA), created_at: NOW - 30 }, store.catalogSecret),
    ...input.dishes(store),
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
    ...(input.lookup === undefined ? {} : { lookup: input.lookup }),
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
  return { store, seeded, catalogs, api, get };
}

interface ProductBody {
  product: {
    title: string;
    description: string;
    fields: { name: string; state: string }[];
    links: string[];
    page?: string;
    truncated?: boolean;
  };
  store: { lang: string };
}

describe('storefront API gaps (2.2, 2.5, 2.6, 7)', () => {
  it('a product page keeps a strict field with no data and drops a plain one', async () => {
    const { get } = await storefrontSetup({
      dishes: (store) => [dish(store, 'soup', { attrs: [{ name: 'spicy', value: 'yes' }] })],
    });
    const body = (await (await get('/v1/storefront/cafe-roma/p/soup')).json()) as ProductBody;
    expect(body.product.fields.map((field) => [field.name, field.state])).toEqual([
      ['allergens', 'unknown'],
      ['spicy', 'values'],
    ]);
  });

  it('cuts a card summary to 300 code points, from the summary or the description', async () => {
    const { get } = await storefrontSetup({
      dishes: (store) => [
        dish(store, 'a-long-summary', { summary: '😀'.repeat(400) }),
        dish(store, 'b-long-description', { description: 'xy'.repeat(1000) }),
        dish(store, 'c-short', { summary: 'Short.' }),
      ],
    });
    const body = (await (await get('/v1/storefront/cafe-roma')).json()) as {
      items: { d: string; summary: string }[];
    };
    const summaries = new Map(body.items.map((item) => [item.d, item.summary]));
    expect(summaries.get('a-long-summary')).toBe('😀'.repeat(300));
    expect(summaries.get('b-long-description')).toBe('xy'.repeat(150));
    expect(summaries.get('c-short')).toBe('Short.');
  });

  it('cuts a product to 128 KiB, marking it truncated', async () => {
    const { get } = await storefrontSetup({
      dishes: (store) => [dish(store, 'huge', { description: '中'.repeat(60_000) })],
    });
    const body = (await (await get('/v1/storefront/cafe-roma/p/huge')).json()) as ProductBody;
    // The description is cut so the product, its `truncated` flag included, fits the cap.
    const bytes = Buffer.byteLength(JSON.stringify(body.product), 'utf8');
    expect(bytes).toBeLessThanOrEqual(STOREFRONT_PRODUCT_BYTES);
    expect(bytes).toBeGreaterThan(STOREFRONT_PRODUCT_BYTES - 16);
    expect(body.product.truncated).toBe(true);
    expect(body.product.description.startsWith('中'.repeat(1000))).toBe(true);
    const small = await storefrontSetup({ dishes: (store) => [dish(store, 'small')] });
    const smallBody = (await (
      await small.get('/v1/storefront/cafe-roma/p/small')
    ).json()) as ProductBody;
    expect(smallBody.product.truncated).toBeUndefined();
    expect(smallBody.product.description).toBe('About small.');
  });

  it('never translates into a language the plan does not give the store', async () => {
    const asked: string[] = [];
    const lookup: Lookup = async (_owner, lang, hashes) => {
      asked.push(lang);
      return new Map(hashes.map((hash) => [hash, `[${lang}]`]));
    };
    const { get } = await storefrontSetup({ dishes: (store) => [dish(store, 'soup')], lookup });
    const french = (await (
      await get('/v1/storefront/cafe-roma/p/soup?lang=fr')
    ).json()) as ProductBody;
    expect(french.product.title).toBe('Dish soup');
    expect(french.store.lang).toBe('en');
    const frenchPage = (await (await get('/v1/storefront/cafe-roma?lang=fr')).json()) as {
      store: { lang: string };
      items: { title: string }[];
    };
    expect(frenchPage.store.lang).toBe('en');
    expect(frenchPage.items[0]?.title).toBe('Dish soup');
    expect(asked).toEqual([]);
    const german = (await (
      await get('/v1/storefront/cafe-roma/p/soup?lang=de')
    ).json()) as ProductBody;
    expect(german.product.title).toBe('[de]');
    expect(german.store.lang).toBe('de');
    expect(asked).toEqual(['de']);
  });

  it('shows the merchant page, never the storefront itself, as the product page', async () => {
    const own = await storefrontSetup({
      dishes: (store) => [dish(store, 'soup', {}, [`${ORIGIN}/soup`])],
      origins: [ORIGIN],
    });
    const ownBody = (await (
      await own.get('/v1/storefront/cafe-roma/p/soup')
    ).json()) as ProductBody;
    expect(ownBody.product.page).toBe(`${ORIGIN}/soup`);
    const hosted = await storefrontSetup({ dishes: (store) => [dish(store, 'soup')] });
    const catalog = hosted.catalogs.get(hosted.store.owner);
    const item = catalog?.items.get('soup');
    // The catalog's own page link is the storefront: it is left out.
    expect(item === undefined ? undefined : catalog?.pageUrl(item)).toBe(
      `${STOREFRONT_ORIGIN}/s/cafe-roma/p/soup`,
    );
    const hostedBody = (await (
      await hosted.get('/v1/storefront/cafe-roma/p/soup')
    ).json()) as ProductBody;
    expect(hostedBody.product).not.toHaveProperty('page');
  });

  it('shows at most 5 product links', async () => {
    const links = Array.from(
      { length: 7 },
      (_unused, index) => `https://links.example.com/${index}`,
    );
    const { get } = await storefrontSetup({ dishes: (store) => [dish(store, 'soup', {}, links)] });
    const body = (await (await get('/v1/storefront/cafe-roma/p/soup')).json()) as ProductBody;
    expect(body.product.links).toEqual(links.slice(0, 5));
  });

  it('refuses a report body over 1 KiB, even valid JSON', async () => {
    const { api, seeded } = await storefrontSetup({ dishes: (store) => [dish(store, 'soup')] });
    const report = (body: string) =>
      api({
        request: new Request('http://internal/v1/storefront/cafe-roma/report', {
          method: 'POST',
          body,
        }),
        clientAddress: '203.0.113.9',
      });
    const padded = (length: number) => JSON.stringify({ reason: 'scam', pad: 'x'.repeat(length) });
    const fits = padded(990);
    expect(fits.length).toBeLessThanOrEqual(1024);
    expect((await report(fits))?.status).toBe(204);
    const over = padded(1010);
    expect(over.length).toBeGreaterThan(1024);
    expect((await report(over))?.status).toBe(400);
    expect(await seeded.db.query('select 1 from storefront_reports')).toHaveLength(1);
  });
});

async function qrSetup() {
  const store = syntheticStore();
  const seeded = await stateWith([storeRecord(store)]);
  const storefront = new StorefrontDirectory(seeded.db);
  const created = await storefront.createQrCode(store.owner, 'Table', 5, NOW);
  const id = typeof created === 'object' ? created.id : '';
  return { store, seeded, storefront, id };
}

function qrRoute(
  data: Awaited<ReturnType<typeof qrSetup>>,
  configFor: () => StoreConfig | undefined,
  verified: string[] = [],
) {
  const touches: string[] = [];
  const handler = createQrRoute({
    activeQrCode: (id) => data.storefront.activeQrCode(id),
    store: (owner) => data.seeded.state.store(owner),
    configFor,
    verifiedOrigins: async () => verified,
    recordOpen: (owner, id, ipHash, now) => data.storefront.recordQrOpen(owner, id, ipHash, now),
    touch: async (owner) => {
      touches.push(owner);
    },
    secretKey: generateSecretKey(),
    now: () => NOW,
  });
  const open = async (id: string, ip = '203.0.113.9') => {
    const response = await handler({
      request: new Request(`http://internal/q/${id}`),
      clientAddress: ip,
    });
    if (response === undefined) {
      throw new Error('not a QR path');
    }
    return response;
  };
  return { open, touches };
}

describe('GET /q/<id> gaps (3)', () => {
  it('a store with a slug but its storefront off never leads to the storefront page', async () => {
    const data = await qrSetup();
    await data.storefront.setSlug(data.store.owner, 'cafe', NOW, { limited: false });
    const off = { origins: [ORIGIN] } as unknown as StoreConfig;
    const toSite = qrRoute(data, () => off, [ORIGIN]);
    expect((await toSite.open(data.id)).headers.get('location')).toBe(
      `${ORIGIN}/?askr=open&askr_src=${data.id}`,
    );
    const nowhere = qrRoute(data, () => off);
    const page = await nowhere.open(data.id);
    expect(page.status).toBe(404);
    expect(page.headers.get('location')).toBeNull();
  });

  it('a store with no config loaded leads nowhere and counts nothing', async () => {
    const data = await qrSetup();
    await data.storefront.setSlug(data.store.owner, 'cafe', NOW, { limited: false });
    const { open, touches } = qrRoute(data, () => undefined, [ORIGIN]);
    const page = await open(data.id);
    expect(page.status).toBe(404);
    expect(await page.text()).toContain('This code is not active');
    expect(touches).toEqual([]);
    expect((await data.storefront.qrCodes(data.store.owner, NOW - 60))[0]?.opens).toBe(0);
  });

  it('limits opens to 60 a minute per IP', async () => {
    const data = await qrSetup();
    const { open } = qrRoute(data, () => ({ origins: [ORIGIN] }) as unknown as StoreConfig);
    for (let index = 0; index < 60; index += 1) {
      expect((await open('zzzzzzzz')).status).toBe(404);
    }
    expect((await open('zzzzzzzz')).status).toBe(429);
    expect((await open('zzzzzzzz', '198.51.100.7')).status).toBe(404);
  });
});

describe('session tickets: schema hash and the src lookup order (4.1, 12)', () => {
  async function gatewaySetup(fields: EffectiveFieldSchema['fields']) {
    const store = syntheticStore();
    const seeded = await stateWith([storeRecord(store)]);
    let lookups = 0;
    const side = {
      schema: { schema: { fields, undefinedStrict: [] }, hash: 'f'.repeat(64), newStrictNames: [] },
      productKey: store.catalogKey,
    } as StoreSide;
    const gateway = createGateway({
      state: seeded.state,
      gatewaySecretKey: generateSecretKey(),
      configFor: () =>
        ({ origins: [ORIGIN], assistant: store.assistant }) as unknown as StoreConfig,
      isUnservable: () => false,
      isListed: () => false,
      sideFor: () => side,
      qrCodeOwner: async () => {
        lookups += 1;
        return store.owner;
      },
      now: () => NOW,
    });
    const session = async () => {
      const response = await gateway({
        request: new Request('http://internal/v1/session', {
          method: 'POST',
          headers: { origin: ORIGIN },
          body: JSON.stringify({
            store: store.owner,
            visitor: getPublicKey(generateSecretKey()),
            src: 'abcdefgh',
          }),
        }),
        clientAddress: '203.0.113.9',
      });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    return { session, lookups: () => lookups };
  }

  it('names the schema hash only when the store has fields', async () => {
    const none = await gatewaySetup([]);
    expect((await none.session()).body.schemaHash).toBeNull();
    const some = await gatewaySetup([
      {
        name: 'spicy',
        label: 'Spicy',
        type: 'bool',
        values: [],
        retired: [],
        facet: false,
        onCard: false,
        strict: false,
      },
    ]);
    expect((await some.session()).body.schemaHash).toBe('f'.repeat(64));
  });

  it('looks a src up only after the per-IP limiter let the request through', async () => {
    const { session, lookups } = await gatewaySetup([]);
    for (let index = 0; index < 20; index += 1) {
      expect((await session()).status).toBe(200);
    }
    expect(lookups()).toBe(20);
    expect((await session()).status).toBe(429);
    expect(lookups()).toBe(20);
  });
});

describe('QR conversations (3)', () => {
  it('a conversation is never counted for another store code', async () => {
    const stores = [syntheticStore(), syntheticStore()];
    const data = await stateWith(stores.map((store) => storeRecord(store)));
    const storefront = new StorefrontDirectory(data.db);
    const [own, other] = stores;
    if (own === undefined || other === undefined) {
      throw new Error('no stores');
    }
    const foreign = await storefront.createQrCode(other.owner, 'Theirs', 5, NOW);
    const foreignId = typeof foreign === 'object' ? foreign.id : '';
    const epoch = await leaseEpoch(data.state, own.assistant);
    const session = await data.state.session(own.owner, own.assistant, '1'.repeat(64), NOW);
    if (session === undefined) {
      throw new Error('no session');
    }
    const ask = 'a'.repeat(32);
    const plain = { key: 'c'.repeat(32), day: utcDay(NOW), perDay: 10 };
    const admitted = await data.state.admitAsk(session, ask, '0.01', epoch, NOW, plain);
    if (!admitted.admitted) {
      throw new Error('not admitted');
    }
    const { attemptId } = admitted.record;
    await data.state.startAsk(session, ask, attemptId, epoch, NOW * 1000 + 60_000);
    const wrap: NostrEvent = {
      id: 'f'.repeat(64),
      pubkey: 'e'.repeat(64),
      created_at: NOW,
      kind: 1059,
      tags: [],
      content: '',
      sig: '0'.repeat(128),
    };
    expect(
      await data.state.answerAsk(session, ask, attemptId, epoch, wrap, '0.001', NOW, foreignId),
    ).toBe(true);
    expect(await data.db.query('select 1 from qr_code_days')).toEqual([]);
  });
});

describe('a storefront session answer touches the store (S3)', () => {
  async function answered(ticketTags: string[][]) {
    const store = syntheticStore();
    const clock = { now: NOW };
    let worker: Worker | undefined;
    const pool = new FakePool((event) =>
      passesWrapPreCheck(event, (pubkey) => worker?.isLeased(pubkey) ?? false, clock.now),
    );
    for (const event of store.events) {
      pool.relay(RELAY).accept(event);
    }
    const seeded = await stateWith([storeRecord(store)]);
    const directory = new StorefrontDirectory(seeded.db);
    const touches: [string, number][] = [];
    const gatewaySecret = generateSecretKey();
    worker = new Worker({
      relayUrl: RELAY,
      state: seeded.state,
      pool,
      gatewayKeys: [getPublicKey(gatewaySecret)],
      providerFor: () => scriptedProvider(['Here.']),
      price: PRICE,
      holder: HOLDER,
      reserveUsd: '0.25',
      now: () => clock.now,
      log: () => undefined,
      side: {
        storedSchema: (owner) => directory.storedSchema(owner),
        recordSchema: (owner, key, reading) => directory.recordSchema(owner, key, reading),
        touch: async (owner, now) => {
          touches.push([owner, now]);
        },
      },
    });
    running.push(worker);
    await worker.start();
    const visitorSecret = generateSecretKey();
    pool.relay(RELAY).accept(
      askWrap({
        store,
        visitorSecret,
        gatewaySecret,
        askId: 'a1'.repeat(16),
        text: 'something warm?',
        ticketTags,
      }),
    );
    const end = Date.now() + 5_000;
    const answers = () =>
      pool.published.filter((wrap) => {
        const opened = unwrapChatMessage(wrap, visitorSecret);
        return opened !== undefined && opened.message.type === 'answer';
      });
    while (answers().length === 0) {
      if (Date.now() > end) {
        throw new Error('no answer');
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await worker.idle();
    return { touches, owner: store.owner };
  }

  it('touches on an answer in a storefront session, not in a session on the merchant site', async () => {
    const storefrontSession = await answered([[STOREFRONT_TAG, '1']]);
    expect(storefrontSession.touches).toEqual([[storefrontSession.owner, NOW]]);
    const siteSession = await answered([]);
    expect(siteSession.touches).toEqual([]);
  });
});
