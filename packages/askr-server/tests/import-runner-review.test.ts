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

/**
 * What one extraction call reserves (5.8), worked out apart from the code under test: one token
 * for each UTF-8 byte of its system prompt and text blocks, 6 000 tokens an image, 16 a message
 * and 8 a block (system, content and tool spec), at 1 USD a million (input and cache write cost
 * the same here); plus its 16 000 answer tokens at 1 USD a million.
 */
function oneCallEstimate(request: TurnRequest): Decimal {
  const encoder = new TextEncoder();
  const blocks = request.messages.flatMap((message) => message.content);
  const bytes = [
    ...request.system.map((block) => block.text),
    ...blocks.flatMap((block) => (block.type === 'text' ? [block.text] : [])),
  ].reduce((total, part) => total + encoder.encode(part).length, 0);
  const images = blocks.filter((block) => block.type === 'image').length;
  const framing =
    request.messages.length * 16 +
    (request.system.length + blocks.length + request.tools.length) * 8;
  const input = bytes + images * 6_000 + framing;
  expect(request.maxTokens).toBe(16_000);
  return new Decimal(input).plus(request.maxTokens).div(1_000_000);
}

/** A one-page, one-font PDF with a text layer holding `line`. */
function pdfOf(line: string): Uint8Array {
  const stream = `BT /F1 14 Tf 20 150 Td (${line}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(out.length);
    out += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets
    .map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`)
    .join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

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

  it("a call whose price is unknown (a network error) is charged one call's estimate, not the cap", async () => {
    const data = await setup();
    const { id } = await data.queue({ bytes: text('Soup 5'), type: 'text/plain' });
    const provider = model(() => {
      throw new Error('socket hang up');
    });
    await data.runner(provider, { maxUsd: '0.3' }).tick();
    const [request] = provider.requests;
    if (request === undefined) {
      throw new Error('no call');
    }
    const estimate = oneCallEstimate(request).toString();
    expect(new Decimal(estimate).lessThan('0.3')).toBe(true);
    expect(await data.view(id)).toMatchObject({ status: 'failed', cost: estimate });
    expect(await data.jobs.used(data.store.owner, NOW)).toEqual({ spent: estimate, reserved: '0' });
  });

  it('on Free (a 0.50 job budget), after 0.01 spent, an import still reserves one call and runs', async () => {
    const data = await setup('0.5');
    const earlier = {
      jobId: 'earlier',
      attempt: 1,
      owner: data.store.owner,
      kind: 'import' as const,
    };
    expect(await data.jobs.reserve(earlier, '0.01', NOW + 60, NOW)).toBe(true);
    await data.jobs.settle(earlier, '0.01');
    const { id } = await data.queue({ bytes: text('Soup 5'), type: 'text/plain' });
    const provider = model(() => ({}));
    // The default per-import cap (0.5) no longer fits what is left (0.49): one call's estimate does.
    await data.runner(provider, { maxUsd: '0.5' }).tick();
    expect(provider.requests).toHaveLength(1);
    expect(await data.view(id)).toMatchObject({ status: 'ready', cost: CALL_COST });
    expect(await data.jobs.used(data.store.owner, NOW)).toEqual({
      spent: new Decimal('0.01').plus(CALL_COST).toString(),
      reserved: '0',
    });
  });

  it("refuses a call whose estimate does not fit the store's job budget left: no call is made", async () => {
    // 0.015 left: one call's estimate (16 000 answer tokens alone are 0.016) does not fit.
    const data = await setup('0.015');
    const { id } = await data.queue({ bytes: text('Soup 5'), type: 'text/plain' });
    const provider = model(() => ({}));
    await data.runner(provider).tick();
    expect(provider.requests).toHaveLength(0);
    expect(await data.view(id)).toMatchObject({ status: 'failed', error: 'budget', cost: '0' });
    expect(await data.jobs.used(data.store.owner, NOW)).toEqual({ spent: '0', reserved: '0' });
  });

  it("reserves one call's estimate, the same for an image (6 000 tokens) and for text", async () => {
    const data = await setup();
    const png = new Uint8Array(
      await sharp({ create: { width: 40, height: 30, channels: 3, background: '#123456' } })
        .png()
        .toBuffer(),
    );
    await data.queue(
      { bytes: png, type: 'image/png' },
      { bytes: text('Soup 5'), type: 'text/plain' },
    );
    const reserved: string[] = [];
    const reserve = data.jobs.reserve.bind(data.jobs);
    data.jobs.reserve = async (attempt, amount, until, now) => {
      reserved.push(amount);
      return reserve(attempt, amount, until, now);
    };
    const provider = model(() => ({}));
    await data.runner(provider).tick();
    expect(reserved).toEqual(
      provider.requests.map((request) => oneCallEstimate(request).toString()),
    );
    expect(reserved).toHaveLength(2);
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
    expect(charged(new LlmError('over', undefined, new Decimal('1')))).toBe('1');
    expect(chargeOf({ cost: new Decimal('0.05') }, reserved).toString()).toBe('0.05');
    expect(chargeOf({ cost: new Decimal('0.75') }, reserved).toString()).toBe('0.75');
  });

  it('a call that costs more than its estimate is charged in full and logged', async () => {
    const data = await setup();
    const { id } = await data.queue({ bytes: text('Soup 5'), type: 'text/plain' });
    // The stub bills 100 000 answer tokens, far past the 16 000 the estimate counts: an
    // estimator miss, under a cap (0.5) that holds it.
    const usage = { ...USAGE, outputTokens: 100_000 };
    const provider = model(() => ({ usage }));
    const logs: string[] = [];
    await data.runner(provider, { log: (message) => logs.push(message) }).tick();
    const [request] = provider.requests;
    if (request === undefined) {
      throw new Error('no call');
    }
    const estimate = oneCallEstimate(request).toString();
    const charged = '0.11';
    expect(new Decimal(charged).greaterThan(estimate)).toBe(true);
    expect(await data.view(id)).toMatchObject({ status: 'ready', cost: charged });
    expect(await data.jobs.used(data.store.owner, NOW)).toEqual({ spent: charged, reserved: '0' });
    expect(logs).toContain(`import ${id}: a call cost ${charged}, over its ${estimate} estimate`);
  });

  it('a call that costs no more than its estimate is not logged', async () => {
    const data = await setup();
    await data.queue({ bytes: text('Soup 5'), type: 'text/plain' });
    const logs: string[] = [];
    await data
      .runner(
        model(() => ({})),
        { log: (message) => logs.push(message) },
      )
      .tick();
    expect(logs).toEqual([]);
  });

  it('stops at the per-job cap: no call past it', async () => {
    // 151 lines: two calls of at most 150 units.
    const lines = Array.from({ length: 151 }, (_unused, index) => `Dish ${index}`).join('\n');
    const uncapped = await setup();
    await uncapped.queue({ bytes: text(lines), type: 'text/plain' });
    const both = model(() => ({}));
    await uncapped.runner(both).tick();
    expect(both.requests).toHaveLength(2);
    const [first] = both.requests;
    if (first === undefined) {
      throw new Error('no call');
    }
    // A cap that holds the first call's full estimate; after its 0.011, not even one unit fits.
    const cap = oneCallEstimate(first).plus('0.001').toString();
    const data = await setup();
    const { id } = await data.queue({ bytes: text(lines), type: 'text/plain' });
    const provider = model(() => ({}));
    await data.runner(provider, { maxUsd: cap }).tick();
    expect(provider.requests).toHaveLength(1);
    expect(await data.view(id)).toMatchObject({
      status: 'failed',
      error: 'budget',
      cost: CALL_COST,
    });
  });
});

/** The units an extraction request sends: its `[n]` lines. */
function unitsSent(request: TurnRequest): number {
  const [block] = request.messages[0]?.content ?? [];
  return block?.type === 'text' ? (block.text.match(/^\[\d+\] /gmu) ?? []).length : 0;
}

describe('a call whose estimate does not fit is made smaller (5.8, F6)', () => {
  // 150 long lines: one call's estimate is well above half of them.
  const lines = Array.from({ length: 150 }, (_unused, index) => `Dish ${index} ${'x'.repeat(200)}`);
  /** The stub bills almost nothing, so what is left barely moves between calls. */
  const tiny = { inputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1 };

  async function fullEstimate(): Promise<Decimal> {
    const data = await setup();
    await data.queue({ bytes: text(lines.join('\n')), type: 'text/plain' });
    const provider = model(() => ({ usage: tiny }));
    await data.runner(provider).tick();
    const [request] = provider.requests;
    if (request === undefined || provider.requests.length !== 1 || unitsSent(request) !== 150) {
      throw new Error('expected one call of 150 units');
    }
    return oneCallEstimate(request);
  }

  it("an import whose first call does not fit the cap or the store's budget runs in halves within it", async () => {
    const limit = (await fullEstimate()).minus('0.001');
    for (const where of ['cap', 'budget'] as const) {
      const data = await setup(where === 'budget' ? limit.toString() : '1');
      const { id } = await data.queue({ bytes: text(lines.join('\n')), type: 'text/plain' });
      const reserved: string[] = [];
      const reserve = data.jobs.reserve.bind(data.jobs);
      data.jobs.reserve = async (attempt, amount, until, now) => {
        const held = await reserve(attempt, amount, until, now);
        if (held) {
          reserved.push(amount);
        }
        return held;
      };
      const provider = model(() => ({ usage: tiny }));
      await data
        .runner(provider, where === 'cap' ? { maxUsd: limit.toString() } : { maxUsd: '0.5' })
        .tick();
      expect(provider.requests.map((request) => unitsSent(request))).toEqual([75, 75]);
      // Each call reserved its full estimate, and every one fit what was left.
      expect(reserved).toEqual(
        provider.requests.map((request) => oneCallEstimate(request).toString()),
      );
      expect(reserved.every((amount) => new Decimal(amount).lessThanOrEqualTo(limit))).toBe(true);
      const view = await data.view(id);
      expect(view.status).toBe('ready');
      expect(view.draft?.files).toEqual([{ index: 0, units: 150, images: 0 }]);
      const used = await data.jobs.used(data.store.owner, NOW);
      expect(new Decimal(used.spent).lessThanOrEqualTo(limit)).toBe(true);
      expect(used.reserved).toBe('0');
    }
  });

  it('stops with budget when even a single unit does not fit: no call is made', async () => {
    // 0.015 left: one unit's estimate (16 000 answer tokens alone are 0.016) does not fit.
    const data = await setup('0.015');
    const { id } = await data.queue({ bytes: text('Soup 5\nTea 2'), type: 'text/plain' });
    const asked: string[] = [];
    const reserve = data.jobs.reserve.bind(data.jobs);
    data.jobs.reserve = async (attempt, amount, until, now) => {
      asked.push(amount);
      return reserve(attempt, amount, until, now);
    };
    const provider = model(() => ({}));
    await data.runner(provider).tick();
    // Both units, then one: the second is smaller, and then the job stops.
    expect(asked).toHaveLength(2);
    expect(new Decimal(asked[1] ?? '0').lessThan(asked[0] ?? '0')).toBe(true);
    expect(provider.requests).toHaveLength(0);
    expect(await data.view(id)).toMatchObject({ status: 'failed', error: 'budget', cost: '0' });
    expect(await data.jobs.used(data.store.owner, NOW)).toEqual({ spent: '0', reserved: '0' });
  });

  it('stops with budget when an image does not fit what is left', async () => {
    const data = await setup('0.02');
    const png = new Uint8Array(
      await sharp({ create: { width: 40, height: 30, channels: 3, background: '#123456' } })
        .png()
        .toBuffer(),
    );
    const { id } = await data.queue({ bytes: png, type: 'image/png' });
    const provider = model(() => ({}));
    await data.runner(provider).tick();
    expect(provider.requests).toHaveLength(0);
    expect(await data.view(id)).toMatchObject({ status: 'failed', error: 'budget', cost: '0' });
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

  it('never accepts a value the model read, strict or plain, whatever its evidence (5.5)', async () => {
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
    expect((await data.view(id)).draft?.rows.map((row) => row.accepted)).toEqual([{}]);
  });

  it('pre-accepts no strict value read from text, a PDF, an XLSX or a photo (5.5)', async () => {
    const data = await setup();
    const png = new Uint8Array(
      await sharp({ create: { width: 40, height: 30, channels: 3, background: '#123456' } })
        .png()
        .toBuffer(),
    );
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet('Menu').addRow(['Latte', 4.5, 'contains milk']);
    const xlsx = new Uint8Array(await workbook.xlsx.writeBuffer());
    const { id } = await data.queue(
      { bytes: text('Latte 4.50 contains milk'), type: 'text/plain' },
      { bytes: pdfOf('Latte 4.50 contains milk'), type: 'application/pdf' },
      { bytes: xlsx, type: 'application/zip' },
      { bytes: png, type: 'image/png' },
    );
    // Every call reads one product with a strict value stated outright, and `none` too.
    const provider = model(() => ({
      text: JSON.stringify({
        items: [
          {
            title: 'Latte',
            unit: 0,
            attrs: [{ name: 'allergens', values: ['milk', 'none'], evidence: 'contains milk' }],
          },
        ],
      }),
    }));
    await data.runner(provider).tick();
    const rows = (await data.view(id)).draft?.rows ?? [];
    expect((await data.view(id)).draft?.files.map((file) => file.error)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(rows).toHaveLength(4);
    expect(rows.map((row) => row.accepted)).toEqual([{}, {}, {}, {}]);
    // The values stay offered for the merchant to tick, with the words they came from.
    expect(rows.map((row) => row.item.attrs[0]?.values)).toEqual([
      ['milk', 'none'],
      ['milk', 'none'],
      ['milk', 'none'],
      ['milk', 'none'],
    ]);
    // The text layers are shown as the source line; the photo has none.
    expect(rows.map((row) => row.source === undefined)).toEqual([false, false, false, true]);
    expect(rows[0]?.item.attrs[0]?.evidence).toBe('contains milk');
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

  it('an Askr CSV takes a strict none as written too (decision 3)', async () => {
    const data = await setup();
    const csv = text('d,title,price,currency,attr:allergens\nwater,Water,1,USD,none\n');
    const { id } = await data.queue({ bytes: csv, type: 'text/plain' });
    await data.runner(undefined).tick();
    const [row] = (await data.view(id)).draft?.rows ?? [];
    expect(row?.accepted).toEqual({ allergens: ['none'] });
  });
});
