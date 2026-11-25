import { fileURLToPath } from 'node:url';
import { FieldSchemaInputSchema, effectiveFieldSchema } from '@elisym/askr';
import {
  LlmError,
  type LlmProvider,
  type TurnRequest,
  type TurnResponse,
} from '@elisym/askr-agent';
import Decimal from 'decimal.js-light';
import ExcelJS from 'exceljs';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { chargeOf } from '../src/imports/job-run';
import { type ImportDraft, type ImportRunnerDeps, ImportRunner } from '../src/imports/runner';
import { ParserPool } from '../src/parser/pool';
import { BlobStore } from '../src/state/blobs';
import { ImportDirectory } from '../src/state/imports';
import { JobBudget } from '../src/state/job-budget';
import { HOLDER, NOW, stateWith, storeRecord, syntheticStore } from './fixtures';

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
      {
        name: 'spicy',
        label: 'Spicy',
        type: 'enum',
        values: [
          { id: 'hot', label: 'Hot' },
          { id: 'mild', label: 'Mild' },
        ],
      },
    ],
  }),
);
const text = (value: string) => new TextEncoder().encode(value);
/** 10 000 input and 1 000 output tokens at 1 USD a million each. */
const CALL_COST = '0.011';
const USAGE = {
  inputTokens: 10_000,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 1_000,
};

type Answer = (request: TurnRequest) => Promise<Partial<TurnResponse>> | Partial<TurnResponse>;

function model(answer: Answer): LlmProvider & { requests: TurnRequest[] } {
  const requests: TurnRequest[] = [];
  return {
    model: 'stub',
    requests,
    async turn(request) {
      requests.push(request);
      return {
        text: '{"items": []}',
        toolCalls: [],
        usage: USAGE,
        stopReason: 'end_turn',
        ...(await answer(request)),
      };
    },
  };
}

async function setup(budget = '1') {
  const store = syntheticStore();
  const seeded = await stateWith([storeRecord(store)]);
  await seeded.db.query('update tiers set job_budget_usd = $1', [budget]);
  await seeded.state.acquireLeases(HOLDER, NOW, 3_600);
  const blobs = new BlobStore(seeded.db);
  const imports = new ImportDirectory(seeded.db);
  const jobs = new JobBudget(seeded.db);
  /** A queued import of these files; its id. */
  const queue = async (...files: { bytes: Uint8Array; type: string }[]) => {
    const ids: string[] = [];
    for (const file of files) {
      ids.push((await blobs.put(store.owner, 'upload', file.bytes, file.type, NOW)).id);
    }
    const created = await imports.create(store.owner, ids, NOW);
    if (!('id' in created)) {
      throw new Error(created.refused);
    }
    return { id: created.id, uploads: ids };
  };
  const runner = (
    provider: LlmProvider | undefined,
    overrides: Partial<ImportRunnerDeps> & { maxUsd?: string } = {},
  ) =>
    new ImportRunner({
      imports,
      blobs,
      parser: new ParserPool({ entry: ENTRY, requireOomAdjust: false }),
      jobs,
      ...(provider === undefined
        ? {}
        : { model: { provider, price: PRICE, maxUsd: overrides.maxUsd ?? '0.5' } }),
      storeFor: () => ({ schema: SCHEMA, language: 'en', currency: 'USD' }),
      holder: HOLDER,
      now: () => NOW,
      ...overrides,
    });
  const view = async (id: string) => {
    const found = await imports.get(store.owner, id);
    return { ...found, draft: found?.draft as ImportDraft | null };
  };
  return { store, seeded, blobs, imports, jobs, queue, runner, view };
}

describe('the import runner charges what a call cost (5.8, F1)', () => {
  it('a cut-off answer (max_tokens) is charged its price, the job fails', async () => {
    const data = await setup();
    const { id } = await data.queue({ bytes: text('Soup 5'), type: 'text/plain' });
    await data.runner(model(() => ({ stopReason: 'max_tokens' }))).tick();
    expect(await data.view(id)).toMatchObject({
      status: 'failed',
      error: 'extraction_failed',
      cost: CALL_COST,
    });
    expect(await data.jobs.used(data.store.owner, NOW)).toEqual({
      spent: CALL_COST,
      reserved: '0',
    });
  });

  it('an answer that is not the JSON asked for is charged its price', async () => {
    const data = await setup();
    const { id } = await data.queue({ bytes: text('Soup 5'), type: 'text/plain' });
    await data.runner(model(() => ({ text: 'Sorry, no.' }))).tick();
    expect((await data.view(id)).cost).toBe(CALL_COST);
    expect((await data.jobs.used(data.store.owner, NOW)).spent).toBe(CALL_COST);
  });

  it('a call whose price is unknown (the provider threw) is charged its whole reservation', async () => {
    const data = await setup();
    const { id } = await data.queue({ bytes: text('Soup 5'), type: 'text/plain' });
    await data
      .runner(
        model(() => {
          throw new Error('socket hang up');
        }),
        { maxUsd: '0.3' },
      )
      .tick();
    expect(await data.view(id)).toMatchObject({ status: 'failed', cost: '0.3' });
    expect(await data.jobs.used(data.store.owner, NOW)).toEqual({ spent: '0.3', reserved: '0' });
  });

  it('a call the provider refused with an HTTP status (429, 401, 529) is charged nothing', async () => {
    for (const status of [401, 429, 529]) {
      const data = await setup();
      const { id } = await data.queue({ bytes: text('Soup 5'), type: 'text/plain' });
      await data
        .runner(
          model(() => {
            throw new LlmError(`Anthropic request failed with status ${status}`, status);
          }),
          { maxUsd: '0.3' },
        )
        .tick();
      expect(await data.view(id)).toMatchObject({ status: 'failed', cost: '0' });
      expect(await data.jobs.used(data.store.owner, NOW)).toEqual({ spent: '0', reserved: '0' });
    }
  });

  it('chargeOf: a price the error carries wins over its status; no status and no price, the reservation', () => {
    const reserved = new Decimal('0.3');
    const charged = (error: unknown) => chargeOf({ error }, reserved).toString();
    expect(charged(new LlmError('refused', 429))).toBe('0');
    expect(charged(new LlmError('cut off', 200, new Decimal('0.01')))).toBe('0.01');
    expect(charged(new LlmError('unreadable', undefined, new Decimal('0.02')))).toBe('0.02');
    expect(charged(new LlmError('timeout'))).toBe('0.3');
    expect(charged(new Error('socket hang up'))).toBe('0.3');
    expect(charged(new LlmError('over', undefined, new Decimal('1')))).toBe('0.3');
    expect(chargeOf({ cost: new Decimal('0.05') }, reserved).toString()).toBe('0.05');
  });

  it('a call is charged at most what was reserved for it', async () => {
    const data = await setup();
    const { id } = await data.queue({ bytes: text('Soup 5'), type: 'text/plain' });
    await data
      .runner(
        model(() => ({})),
        { maxUsd: '0.005' },
      )
      .tick();
    expect(await data.view(id)).toMatchObject({ status: 'ready', cost: '0.005' });
    expect((await data.jobs.used(data.store.owner, NOW)).spent).toBe('0.005');
  });

  it('stops at the per-job cap: no call past it', async () => {
    const data = await setup();
    // 151 lines: two calls of at most 150 units.
    const lines = Array.from({ length: 151 }, (_unused, index) => `Dish ${index}`).join('\n');
    const { id } = await data.queue({ bytes: text(lines), type: 'text/plain' });
    const provider = model(() => ({}));
    await data.runner(provider, { maxUsd: CALL_COST }).tick();
    expect(provider.requests).toHaveLength(1);
    expect(await data.view(id)).toMatchObject({
      status: 'failed',
      error: 'budget',
      cost: CALL_COST,
    });
    const uncapped = await setup();
    await uncapped.queue({ bytes: text(lines), type: 'text/plain' });
    const both = model(() => ({}));
    await uncapped.runner(both).tick();
    expect(both.requests).toHaveLength(2);
  });
});

describe('the import runner and its lease (5.3, R7, F2)', () => {
  it('claims only stores whose catalog is loaded; one not served goes back, its attempt unspent', async () => {
    const data = await setup();
    const { id } = await data.queue({ bytes: text('Soup 5'), type: 'text/plain' });
    const provider = model(() => ({}));
    expect(await data.runner(provider, { servedOwners: () => [] }).tick()).toBe(false);
    expect(await data.runner(provider, { storeFor: () => undefined }).tick()).toBe(true);
    const [row] = await data.seeded.db.query<{ status: string; attempt: number }>(
      'select status, attempt from imports where id = $1',
      [id],
    );
    expect(row).toEqual({ status: 'queued', attempt: 0 });
    expect(provider.requests).toHaveLength(0);
    await data.runner(provider, { servedOwners: () => [data.store.owner] }).tick();
    expect((await data.view(id)).status).toBe('ready');
  });

  it('renews the lease and moves the reservation deadline while a call runs', async () => {
    const data = await setup();
    const { id } = await data.queue({ bytes: text('Soup 5'), type: 'text/plain' });
    const clock = { now: NOW };
    const deadlines: number[] = [];
    const provider = model(async () => {
      for (let tick = 0; tick < 4; tick += 1) {
        clock.now += 30;
        await new Promise((resolve) => setTimeout(resolve, 40));
        const [reservation] = await data.seeded.db.query<{ deadline: number }>(
          'select deadline from job_reservations',
        );
        deadlines.push(Number(reservation?.deadline));
      }
      return {};
    });
    await data.runner(provider, { renewMs: 10, now: () => clock.now }).tick();
    expect(deadlines.at(-1)).toBeGreaterThan(deadlines[0] ?? Number.POSITIVE_INFINITY);
    expect((await data.view(id)).status).toBe('ready');
  });

  it('a lease lost during a call stops the job before its next call: nothing more is spent', async () => {
    const data = await setup();
    // 151 lines: two calls of at most 150 units.
    const lines = Array.from({ length: 151 }, (_unused, index) => `Dish ${index}`).join('\n');
    await data.queue({ bytes: text(lines), type: 'text/plain' });
    const provider = model(async () => {
      await data.seeded.db.query("update imports set lease_holder = 'thief'");
      await new Promise((resolve) => setTimeout(resolve, 60));
      return {};
    });
    await data.runner(provider, { renewMs: 10 }).tick();
    expect(provider.requests).toHaveLength(1);
    expect(await data.jobs.used(data.store.owner, NOW)).toEqual({
      spent: CALL_COST,
      reserved: '0',
    });
  });

  it('a lost lease stops the job without writing: never marked failed, its draft never saved', async () => {
    const data = await setup();
    const { id } = await data.queue({ bytes: text('Soup 5'), type: 'text/plain' });
    const provider = model(async () => {
      // Another instance takes the job while the call runs.
      await data.seeded.db.query("update imports set lease_holder = 'thief'");
      await new Promise((resolve) => setTimeout(resolve, 60));
      return {};
    });
    await data.runner(provider, { renewMs: 10 }).tick();
    const [row] = await data.seeded.db.query<{ status: string; lease_holder: string }>(
      'select status, lease_holder from imports where id = $1',
      [id],
    );
    expect(row).toEqual({ status: 'running', lease_holder: 'thief' });
    // The call is still charged.
    expect((await data.jobs.used(data.store.owner, NOW)).spent).toBe(CALL_COST);
  });
});

describe('the import runner reads each file (5.1, 5.3, 5.5)', () => {
  it('reports a missing file and one the parser could not read, and goes on', async () => {
    const data = await setup();
    const { id, uploads } = await data.queue(
      { bytes: text('gone'), type: 'text/plain' },
      { bytes: text('%PDF-1.4 broken'), type: 'application/pdf' },
      { bytes: text('Soup 5'), type: 'text/plain' },
    );
    await data.blobs.remove(uploads[0] ?? '');
    await data.runner(model(() => ({}))).tick();
    const found = await data.view(id);
    expect(found.status).toBe('ready');
    expect(found.draft?.files).toEqual([
      { index: 0, units: 0, images: 0, error: 'missing' },
      { index: 1, units: 0, images: 0, error: 'unreadable' },
      { index: 2, units: 1, images: 0 },
    ]);
  });

  it('sends a photo to the model as an image, and an XLSX (a zip) through the sheet reader', async () => {
    const data = await setup();
    const png = new Uint8Array(
      await sharp({ create: { width: 40, height: 30, channels: 3, background: '#123456' } })
        .png()
        .toBuffer(),
    );
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet('Menu').addRow(['Latte', 4.5]);
    const xlsx = new Uint8Array(await workbook.xlsx.writeBuffer());
    const { id } = await data.queue(
      { bytes: png, type: 'image/png' },
      { bytes: xlsx, type: 'application/zip' },
    );
    const provider = model(() => ({}));
    await data.runner(provider).tick();
    const blocks = provider.requests.flatMap((request) => request.messages[0]?.content ?? []);
    expect(blocks.some((block) => block.type === 'image' && block.mediaType === 'image/jpeg')).toBe(
      true,
    );
    expect(
      blocks.some((block) => block.type === 'text' && block.text.includes('[0] Latte | 4.5')),
    ).toBe(true);
    expect((await data.view(id)).draft?.files).toEqual([
      { index: 0, units: 0, images: 1 },
      { index: 1, units: 1, images: 0 },
    ]);
  });

  it('never auto-accepts a value of a plain field, even with evidence', async () => {
    const data = await setup();
    const { id } = await data.queue({
      bytes: text('Curry, very hot, allergens: milk'),
      type: 'text/plain',
    });
    const provider = model(() => ({
      text: JSON.stringify({
        items: [
          {
            title: 'Curry',
            unit: 0,
            attrs: [
              { name: 'spicy', values: ['hot'], evidence: 'very hot' },
              { name: 'allergens', values: ['milk'], evidence: 'allergens: milk' },
            ],
          },
        ],
      }),
    }));
    await data.runner(provider).tick();
    expect((await data.view(id)).draft?.rows.map((row) => row.accepted)).toEqual([
      { allergens: ['milk'] },
    ]);
  });

  it('an Askr CSV takes only strict values as written, a plain field as a draft value', async () => {
    const data = await setup();
    const csv = text(
      'd,title,price,currency,attr:allergens,attr:spicy\nlatte,Latte,4.5,USD,milk,hot\n',
    );
    const { id } = await data.queue({ bytes: csv, type: 'text/plain' });
    await data.runner(undefined).tick();
    const [row] = (await data.view(id)).draft?.rows ?? [];
    expect(row?.accepted).toEqual({ allergens: ['milk'] });
    expect(row?.item.attrs).toEqual([
      { name: 'allergens', values: ['milk'] },
      { name: 'spicy', values: ['hot'] },
    ]);
  });
});
