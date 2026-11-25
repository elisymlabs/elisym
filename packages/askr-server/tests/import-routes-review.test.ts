import {
  type EffectiveFieldSchema,
  FieldSchemaInputSchema,
  buildCatalogItemEvent,
  effectiveFieldSchema,
  importItemD,
  manualImportItemD,
  parseCatalogItem,
} from '@elisym/askr';
import type { StoreCatalog } from '@elisym/askr-agent';
import { KIND_PRODUCT } from '@elisym/commerce';
import type { NostrEvent } from 'nostr-tools';
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure';
import { describe, expect, it } from 'vitest';
import { createAdminApi } from '../src/admin/api';
import { KIND_HTTP_AUTH, sha256Hex } from '../src/admin/nip98';
import { ShopRateLimiter } from '../src/connectors/http';
import { ConnectorService } from '../src/connectors/service';
import { catalogListings } from '../src/imports/listings';
import type { ImportDraft } from '../src/imports/runner';
import { MediaDirectory } from '../src/media/media';
import { BlobStore } from '../src/state/blobs';
import { ImportDirectory, MAX_QUEUED_IMPORTS } from '../src/state/imports';
import { StorefrontDirectory } from '../src/state/storefront';
import { TranslationDirectory } from '../src/state/translations';
import { MemoryRelay } from './connectors/helpers';
import { HOLDER, NOW, stateWith, storeRecord, syntheticStore } from './fixtures';

const BASE = 'https://api.askr.test';
const SCHEMA = effectiveFieldSchema(FieldSchemaInputSchema.parse({ fields: [] }));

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

/** A relay whose publishes can be made to fail, or to wait for `gate`. */
class FlakyRelay extends MemoryRelay {
  failPublish = false;
  gate: Promise<void> | undefined;

  override async publish(relays: readonly string[], event: NostrEvent): Promise<void> {
    await this.gate;
    if (this.failPublish) {
      throw new Error('relay down');
    }
    await super.publish(relays, event);
  }
}

/** A strict field with a value the schema has since retired (`soy`). */
const STRICT_SCHEMA = effectiveFieldSchema(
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
        retired: ['soy'],
      },
    ],
  }),
);

async function admin(options: { loaded?: boolean; schema?: EffectiveFieldSchema } = {}) {
  const store = syntheticStore();
  const seeded = await stateWith([storeRecord(store)]);
  await seeded.state.acquireLeases(HOLDER, NOW, 3_600);
  const blobs = new BlobStore(seeded.db);
  const imports = new ImportDirectory(seeded.db);
  const relay = new FlakyRelay();
  relay.events.push(...store.events);
  const listing = (fields: {
    d: string;
    title: string;
    images?: string[];
    hidden?: boolean;
    currency?: string;
    createdAt?: number;
  }) => {
    const event = finalizeEvent(
      buildCatalogItemEvent({
        d: fields.d,
        title: fields.title,
        description: 'Kept.',
        price: { amount: '4', currency: fields.currency ?? 'USD' },
        images: fields.images ?? [],
        ...(fields.hidden === true ? { visibility: 'hidden' as const } : {}),
        createdAt: fields.createdAt ?? NOW - 40,
      }),
      store.catalogSecret,
    );
    relay.events.push(event);
    return event;
  };
  const catalog = {
    items: new Map(),
    config: { source: { kind: 'admin' }, currency: 'USD' },
  } as unknown as StoreCatalog;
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
      directory: new StorefrontDirectory(seeded.db),
      sideFor: () => ({
        schema: { schema: options.schema ?? SCHEMA, hash: '', newStrictNames: [] },
        productKey: store.catalogKey,
      }),
      reloadStore: () => undefined,
      catalogFor: () => (options.loaded === false ? undefined : catalog),
      media: new MediaDirectory(seeded.db, blobs),
      encodeMedia: async () => undefined,
      blobs,
      imports,
      translations: new TranslationDirectory(seeded.db),
    },
    now: () => NOW,
    syncPace: 1_000,
  });
  const call = async (method: string, path: string, body?: unknown) => {
    const value = body === undefined ? '' : JSON.stringify(body);
    const response = await api({
      request: new Request(`http://internal${path}`, {
        method,
        headers: { authorization: authHeader(store.ownerSecret, method, `${BASE}${path}`, value) },
        ...(value ? { body: value } : {}),
      }),
      clientAddress: '203.0.113.9',
    });
    return {
      status: response?.status,
      body: (await response?.json()) as Record<string, unknown>,
    };
  };
  const upload = async () =>
    (await blobs.put(store.owner, 'upload', new TextEncoder().encode('x'), 'text/plain', NOW)).id;
  /** A ready import with these draft rows, as the runner leaves it. */
  const ready = async (rows: Record<string, unknown>[], files: Record<string, unknown>[] = []) => {
    const created = await call('POST', '/v1/admin/imports', { uploads: [await upload()] });
    const job = await imports.claim(HOLDER, NOW);
    if (job === undefined) {
      throw new Error('no job');
    }
    await imports.finish(job, HOLDER, {
      status: 'ready',
      draft: { rows, dropped: 0, files } as unknown as ImportDraft,
      cost: '0',
    });
    return created.body.id as string;
  };
  const status = async (id: string) => (await imports.get(store.owner, id))?.status;
  const published = () =>
    relay.published.filter(
      (event) => event.kind === KIND_PRODUCT && event.pubkey === store.catalogKey,
    );
  /** Wait for the background sync to publish `count` listings, then for its end. */
  const settled = async (until: () => Promise<boolean>) => {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && !(await until())) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  return {
    store,
    seeded,
    imports,
    relay,
    listing,
    call,
    upload,
    ready,
    status,
    published,
    settled,
  };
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

describe('creating an import (5.1, R11)', () => {
  it('refuses an inactive store, and one whose catalog is not loaded', async () => {
    const unloaded = await admin({ loaded: false });
    expect(
      await unloaded.call('POST', '/v1/admin/imports', { uploads: [await unloaded.upload()] }),
    ).toEqual({ status: 409, body: { error: 'inactive' } });
    const suspended = await admin();
    await suspended.seeded.db.query("update stores set status = 'suspended'");
    expect(
      await suspended.call('POST', '/v1/admin/imports', { uploads: [await suspended.upload()] }),
    ).toEqual({ status: 409, body: { error: 'inactive' } });
  });

  it('every instance busy: 503; this store busy: 409; then it waits its turn', async () => {
    const { call, upload, seeded, imports } = await admin();
    // Another store's jobs fill every instance's queue.
    const other = syntheticStore();
    await seeded.db.query(
      `insert into stores (owner, status, tier, assistant, assistant_key, catalog_key, catalog_key_secret, created_at)
       select $1, status, tier, $2, assistant_key, $3, catalog_key_secret, created_at from stores limit 1`,
      [other.owner, other.assistant, other.catalogKey],
    );
    for (let index = 0; index < MAX_QUEUED_IMPORTS; index += 1) {
      await seeded.db.query(
        `insert into imports (id, owner, status, uploads, created_at, expires_at)
         values ($1, $2, 'ready', '{}', $3, $4)`,
        [`r${index}`, other.owner, NOW - 100 + index, NOW + 1_000],
      );
    }
    await seeded.db.query(`update imports set status = 'queued'`);
    expect(await call('POST', '/v1/admin/imports', { uploads: [await upload()] })).toEqual({
      status: 503,
      body: { error: 'busy' },
    });
    await seeded.db.query(`update imports set status = 'failed' where id <> 'r0'`);
    const first = await call('POST', '/v1/admin/imports', { uploads: [await upload()] });
    expect(first.status).toBe(200);
    const second = await call('POST', '/v1/admin/imports', { uploads: [await upload()] });
    expect(second.status).toBe(200);
    // Two of this store's own are pending: a third waits.
    expect(await call('POST', '/v1/admin/imports', { uploads: [await upload()] })).toEqual({
      status: 409,
      body: { error: 'busy' },
    });
    // The other store's older job waits ahead of both; of two of the same second, the lower id first.
    const firstId = first.body.id as string;
    const secondId = second.body.id as string;
    const shown = await call('GET', `/v1/admin/imports/${firstId}`);
    expect(shown.body).toMatchObject({
      status: 'queued',
      ahead: secondId < firstId ? 2 : 1,
      draft: null,
      plan: [],
    });
    expect(await imports.pendingCount()).toBe(3);
  });
});

describe('reviewing and applying an import (5.4)', () => {
  it('a partial draft never replaces the whole catalog: 400 partial_replace; an upsert of it applies (5.8)', async () => {
    const { listing, ready, call, status } = await admin();
    listing({ d: 'tea', title: 'Tea' });
    for (const error of [
      'page_too_large',
      'image_too_large',
      'cap_too_low',
      'page_cut',
      'job_cap',
      'budget',
      'not_read',
    ]) {
      const id = await ready(
        [row('Muffin')],
        [
          { index: 0, units: 1, images: 0 },
          { index: 1, units: 2, images: 0, error },
        ],
      );
      expect(
        await call('POST', `/v1/admin/imports/${id}/apply`, {
          rows: [],
          replace: true,
          dryRun: true,
        }),
      ).toEqual({ status: 400, body: { error: 'partial_replace' } });
      expect(await status(id)).toBe('ready');
      const upsert = await call('POST', `/v1/admin/imports/${id}/apply`, {
        rows: [],
        dryRun: true,
      });
      expect(upsert.status).toBe(200);
      expect(upsert.body).toMatchObject({ diff: { hidden: [] } });
      await call('POST', `/v1/admin/imports/${id}/discard`);
    }
    // A draft whose file errors cannot be read as strings fails closed: it never replaces.
    for (const error of [7, null, { code: 'job_cap' }]) {
      const odd = await ready([row('Muffin')], [{ index: 0, units: 1, images: 0, error }]);
      expect(
        await call('POST', `/v1/admin/imports/${odd}/apply`, {
          rows: [],
          replace: true,
          dryRun: true,
        }),
      ).toEqual({ status: 400, body: { error: 'partial_replace' } });
      await call('POST', `/v1/admin/imports/${odd}/discard`);
    }
    // A file the parser could not read at all is not a partial read: the draft can replace.
    const whole = await ready(
      [row('Muffin')],
      [{ index: 0, units: 0, images: 0, error: 'bad_type' }],
    );
    const replaced = await call('POST', `/v1/admin/imports/${whole}/apply`, {
      rows: [],
      replace: true,
      dryRun: true,
    });
    expect(replaced.status).toBe(200);
    expect(replaced.body).toMatchObject({ diff: { hidden: expect.arrayContaining(['tea']) } });
  });

  it('plans against every product K lists, hidden ones too, and updates a hidden one in place', async () => {
    const { listing, ready, call, published, settled, status } = await admin();
    listing({
      d: 'latte',
      title: 'Latte',
      images: ['https://cdn.example.com/l.jpg'],
      hidden: true,
    });
    listing({ d: 'tea', title: 'Tea', currency: 'EUR' });
    const id = await ready([row('Latte', { price: '4.5' }), row('Tea'), row('Muffin')]);
    const plan = (await call('GET', `/v1/admin/imports/${id}`)).body.plan;
    expect(plan).toEqual([
      { kind: 'update', d: 'latte' },
      { kind: 'update', d: 'tea' },
      { kind: 'new', d: expect.stringMatching(/^imp-/) },
    ]);
    const applied = await call('POST', `/v1/admin/imports/${id}/apply`, { rows: [] });
    expect(applied.body).toMatchObject({ started: true });
    await settled(async () => (await status(id)) === 'applied');
    const latte = published().find(
      (event) => event.tags.find((tag) => tag[0] === 'd')?.[1] === 'latte',
    );
    expect(latte?.tags).toContainEqual(['visibility', 'hidden']);
    const read = parseCatalogItem(
      {
        ...(latte as NostrEvent),
        tags: (latte?.tags ?? []).filter((tag) => tag[0] !== 'visibility'),
      },
      { now: NOW },
    );
    expect(read?.images).toEqual(['https://cdn.example.com/l.jpg']);
    expect(read?.description).toBe('Kept.');
    expect(read?.price.amount).toBe('4.5');
    // Upsert: a product the draft does not name is neither republished nor hidden.
    expect(published().some((event) => event.tags.some((tag) => tag[1] === 'jacket-wool'))).toBe(
      false,
    );
    expect(await status(id)).toBe('applied');
  });

  it('an Askr CSV d naming a hidden product updates it; a row made new by hand gets its own id', async () => {
    const { listing, ready, call } = await admin();
    listing({ d: 'latte', title: 'Latte', hidden: true });
    const taken = await importItemD('Mocha', '', 0);
    listing({ d: taken, title: 'Mocha', hidden: true });
    const id = await ready([row('Latte again', { d: 'latte' }), row('Mocha')]);
    expect((await call('GET', `/v1/admin/imports/${id}`)).body.plan).toEqual([
      { kind: 'update', d: 'latte' },
      { kind: 'update', d: taken },
    ]);
    expect(
      await call('POST', `/v1/admin/imports/${id}/apply`, {
        rows: [{ index: 1, match: null }],
        dryRun: true,
      }),
    ).toEqual({
      status: 200,
      body: {
        diff: {
          created: [await manualImportItemD(id, 1)],
          updated: ['latte'],
          hidden: [],
          unchanged: [],
        },
      },
    });
  });

  it('a row made new by hand creates a new product and touches neither product of its title (round 6 A)', async () => {
    const { listing, ready, call } = await admin();
    // Two products earlier imports created as Latte.
    const older = await importItemD('Latte', '', 0);
    const newer = await importItemD('Latte', '', 1);
    listing({ d: older, title: 'Latte', createdAt: NOW - 40 });
    listing({ d: newer, title: 'Latte', createdAt: NOW - 39 });
    const id = await ready([row('Latte', { price: '5' })]);
    expect((await call('GET', `/v1/admin/imports/${id}`)).body.plan).toEqual([
      { kind: 'update', d: older },
    ]);
    const fresh = await manualImportItemD(id, 0);
    expect([older, newer]).not.toContain(fresh);
    expect(
      await call('POST', `/v1/admin/imports/${id}/apply`, {
        rows: [{ index: 0, match: null }],
        dryRun: true,
      }),
    ).toEqual({
      status: 200,
      body: { diff: { created: [fresh], updated: [], hidden: [], unchanged: [] } },
    });
  });

  it('a re-Apply after a failed or partial publish updates the product a row made new by hand created, however the plan pairs it now (round 6 A)', async () => {
    const { listing, ready, call } = await admin();
    listing({ d: 'latte', title: 'Latte', createdAt: NOW - 20 });
    const id = await ready([row('Latte')]);
    const apply = async () =>
      call('POST', `/v1/admin/imports/${id}/apply`, {
        rows: [{ index: 0, match: null }],
        dryRun: true,
      });
    const fresh = await manualImportItemD(id, 0);
    expect(await apply()).toEqual({
      status: 200,
      body: { diff: { created: [fresh], updated: [], hidden: [], unchanged: [] } },
    });
    // The first Apply published its new product, then the sync failed: the draft stays ready.
    // Listed as older than `latte`, the plan alone would now pair the row with it.
    listing({ d: fresh, title: 'Latte', createdAt: NOW - 30 });
    expect(await apply()).toEqual({
      status: 200,
      body: { diff: { created: [], updated: [fresh], hidden: [], unchanged: [] } },
    });
  });

  it('a retry updates the product a row made new wrote even once the plan makes the row new, and creates nothing (round 7 F3)', async () => {
    for (const change of ['renamed', 'deleted'] as const) {
      const { listing, ready, call, relay, store } = await admin();
      listing({ d: 'latte', title: 'Latte', createdAt: NOW - 40 });
      const id = await ready([row('Latte')]);
      const apply = async () =>
        call('POST', `/v1/admin/imports/${id}/apply`, {
          rows: [{ index: 0, match: null }],
          dryRun: true,
        });
      const fresh = await manualImportItemD(id, 0);
      expect((await apply()).body).toEqual({
        diff: { created: [fresh], updated: [], hidden: [], unchanged: [] },
      });
      // The first Apply published its new product, then the sync failed; then latte changed.
      listing({ d: fresh, title: 'Latte', createdAt: NOW - 30 });
      if (change === 'renamed') {
        listing({ d: 'latte', title: 'Mocha', createdAt: NOW - 10 });
      } else {
        relay.events.splice(
          relay.events.findIndex(
            (event) =>
              event.pubkey === store.catalogKey &&
              event.tags.some((tag) => tag[0] === 'd' && tag[1] === 'latte'),
          ),
          1,
        );
      }
      // The plan now makes the row new, under an id of its own: the row still updates its product.
      expect((await call('GET', `/v1/admin/imports/${id}`)).body.plan, change).toEqual([
        { kind: 'new', d: expect.stringMatching(/^imp-/), manual: fresh },
      ]);
      expect((await apply()).body, change).toEqual({
        diff: { created: [], updated: [fresh], hidden: [], unchanged: [] },
      });
    }
  });

  it('the GET plan leaves out what rows made new wrote, as Apply does; a second row of the title is never paired with it (round 7 F4, S1)', async () => {
    const { listing, ready, call } = await admin();
    listing({ d: 'latte', title: 'Latte', createdAt: NOW - 40 });
    const id = await ready([row('Latte', { price: '5' }), row('Latte', { price: '6' })]);
    const fresh = await manualImportItemD(id, 0);
    const planned = await importItemD('Latte', '', 1);
    const apply = async (rows: Record<string, unknown>[]) =>
      call('POST', `/v1/admin/imports/${id}/apply`, { rows, dryRun: true });
    expect((await apply([{ index: 0, match: null }])).body).toEqual({
      diff: { created: [fresh, planned], updated: [], hidden: [], unchanged: [] },
    });
    // The first Apply published row 0's product, newer than latte, then the sync failed. Paired
    // by title, row 1 would now update it (or row 0 would, and row 1 latte).
    listing({ d: fresh, title: 'Latte', createdAt: NOW - 10 });
    expect((await call('GET', `/v1/admin/imports/${id}`)).body.plan).toEqual([
      { kind: 'update', d: 'latte', manual: fresh },
      { kind: 'new', d: planned },
    ]);
    expect((await apply([{ index: 0, match: null }])).body).toEqual({
      diff: { created: [planned], updated: [fresh], hidden: [], unchanged: [] },
    });
    // With the default choice too (the choice lost to a reload), row 0 updates its own product,
    // never latte; row 1 is new (round 9).
    expect((await apply([])).body).toEqual({
      diff: { created: [planned], updated: [fresh], hidden: [], unchanged: [] },
    });
    // Another row matched by hand to row 0's product writes it twice.
    expect(
      await apply([
        { index: 0, match: null },
        { index: 1, match: fresh },
      ]),
    ).toEqual({
      status: 400,
      body: { error: 'import_rows', problems: [{ index: 1, error: 'same_product_twice' }] },
    });
  });

  it('several rows of one title made new by hand get ids of their own, also on a retry (round 6 A)', async () => {
    const { listing, ready, call } = await admin();
    listing({ d: 'latte-a', title: 'Latte', createdAt: NOW - 40 });
    listing({ d: 'latte-b', title: 'Latte', createdAt: NOW - 39 });
    const id = await ready([row('Latte', { price: '5' }), row('Latte', { price: '6' })]);
    const apply = async () =>
      (
        await call('POST', `/v1/admin/imports/${id}/apply`, {
          rows: [
            { index: 0, match: null },
            { index: 1, match: null },
          ],
          dryRun: true,
        })
      ).body;
    const first = await manualImportItemD(id, 0);
    const second = await manualImportItemD(id, 1);
    expect(first).not.toBe(second);
    expect(await apply()).toEqual({
      diff: { created: [first, second], updated: [], hidden: [], unchanged: [] },
    });
    // Only the first row's product was published: the second is still created, under its id.
    listing({ d: first, title: 'Latte', createdAt: NOW - 10 });
    expect(await apply()).toEqual({
      diff: { created: [second], updated: [first], hidden: [], unchanged: [] },
    });
    listing({ d: second, title: 'Latte', createdAt: NOW - 9 });
    expect(await apply()).toEqual({
      diff: { created: [], updated: [first, second], hidden: [], unchanged: [] },
    });
  });

  it('a renamed product an earlier import created never blocks a row made new by hand (round 6 A)', async () => {
    const { listing, ready, call } = await admin();
    listing({ d: 'latte', title: 'Latte' });
    listing({ d: await importItemD('Latte', '', 0), title: 'Mocha' });
    const id = await ready([row('Latte')]);
    expect(
      await call('POST', `/v1/admin/imports/${id}/apply`, {
        rows: [{ index: 0, match: null }],
        dryRun: true,
      }),
    ).toEqual({
      status: 200,
      body: {
        diff: { created: [await manualImportItemD(id, 0)], updated: [], hidden: [], unchanged: [] },
      },
    });
  });

  it('another row matched by hand to the product a row made new was paired with is not refused (round 6 A)', async () => {
    const { listing, ready, call } = await admin();
    listing({ d: 'latte', title: 'Latte', createdAt: NOW - 40 });
    listing({ d: 'tea', title: 'Tea', createdAt: NOW - 39 });
    const id = await ready([row('Latte'), row('Tea'), row('Latte', { d: 'stated' })]);
    expect(
      await call('POST', `/v1/admin/imports/${id}/apply`, {
        rows: [
          { index: 0, match: null },
          { index: 1, match: 'latte' },
        ],
        dryRun: true,
      }),
    ).toEqual({
      status: 200,
      body: {
        diff: {
          created: [await manualImportItemD(id, 0), 'stated'],
          updated: ['latte'],
          hidden: [],
          unchanged: [],
        },
      },
    });
  });

  it('two rows matched to one existing product are still refused', async () => {
    const { listing, ready, call } = await admin();
    listing({ d: 'latte', title: 'Latte' });
    const id = await ready([row('Latte'), row('Tea')]);
    expect(
      await call('POST', `/v1/admin/imports/${id}/apply`, {
        rows: [{ index: 1, match: 'latte' }],
        dryRun: true,
      }),
    ).toEqual({
      status: 400,
      body: { error: 'import_rows', problems: [{ index: 1, error: 'same_product_twice' }] },
    });
  });

  it('a row the plan already makes new takes its own id when made new by hand; a retry creates nothing (round 8 F1)', async () => {
    const { listing, ready, call } = await admin();
    listing({ d: 'latte', title: 'Latte', createdAt: NOW - 40 });
    const id = await ready([row('Latte'), row('Latte')]);
    const planned = await importItemD('Latte', '', 1);
    const fresh = await manualImportItemD(id, 1);
    expect((await call('GET', `/v1/admin/imports/${id}`)).body.plan).toEqual([
      { kind: 'update', d: 'latte' },
      { kind: 'new', d: planned },
    ]);
    const apply = async () =>
      (
        await call('POST', `/v1/admin/imports/${id}/apply`, {
          rows: [{ index: 1, match: null }],
          dryRun: true,
        })
      ).body;
    expect(await apply()).toEqual({
      diff: { created: [fresh], updated: ['latte'], hidden: [], unchanged: [] },
    });
    // The first Apply published row 1's product, then the sync failed: the retry updates it.
    listing({ d: fresh, title: 'Latte', createdAt: NOW - 10 });
    expect(await apply()).toEqual({
      diff: { created: [], updated: ['latte', fresh], hidden: [], unchanged: [] },
    });
  });

  it('as planned, a row the plan makes new is paired on a retry with the product it created (round 8 F1)', async () => {
    const { listing, ready, call } = await admin();
    listing({ d: 'latte', title: 'Latte', createdAt: NOW - 40 });
    const id = await ready([row('Latte'), row('Latte')]);
    const planned = await importItemD('Latte', '', 1);
    const apply = async () =>
      (await call('POST', `/v1/admin/imports/${id}/apply`, { rows: [], dryRun: true })).body;
    expect(await apply()).toEqual({
      diff: { created: [planned], updated: ['latte'], hidden: [], unchanged: [] },
    });
    listing({ d: planned, title: 'Latte', createdAt: NOW - 10 });
    expect(await apply()).toEqual({
      diff: { created: [], updated: ['latte', planned], hidden: [], unchanged: [] },
    });
  });

  it('a row stating its own id keeps it when made new by hand; a retry creates nothing (round 8 F1)', async () => {
    const { listing, ready, call } = await admin();
    const id = await ready([row('Latte', { d: 'x-1' })]);
    const apply = async () =>
      (
        await call('POST', `/v1/admin/imports/${id}/apply`, {
          rows: [{ index: 0, match: null }],
          dryRun: true,
        })
      ).body;
    expect(await apply()).toEqual({
      diff: { created: ['x-1'], updated: [], hidden: [], unchanged: [] },
    });
    listing({ d: 'x-1', title: 'Latte' });
    expect(await apply()).toEqual({
      diff: { created: [], updated: ['x-1'], hidden: [], unchanged: [] },
    });
  });

  it('a row whose earlier write is listed updates it with the default choice too: a reload during publishing, then a failed sync (round 9)', async () => {
    const { listing, ready, call } = await admin();
    listing({ d: 'latte', title: 'Latte', createdAt: NOW - 40 });
    const id = await ready([row('Latte')]);
    const fresh = await manualImportItemD(id, 0);
    const apply = async (rows: unknown[]) =>
      (await call('POST', `/v1/admin/imports/${id}/apply`, { rows, dryRun: true })).body;
    // The merchant made the row new; the Apply published it, then the page was reloaded while
    // it published (the choice is lost) and the sync failed.
    expect(await apply([{ index: 0, match: null }])).toEqual({
      diff: { created: [fresh], updated: [], hidden: [], unchanged: [] },
    });
    listing({ d: fresh, title: 'Latte', createdAt: NOW - 10 });
    expect((await call('GET', `/v1/admin/imports/${id}`)).body.plan).toEqual([
      { kind: 'update', d: 'latte', manual: fresh },
    ]);
    // Apply with the default choice, the row named or not: the row's own product, never latte.
    for (const rows of [[], [{ index: 0 }], [{ index: 0, match: null }]]) {
      expect(await apply(rows), JSON.stringify(rows)).toEqual({
        diff: { created: [], updated: [fresh], hidden: [], unchanged: [] },
      });
    }
    // Only a match picked by hand updates another product.
    expect(await apply([{ index: 0, match: 'latte' }])).toEqual({
      diff: { created: [], updated: ['latte'], hidden: [], unchanged: [] },
    });
  });

  it('refuses a match with no such product', async () => {
    const { ready, call } = await admin();
    const id = await ready([row('Latte')]);
    expect(
      await call('POST', `/v1/admin/imports/${id}/apply`, { rows: [{ index: 0, match: 'nope' }] }),
    ).toEqual({
      status: 400,
      body: { error: 'import_rows', problems: [{ index: 0, error: 'no_such_product' }] },
    });
  });

  it('a dry run publishes nothing and keeps the draft', async () => {
    const { ready, call, published, status } = await admin();
    const id = await ready([row('Latte')]);
    const dry = await call('POST', `/v1/admin/imports/${id}/apply`, { rows: [], dryRun: true });
    expect(dry.status).toBe(200);
    expect(dry.body).toHaveProperty('diff');
    expect(published()).toEqual([]);
    expect(await status(id)).toBe('ready');
  });

  it('a sync that fails leaves the draft ready to apply again', async () => {
    const { ready, call, relay, status, seeded } = await admin();
    const id = await ready([row('Latte')]);
    relay.failPublish = true;
    const applied = await call('POST', `/v1/admin/imports/${id}/apply`, { rows: [] });
    expect(applied.body).toMatchObject({ started: true });
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const [sync] = await seeded.db.query<{ state: string | null }>(
        'select state from catalog_syncs',
      );
      if (sync?.state === 'failed') {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(await status(id)).toBe('ready');
    const shown = await call('GET', `/v1/admin/imports/${id}`);
    expect(shown.body.draft).not.toBeNull();
    // The admin tells a failed Apply from one still publishing.
    expect(shown.body).toMatchObject({ status: 'ready', lastApply: 'failed' });
  });

  it('an import shows its Apply running, then applied; no Apply yet shows none', async () => {
    const { ready, call, relay, status, settled } = await admin();
    const id = await ready([row('Latte')]);
    expect((await call('GET', `/v1/admin/imports/${id}`)).body).toMatchObject({
      status: 'ready',
      lastApply: null,
    });
    let open = () => undefined as void;
    relay.gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    expect((await call('POST', `/v1/admin/imports/${id}/apply`, { rows: [] })).body).toMatchObject({
      started: true,
    });
    expect((await call('GET', `/v1/admin/imports/${id}`)).body).toMatchObject({
      status: 'ready',
      lastApply: 'running',
    });
    open();
    await settled(async () => (await status(id)) === 'applied');
    expect((await call('GET', `/v1/admin/imports/${id}`)).body).toMatchObject({
      status: 'applied',
      lastApply: null,
      draft: null,
    });
  });

  it('an Apply whose instance stopped mid-sync reads failed once its guard lapsed, never running for good', async () => {
    const { ready, call, relay, seeded, status } = await admin();
    const id = await ready([row('Latte')]);
    let open = () => undefined as void;
    relay.gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    await call('POST', `/v1/admin/imports/${id}/apply`, { rows: [] });
    // The instance is gone: its guard is no longer renewed and lapses.
    await seeded.db.query('update catalog_syncs set expires_at = $1', [NOW]);
    expect((await call('GET', `/v1/admin/imports/${id}`)).body).toMatchObject({
      status: 'ready',
      lastApply: 'failed',
    });
    relay.failPublish = true;
    open();
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const [sync] = await seeded.db.query<{ state: string | null }>(
        'select state from catalog_syncs',
      );
      if (sync?.state === 'failed') {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(await status(id)).toBe('ready');
  });

  it('an Apply records its sync in the transaction that starts it: never one without the other (round 3 F11)', async () => {
    const { ready, call, relay, seeded, imports, status, settled } = await admin();
    const id = await ready([row('Latte')]);
    relay.failPublish = true;
    await call('POST', `/v1/admin/imports/${id}/apply`, { rows: [] });
    await settled(async () => {
      const [sync] = await seeded.db.query<{ state: string | null }>(
        'select state from catalog_syncs',
      );
      return sync?.state === 'failed';
    });
    const [first] = await seeded.db.query<{ sync_id: string }>('select sync_id from catalog_syncs');
    // The re-apply's record fails: the sync's start is rolled back with it.
    const startApply = imports.startApply.bind(imports);
    imports.startApply = async () => {
      throw new Error('lost');
    };
    await call('POST', `/v1/admin/imports/${id}/apply`, { rows: [] }).catch(() => undefined);
    const [after] = await seeded.db.query<{ sync_id: string; state: string }>(
      'select sync_id, state from catalog_syncs',
    );
    expect(after).toMatchObject({ sync_id: first?.sync_id, state: 'failed' });
    imports.startApply = startApply;
    // A re-apply that starts reads running at once, never the last Apply's failure.
    let open = () => undefined as void;
    relay.gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    relay.failPublish = false;
    await call('POST', `/v1/admin/imports/${id}/apply`, { rows: [] });
    expect((await call('GET', `/v1/admin/imports/${id}`)).body).toMatchObject({
      status: 'ready',
      lastApply: 'running',
    });
    open();
    await settled(async () => (await status(id)) === 'applied');
    expect(await status(id)).toBe('applied');
  });

  it('a sync that published everything closes the draft when it is read, should its own close not have run', async () => {
    const { ready, call, seeded, store, imports } = await admin();
    const id = await ready([row('Latte')]);
    const other = await ready([row('Tea')]);
    await imports.startApply(store.owner, id, 'sync-1');
    await imports.startApply(store.owner, other, 'sync-0');
    await seeded.db.query(
      `insert into catalog_syncs (owner, holder, expires_at, state, diff, sync_id)
       values ($1, null, 0, 'done', '{}'::jsonb, 'sync-1')`,
      [store.owner],
    );
    expect((await call('GET', `/v1/admin/imports/${id}`)).body).toMatchObject({
      status: 'applied',
      lastApply: null,
      draft: null,
    });
    // Its sync was followed by another one of the store: it ended without closing the draft.
    expect((await call('GET', `/v1/admin/imports/${other}`)).body).toMatchObject({
      status: 'ready',
      lastApply: 'failed',
    });
  });

  it('an import no longer ready reads no last Apply, whatever its sync did; only a ready one records one (S4, S11)', async () => {
    const { ready, call, seeded, store, imports } = await admin();
    const id = await ready([row('Latte')]);
    expect(await imports.startApply(store.owner, id, 'sync-1')).toBe(true);
    await seeded.db.query(
      `insert into catalog_syncs (owner, holder, expires_at, state, diff, sync_id)
       values ($1, null, 0, 'failed', '{}'::jsonb, 'sync-1')`,
      [store.owner],
    );
    expect((await call('GET', `/v1/admin/imports/${id}`)).body).toMatchObject({
      status: 'ready',
      lastApply: 'failed',
    });
    expect((await call('POST', `/v1/admin/imports/${id}/discard`)).status).toBe(200);
    expect((await call('GET', `/v1/admin/imports/${id}`)).body).toMatchObject({
      status: 'discarded',
      lastApply: null,
    });
    // A discarded import takes no Apply record.
    expect(await imports.startApply(store.owner, id, 'sync-2')).toBe(false);
    expect((await imports.get(store.owner, id))?.applySyncId).toBe('sync-1');
  });

  it('a row that leaves a strict field whose tags the listing lost is refused, never republished', async () => {
    const { ready, call, relay, store, published } = await admin({ schema: STRICT_SCHEMA });
    const template = buildCatalogItemEvent({
      d: 'latte',
      title: 'Latte',
      description: 'Kept.',
      price: { amount: '4', currency: 'USD' },
      createdAt: NOW - 40,
    });
    // 90 attr tags, then the strict field's: its 91st, past what a reader keeps.
    const tags = [
      ...template.tags,
      ...Array.from({ length: 90 }, (_unused, index) => ['attr', `f${index}`, 'x']),
      ['attr', 'allergens', 'milk'],
    ];
    relay.events.push(finalizeEvent({ ...template, tags }, store.catalogSecret));
    const id = await ready([row('Latte', { price: '4.5' })]);
    expect((await call('GET', `/v1/admin/imports/${id}`)).body.plan).toEqual([
      { kind: 'update', d: 'latte' },
    ]);
    expect(await call('POST', `/v1/admin/imports/${id}/apply`, { rows: [] })).toEqual({
      status: 400,
      body: {
        error: 'import_rows',
        problems: [{ index: 0, error: 'strict_lost', names: ['allergens'] }],
      },
    });
    expect(published()).toEqual([]);
  });

  it('an import updating a product that carries a since-retired value elsewhere applies', async () => {
    const { ready, call, relay, store, published, settled, status } = await admin({
      schema: STRICT_SCHEMA,
    });
    relay.events.push(
      finalizeEvent(
        buildCatalogItemEvent({
          d: 'latte',
          title: 'Latte',
          description: 'Kept.',
          price: { amount: '4', currency: 'USD' },
          attrs: [{ name: 'allergens', value: 'soy' }],
          fieldNames: ['allergens'],
          createdAt: NOW - 40,
        }),
        store.catalogSecret,
      ),
    );
    const id = await ready([row('Latte', { price: '4.5' })]);
    const applied = await call('POST', `/v1/admin/imports/${id}/apply`, { rows: [] });
    expect(applied.body).toMatchObject({ started: true });
    await settled(async () => (await status(id)) === 'applied');
    const latte = published().find(
      (event) => event.tags.find((tag) => tag[0] === 'd')?.[1] === 'latte',
    );
    // The retired value stays as the relay had it; the price is the draft's.
    expect(latte?.tags).toContainEqual(['attr', 'allergens', 'soy']);
    expect(parseCatalogItem(latte as NostrEvent, { now: NOW })?.price.amount).toBe('4.5');
    // A writer's own value is still checked against the schema.
    const own = await ready([row('Latte', { attrs: [{ name: 'allergens', values: ['soy'] }] })]);
    expect(
      await call('POST', `/v1/admin/imports/${own}/apply`, {
        rows: [
          {
            index: 0,
            decisions: { strictValues: { allergens: ['soy'] }, conflicts: { allergens: 'draft' } },
          },
        ],
        dryRun: true,
      }),
    ).toMatchObject({ status: 400, body: { error: 'invalid_values' } });
  });

  it('a model-read value nobody ticked is never published: a row choice with no decisions writes none (5.5)', async () => {
    const { ready, call, published, settled, status } = await admin({ schema: STRICT_SCHEMA });
    const id = await ready([row('Muffin', { attrs: [{ name: 'allergens', values: ['milk'] }] })]);
    const applied = await call('POST', `/v1/admin/imports/${id}/apply`, { rows: [{ index: 0 }] });
    expect(applied.body).toMatchObject({ started: true });
    await settled(async () => (await status(id)) === 'applied');
    const muffin = published().find(
      (event) => parseCatalogItem(event as NostrEvent, { now: NOW })?.title === 'Muffin',
    );
    expect(muffin).toBeDefined();
    expect(muffin?.tags.filter((tag) => tag[0] === 'attr' && tag[1] === 'allergens')).toEqual([]);
  });

  it("an Askr CSV's own strict value is published as written when Apply sends no decisions (5.5)", async () => {
    const { ready, call, published, settled, status } = await admin({ schema: STRICT_SCHEMA });
    const id = await ready([
      {
        ...row('Muffin', { attrs: [{ name: 'allergens', values: ['none'] }] }),
        accepted: { allergens: ['none'] },
      },
    ]);
    const applied = await call('POST', `/v1/admin/imports/${id}/apply`, { rows: [] });
    expect(applied.body).toMatchObject({ started: true });
    await settled(async () => (await status(id)) === 'applied');
    const muffin = published().find(
      (event) => parseCatalogItem(event as NostrEvent, { now: NOW })?.title === 'Muffin',
    );
    expect(muffin?.tags.filter((tag) => tag[0] === 'attr' && tag[1] === 'allergens')).toEqual([
      ['attr', 'allergens', 'none'],
    ]);
  });

  it('a relay that cannot be read stops the apply', async () => {
    const { ready, call, relay } = await admin();
    const id = await ready([row('Latte')]);
    relay.query = async () => {
      throw new Error('relay down');
    };
    expect(await call('POST', `/v1/admin/imports/${id}/apply`, { rows: [] })).toEqual({
      status: 503,
      body: { error: 'not_ready' },
    });
  });

  it('discards only a ready draft', async () => {
    const { ready, call, upload } = await admin();
    const id = await ready([row('Latte')]);
    const queued = await call('POST', '/v1/admin/imports', { uploads: [await upload()] });
    expect(await call('POST', `/v1/admin/imports/${queued.body.id as string}/discard`)).toEqual({
      status: 409,
      body: { error: 'not_ready' },
    });
    expect(await call('POST', `/v1/admin/imports/${id}/discard`)).toEqual({
      status: 200,
      body: { status: 'discarded' },
    });
    expect((await call('GET', `/v1/admin/imports/${id}`)).body).toMatchObject({
      status: 'discarded',
      draft: null,
    });
  });
});

describe('the listings an import plans against (5.4, NIP-01, NIP-09)', () => {
  const store = syntheticStore();
  const product = (d: string, title: string, createdAt: number, secret = store.catalogSecret) =>
    finalizeEvent(
      buildCatalogItemEvent({
        d,
        title,
        price: { amount: '4', currency: 'USD' },
        createdAt,
      }),
      secret,
    );
  const deletion = (d: string, createdAt: number, secret = store.catalogSecret) =>
    finalizeEvent(
      {
        kind: 5,
        created_at: createdAt,
        tags: [['a', `${KIND_PRODUCT}:${store.catalogKey}:${d}`]],
        content: '',
      },
      secret,
    );
  /** A copy whose signature no longer matches (no cached verification carried over). */
  const forged = (event: NostrEvent, change: Partial<NostrEvent>): NostrEvent =>
    JSON.parse(JSON.stringify({ ...event, ...change })) as NostrEvent;
  /** A client that answers every event, whatever the filter asks. */
  const read = (events: NostrEvent[]) =>
    catalogListings(
      { query: async () => events, publish: async () => undefined },
      store.catalogKey,
    );

  it('of two versions dated the same second, the one with the lower id', async () => {
    const left = product('tie', 'Left', NOW);
    const right = product('tie', 'Right', NOW);
    const lower = left.id < right.id ? left : right;
    for (const events of [
      [left, right],
      [right, left],
    ]) {
      expect((await read(events)).items.get('tie')?.title).toBe(
        lower.id === left.id ? 'Left' : 'Right',
      );
    }
    // A newer version wins whatever its id.
    const newer = product('tie', 'Newer', NOW + 1);
    expect((await read([left, newer, right])).items.get('tie')?.title).toBe('Newer');
  });

  it('a deletion dated at the listing or after it deletes it; an older one does not', async () => {
    const listings = await read([
      product('same', 'Same', NOW),
      deletion('same', NOW),
      product('older', 'Older', NOW),
      deletion('older', NOW - 1),
    ]);
    expect(listings.items.has('same')).toBe(false);
    expect(listings.items.get('older')?.title).toBe('Older');
  });

  it('ignores forged events and events of another key, listings and deletions alike', async () => {
    const stranger = generateSecretKey();
    const genuine = product('real', 'Real', NOW);
    const listings = await read([
      genuine,
      forged(product('real', 'Newer', NOW + 5), { content: 'changed' }),
      product('real', 'Stranger', NOW + 6, stranger),
      forged(deletion('real', NOW + 7), { content: 'changed' }),
      deletion('real', NOW + 8, stranger),
      // Another key's event claiming K as its author: its signature no longer matches.
      forged(product('other', 'Other', NOW + 9, stranger), { pubkey: store.catalogKey }),
    ]);
    expect(listings.items.get('real')?.title).toBe('Real');
    expect(listings.items.has('other')).toBe(false);
  });
});
