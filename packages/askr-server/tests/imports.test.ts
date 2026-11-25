import { fileURLToPath } from 'node:url';
import {
  type CatalogItem,
  FieldSchemaInputSchema,
  type ImportAction,
  buildCatalogItemEvent,
  effectiveFieldSchema,
  importItemD,
  parseCatalogItem,
} from '@elisym/askr';
import type { LlmProvider, StoreCatalog, TurnRequest } from '@elisym/askr-agent';
import { KIND_PRODUCT } from '@elisym/commerce';
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure';
import { describe, expect, it } from 'vitest';
import { createAdminApi } from '../src/admin/api';
import { KIND_HTTP_AUTH, sha256Hex } from '../src/admin/nip98';
import { ShopRateLimiter } from '../src/connectors/http';
import { ConnectorService } from '../src/connectors/service';
import { type ImportDraft, ImportRunner } from '../src/imports/runner';
import { MediaDirectory } from '../src/media/media';
import { ParserPool } from '../src/parser/pool';
import { BlobStore } from '../src/state/blobs';
import { IMPORT_EXPIRES_SECS, IMPORT_LEASE_SECS, ImportDirectory } from '../src/state/imports';
import { JobBudget } from '../src/state/job-budget';
import { StorefrontDirectory } from '../src/state/storefront';
import { TranslationDirectory } from '../src/state/translations';
import { MemoryRelay } from './connectors/helpers';
import { HOLDER, NOW, stateWith, storeRecord, syntheticStore } from './fixtures';

const BASE = 'https://api.askr.test';
const ENTRY = fileURLToPath(new URL('../dist/parser-child.js', import.meta.url));
const PRICE = { input: '1', cachedInput: '0.1', cacheWrite: '1', output: '1' };
const SCHEMA = effectiveFieldSchema(
  FieldSchemaInputSchema.parse({
    fields: [
      {
        name: 'allergens',
        label: 'Allergens',
        type: 'multi-enum',
        strict: true,
        values: [
          { id: 'milk', label: 'Milk' },
          { id: 'nuts', label: 'Nuts' },
        ],
      },
    ],
  }),
);
const text = (value: string) => new TextEncoder().encode(value);

async function setup() {
  const store = syntheticStore();
  const seeded = await stateWith([storeRecord(store)]);
  await seeded.db.query('update tiers set job_budget_usd = 1');
  // This instance holds the store: only then are its import jobs claimed (R6).
  await seeded.state.acquireLeases(HOLDER, NOW, 3_600);
  const blobs = new BlobStore(seeded.db);
  return {
    store,
    seeded,
    blobs,
    imports: new ImportDirectory(seeded.db),
    jobs: new JobBudget(seeded.db),
    storefront: new StorefrontDirectory(seeded.db),
    upload: async (bytes: Uint8Array, type = 'text/plain', owner = store.owner) =>
      (await blobs.put(owner, 'upload', bytes, type, NOW)).id,
  };
}

describe('import jobs in the database (5.3)', () => {
  it('takes only the store own pending uploads, within the caps', async () => {
    const data = await setup();
    const other = syntheticStore();
    await data.seeded.db.query(
      `insert into stores (owner, status, tier, assistant, assistant_key, catalog_key, catalog_key_secret, created_at)
       select $1, status, tier, $2, assistant_key, $3, catalog_key_secret, created_at from stores limit 1`,
      [other.owner, other.assistant, other.catalogKey],
    );
    const mine = await data.upload(text('a'));
    const theirs = await data.upload(text('b'), 'text/plain', other.owner);
    const { imports, store } = data;
    expect(await imports.create(store.owner, [theirs], NOW)).toEqual({ refused: 'bad_uploads' });
    expect(await imports.create(store.owner, [mine, mine], NOW)).toEqual({
      refused: 'bad_uploads',
    });
    expect(await imports.create(store.owner, [], NOW)).toEqual({ refused: 'bad_uploads' });
    const created = await imports.create(store.owner, [mine], NOW);
    expect(created).toMatchObject({ id: expect.stringMatching(/^[0-9a-f]{24}$/) });
    // An upload one pending import holds is not taken by another.
    expect(await imports.create(store.owner, [mine], NOW)).toEqual({ refused: 'bad_uploads' });
    await imports.create(store.owner, [await data.upload(text('c'))], NOW);
    expect(await imports.create(store.owner, [await data.upload(text('d'))], NOW)).toEqual({
      refused: 'busy',
    });
    expect(await imports.pendingCount()).toBe(2);
  });

  it('claims with a lease, fences every write by holder and attempt, tries twice', async () => {
    const data = await setup();
    const { imports, store } = data;
    const created = await imports.create(store.owner, [await data.upload(text('a'))], NOW);
    const id = 'id' in created ? created.id : '';
    const leaseTo = (holder: string) =>
      data.seeded.db.query('update leases set holder = $1 where owner = $2', [holder, store.owner]);
    await leaseTo('one');
    const job = await imports.claim('one', NOW);
    expect(job).toMatchObject({ id, attempt: 1 });
    expect(await imports.claim('two', NOW)).toBeUndefined();
    if (job === undefined) {
      throw new Error('no job');
    }
    // The lease lapses: another holder takes the second attempt; the first is fenced out.
    await leaseTo('two');
    const second = await imports.claim('two', NOW + IMPORT_LEASE_SECS + 1);
    expect(second).toMatchObject({ id, attempt: 2 });
    expect(await imports.renew(job, 'one', NOW + 200)).toBe(false);
    expect(await imports.finish(job, 'one', { status: 'failed', error: 'x', cost: '0' })).toBe(
      false,
    );
    // No third attempt: the sweep fails it once its last lease lapses.
    expect(await imports.claim('three', NOW + 2 * IMPORT_LEASE_SECS + 10)).toBeUndefined();
    await imports.sweep(NOW + 2 * IMPORT_LEASE_SECS + 10);
    expect((await imports.get(store.owner, id))?.status).toBe('failed');
  });

  it('a ready draft closes once, and expires after a week', async () => {
    const data = await setup();
    const { imports, store } = data;
    const make = async () => {
      const created = await imports.create(store.owner, [await data.upload(text('a'))], NOW);
      const job = await imports.claim(HOLDER, NOW);
      if (!('id' in created) || job === undefined) {
        throw new Error('no job');
      }
      await imports.finish(job, HOLDER, { status: 'ready', draft: { rows: [] }, cost: '0.01' });
      return created.id;
    };
    const first = await make();
    expect(await imports.close(store.owner, first, 'applied')).toBe(true);
    expect(await imports.close(store.owner, first, 'discarded')).toBe(false);
    // The text read from the merchant's files goes when the draft is closed.
    expect(await imports.get(store.owner, first)).toMatchObject({ status: 'applied', draft: null });
    const second = await make();
    await imports.sweep(NOW + IMPORT_EXPIRES_SECS);
    expect(await imports.get(store.owner, second)).toMatchObject({
      status: 'expired',
      draft: null,
    });
  });
});

function stubModel(answer: (request: TurnRequest) => string): LlmProvider & { calls: number } {
  const provider = {
    model: 'stub',
    calls: 0,
    async turn(request: TurnRequest) {
      provider.calls += 1;
      return {
        text: answer(request),
        toolCalls: [],
        usage: {
          inputTokens: 10_000,
          cachedInputTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 1_000,
        },
        stopReason: 'end_turn',
      };
    },
  };
  return provider;
}

describe('the import runner (5.3, 5.5, 5.8)', () => {
  function runner(data: Awaited<ReturnType<typeof setup>>, model?: LlmProvider, maxUsd = '0.5') {
    return new ImportRunner({
      imports: data.imports,
      blobs: data.blobs,
      parser: new ParserPool({ entry: ENTRY, requireOomAdjust: false }),
      jobs: data.jobs,
      ...(model === undefined ? {} : { model: { provider: model, price: PRICE, maxUsd } }),
      storeFor: () => ({ schema: SCHEMA, language: 'en', currency: 'USD' }),
      holder: HOLDER,
      now: () => NOW,
    });
  }

  it('drafts a text file through the model, accepting no strict value it read', async () => {
    const data = await setup();
    const file = text('Latte 4.50 allergens: milk\nCookie 2.00 may contain nuts');
    const created = await data.imports.create(data.store.owner, [await data.upload(file)], NOW);
    const model = stubModel(() =>
      JSON.stringify({
        items: [
          {
            title: 'Latte',
            price: '4.50',
            unit: 0,
            attrs: [{ name: 'allergens', values: ['milk'], evidence: 'allergens: milk' }],
          },
          {
            title: 'Cookie',
            price: '2',
            unit: 1,
            attrs: [{ name: 'allergens', values: ['nuts'], evidence: 'contain nuts' }],
          },
        ],
      }),
    );
    expect(await runner(data, model).tick()).toBe(true);
    const view = await data.imports.get(data.store.owner, 'id' in created ? created.id : '');
    expect(view?.status).toBe('ready');
    const draft = view?.draft as ImportDraft;
    // Stated outright or not, every strict value the model read waits for the merchant (5.5).
    expect(draft.rows.map((row) => [row.item.title, row.accepted])).toEqual([
      ['Latte', {}],
      ['Cookie', {}],
    ]);
    expect(draft.rows[0]?.source).toBe('Latte 4.50 allergens: milk');
    // 10 000 input + 1 000 output tokens at 1 USD a million each.
    expect(view?.cost).toBe('0.011');
    expect(await data.jobs.used(data.store.owner, NOW)).toEqual({ spent: '0.011', reserved: '0' });
  });

  it('reads an Askr CSV without a model, its strict values as written', async () => {
    const data = await setup();
    const csv = text('d,title,price,currency,attr:allergens\nlatte,Latte,4.5,USD,milk|nuts\n');
    const created = await data.imports.create(data.store.owner, [await data.upload(csv)], NOW);
    expect(await runner(data).tick()).toBe(true);
    const view = await data.imports.get(data.store.owner, 'id' in created ? created.id : '');
    const draft = view?.draft as ImportDraft;
    expect(draft.rows).toEqual([
      {
        item: {
          d: 'latte',
          title: 'Latte',
          price: '4.5',
          topics: [],
          attrs: [{ name: 'allergens', values: ['milk', 'nuts'] }],
          sourceRef: { kind: 'row', file: 0, row: 1 },
        },
        accepted: { allergens: ['milk', 'nuts'] },
      },
    ]);
  });

  it('fails without a model for other files, and on an empty job budget', async () => {
    const data = await setup();
    const plain = await data.imports.create(
      data.store.owner,
      [await data.upload(text('Soup 5'))],
      NOW,
    );
    await runner(data).tick();
    expect(await data.imports.get(data.store.owner, 'id' in plain ? plain.id : '')).toMatchObject({
      status: 'failed',
      error: 'import_unavailable',
    });
    await data.seeded.db.query('update tiers set job_budget_usd = 0');
    const broke = await data.imports.create(
      data.store.owner,
      [await data.upload(text('Tea 2'))],
      NOW,
    );
    const model = stubModel(() => '{"items": []}');
    await runner(data, model).tick();
    expect(await data.imports.get(data.store.owner, 'id' in broke ? broke.id : '')).toMatchObject({
      status: 'failed',
      error: 'budget',
    });
    expect(model.calls).toBe(0);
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

describe('import admin routes (5.4)', () => {
  async function admin(source: 'admin' | 'catalog' = 'admin') {
    const data = await setup();
    const relay = new MemoryRelay();
    // The store's config and its catalog key's authorization, as the relay holds them.
    relay.events.push(...data.store.events);
    const latteEvent = finalizeEvent(
      buildCatalogItemEvent({
        d: 'latte',
        title: 'Latte',
        description: 'Kept.',
        price: { amount: '4', currency: 'USD' },
        images: ['https://cdn.example.com/latte.jpg'],
        attrs: [{ name: 'allergens', value: 'milk' }],
        fieldNames: ['allergens'],
        createdAt: NOW - 50,
      }),
      data.store.catalogSecret,
    );
    relay.events.push(latteEvent);
    const existing = parseCatalogItem(latteEvent, { now: NOW }) as CatalogItem;
    const catalog = {
      items: new Map([['latte', existing]]),
      config: { source: { kind: source }, currency: 'USD' },
    } as unknown as StoreCatalog;
    const api = createAdminApi({
      directory: data.seeded.directory,
      publicBase: BASE,
      syncClient: relay,
      storeEventsChanged: () => undefined,
      connectors: new ConnectorService({
        directory: data.seeded.directory,
        holder: HOLDER,
        client: relay,
        configFor: () => undefined,
        limiter: new ShopRateLimiter(0),
      }),
      storefront: {
        directory: data.storefront,
        sideFor: () => ({
          schema: { schema: SCHEMA, hash: '', newStrictNames: [] },
          productKey: data.store.catalogKey,
        }),
        reloadStore: () => undefined,
        catalogFor: () => catalog,
        media: new MediaDirectory(data.seeded.db, data.blobs),
        encodeMedia: async () => undefined,
        blobs: data.blobs,
        imports: data.imports,
        translations: new TranslationDirectory(data.seeded.db),
      },
      now: () => NOW,
      syncPace: 1_000,
    });
    const call = async (method: string, path: string, body?: unknown) => {
      const value = body === undefined ? '' : JSON.stringify(body);
      const response = await api({
        request: new Request(`http://internal${path}`, {
          method,
          headers: {
            authorization: authHeader(data.store.ownerSecret, method, `${BASE}${path}`, value),
          },
          ...(value ? { body: value } : {}),
        }),
        clientAddress: '203.0.113.9',
      });
      if (response === undefined) {
        throw new Error('not an admin path');
      }
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    /** A ready import with this draft, as the runner leaves it. */
    const ready = async (draft: ImportDraft) => {
      const created = await call('POST', '/v1/admin/imports', {
        uploads: [await data.upload(text('x'))],
      });
      const job = await data.imports.claim(HOLDER, NOW);
      if (job === undefined) {
        throw new Error('no job');
      }
      await data.imports.finish(job, HOLDER, { status: 'ready', draft, cost: '0' });
      return created.body.id as string;
    };
    return { ...data, call, ready, relay };
  }

  const row = (title: string, extra: Record<string, unknown> = {}) => ({
    item: {
      title,
      price: '5',
      topics: [],
      attrs: [],
      sourceRef: { kind: 'row', file: 0, row: 1 },
      ...extra,
    },
    accepted: {},
  });

  it('only an admin-source store imports', async () => {
    const { call, upload } = await admin('catalog');
    expect(
      (await call('POST', '/v1/admin/imports', { uploads: [await upload(text('x'))] })).body,
    ).toEqual({ error: 'import_admin_only' });
  });

  it('shows the draft with its plan, then applies it as an upsert that keeps the rest', async () => {
    const { call, ready, relay, store } = await admin();
    const id = await ready({
      rows: [
        row('Latte', {
          price: '4.5',
          attrs: [{ name: 'allergens', values: ['milk', 'nuts'], evidence: 'with milk, nuts' }],
        }),
        row('Muffin'),
      ],
      dropped: 0,
      files: [],
    } as unknown as ImportDraft);
    const shown = await call('GET', `/v1/admin/imports/${id}`);
    expect(shown.body.plan).toEqual([
      { kind: 'update', d: 'latte' },
      { kind: 'new', d: expect.stringMatching(/^imp-[0-9a-f]{12}$/) },
    ]);
    const applied = await call('POST', `/v1/admin/imports/${id}/apply`, {
      rows: [
        {
          index: 0,
          decisions: {
            strictValues: { allergens: ['milk', 'nuts'] },
            conflicts: { allergens: 'draft' },
          },
        },
      ],
    });
    expect(applied.body).toMatchObject({ started: true });
    const deadline = Date.now() + 5_000;
    while (
      Date.now() < deadline &&
      relay.published.filter((event) => event.kind === KIND_PRODUCT).length < 2
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const published = relay.published
      .filter((event) => event.kind === KIND_PRODUCT && event.pubkey === store.catalogKey)
      .map((event) => parseCatalogItem(event, { now: NOW }));
    const latte = published.find((item) => item?.d === 'latte');
    expect(latte?.price.amount).toBe('4.5');
    expect(latte?.description).toBe('Kept.');
    expect(latte?.images).toEqual(['https://cdn.example.com/latte.jpg']);
    expect(latte?.rawAttrs.map((attr) => attr.value).sort()).toEqual(['milk', 'nuts']);
    expect(published.some((item) => item?.title === 'Muffin')).toBe(true);
    // Closed once the sync it started has published everything.
    const closing = Date.now() + 5_000;
    while (
      Date.now() < closing &&
      (await call('GET', `/v1/admin/imports/${id}`)).body.status !== 'applied'
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect((await call('GET', `/v1/admin/imports/${id}`)).body.status).toBe('applied');
    expect((await call('POST', `/v1/admin/imports/${id}/apply`, { rows: [] })).status).toBe(409);
  });

  it('refuses rows without a price, values the draft never offered, one product twice', async () => {
    const { call, ready } = await admin();
    const id = await ready({
      rows: [
        row('New thing', { price: undefined }),
        row('Latte', { attrs: [{ name: 'allergens', values: ['milk'] }] }),
        row('Latte again'),
      ],
      dropped: 0,
      files: [],
    } as unknown as ImportDraft);
    const refused = await call('POST', `/v1/admin/imports/${id}/apply`, {
      rows: [
        { index: 1, decisions: { strictValues: { allergens: ['nuts'] } } },
        { index: 2, match: 'latte' },
      ],
    });
    expect(refused).toEqual({
      status: 400,
      body: {
        error: 'import_rows',
        problems: [
          { index: 0, error: 'no_price' },
          { index: 1, error: 'value_not_in_draft' },
        ],
      },
    });
    const twice = await call('POST', `/v1/admin/imports/${id}/apply`, {
      rows: [
        { index: 0, skip: true },
        { index: 2, match: 'latte' },
      ],
    });
    expect(twice.body).toEqual({
      error: 'import_rows',
      problems: [{ index: 2, error: 'same_product_twice' }],
    });
    expect((await call('POST', `/v1/admin/imports/${id}/discard`)).body).toEqual({
      status: 'discarded',
    });
  });

  it('an update made new gets an id no other row plans, so the next new row is not refused', async () => {
    const { call, ready } = await admin();
    const id = await ready({
      rows: [row('Scone'), row('Latte'), row('Latte')],
      dropped: 0,
      files: [],
    } as unknown as ImportDraft);
    const shown = await call('GET', `/v1/admin/imports/${id}`);
    const plan = shown.body.plan as ImportAction[];
    expect(plan[1]).toEqual({ kind: 'update', d: 'latte' });
    expect(plan[2]).toEqual({ kind: 'new', d: await importItemD('Latte', '', 1) });
    const dryRun = await call('POST', `/v1/admin/imports/${id}/apply`, {
      dryRun: true,
      rows: [{ index: 1, match: null }],
    });
    expect(dryRun.status).toBe(200);
    expect(JSON.stringify(dryRun.body)).not.toContain('same_product_twice');
    // A row the plan already makes new, made new by hand too, keeps the plan's id.
    const both = await call('POST', `/v1/admin/imports/${id}/apply`, {
      dryRun: true,
      rows: [
        { index: 1, match: null },
        { index: 2, match: null },
      ],
    });
    expect(both.status).toBe(200);
  });
});
