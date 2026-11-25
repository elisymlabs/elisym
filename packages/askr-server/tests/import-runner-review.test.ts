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
 * The answer cap an extraction request should carry (5.8), worked out apart from the code under
 * test: 8 000 for an image; for text, 400 plus 120 and its characters for each `[n]` unit sent,
 * between 1 000 and 16 000.
 */
function expectedMaxTokens(request: TurnRequest): number {
  const blocks = request.messages.flatMap((message) => message.content);
  if (blocks.some((block) => block.type === 'image')) {
    return 8_000;
  }
  const [block] = blocks;
  const sent =
    block?.type === 'text' ? block.text.split('The source, in numbered units:\n')[1] : '';
  const units = (sent ?? '').split('\n').map((line) => line.replace(/^\[\d+\] /u, ''));
  const wanted = units.reduce((total, unit) => total + 120 + unit.length, 400);
  return Math.min(16_000, Math.max(1_000, wanted));
}

/**
 * What one extraction call reserves (5.8), worked out apart from the code under test: one token
 * for each UTF-8 byte of its system prompt and text blocks, 6 000 tokens an image, 16 a message
 * and 8 a block (system, content and tool spec), at 1 USD a million (input and cache write cost
 * the same here); plus its answer cap (`expectedMaxTokens`) at 1 USD a million.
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
  expect(request.maxTokens).toBe(expectedMaxTokens(request));
  return new Decimal(input).plus(request.maxTokens).div(1_000_000);
}

/** A one-font PDF whose pages carry `lines` as their text layer (an empty one: a scanned page). */
function pdfOf(...lines: string[]): Uint8Array {
  const font = 3 + lines.length * 2;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${lines.map((_line, index) => `${3 + index * 2} 0 R`).join(' ')}] /Count ${lines.length} >>`,
  ];
  for (const [index, line] of lines.entries()) {
    const stream =
      line === '' ? '0 0 1 rg 20 20 200 100 re f' : `BT /F1 14 Tf 20 150 Td (${line}) Tj ET`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents ${4 + index * 2} 0 R /Resources << /Font << /F1 ${font} 0 R >> >> >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    );
  }
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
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
  it('a cut-off answer (max_tokens) is charged its price, asked once more in full, then the job fails', async () => {
    const data = await setup();
    const { id } = await data.queue({ bytes: text('Soup 5'), type: 'text/plain' });
    const provider = model(() => ({ stopReason: 'max_tokens' }));
    await data.runner(provider).tick();
    expect(provider.requests.map((request) => request.maxTokens)).toEqual([1_000, 16_000]);
    const spent = new Decimal(CALL_COST).times(2).toString();
    expect(await data.view(id)).toMatchObject({ status: 'failed', error: 'page_cut', cost: spent });
    expect(await data.jobs.used(data.store.owner, NOW)).toEqual({ spent, reserved: '0' });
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
    // 0.002 left: one call's estimate (its prompt and 1 000 answer tokens, about 0.0025) does not fit.
    const data = await setup('0.002');
    const { id } = await data.queue({ bytes: text('Soup 5'), type: 'text/plain' });
    const provider = model(() => ({}));
    await data.runner(provider).tick();
    expect(provider.requests).toHaveLength(0);
    expect(await data.view(id)).toMatchObject({ status: 'failed', error: 'budget', cost: '0' });
    expect(await data.jobs.used(data.store.owner, NOW)).toEqual({ spent: '0', reserved: '0' });
  });

  it("reserves one call's estimate, for an image (6 000 tokens, an 8 000-token answer) and for text", async () => {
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
    const tiny = { inputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1 };
    await data
      .runner(
        model(() => ({ usage: tiny })),
        { log: (message) => logs.push(message) },
      )
      .tick();
    expect(logs).toEqual([]);
  });

  it('a call charged exactly its estimate (its price unknown) is not logged as over it', async () => {
    const data = await setup();
    const { id } = await data.queue({ bytes: text('Soup 5'), type: 'text/plain' });
    const logs: string[] = [];
    const provider = model(() => {
      throw new Error('socket hang up');
    });
    await data.runner(provider, { log: (message) => logs.push(message) }).tick();
    const [request] = provider.requests;
    if (request === undefined) {
      throw new Error('no call');
    }
    expect((await data.view(id)).cost).toBe(oneCallEstimate(request).toString());
    expect(logs).toEqual([`import ${id} failed: socket hang up`]);
  });

  /** 151 lines: a call of 150 units, then one of 1. */
  const LINES = Array.from({ length: 151 }, (_unused, index) => `Dish ${index}`).join('\n');

  /** The first call of LINES, read without a cap: its request. */
  async function firstOfLines(): Promise<TurnRequest> {
    const uncapped = await setup();
    await uncapped.queue({ bytes: text(LINES), type: 'text/plain' });
    const both = model(() => ({}));
    await uncapped.runner(both).tick();
    expect(both.requests.map((request) => unitsSent(request))).toEqual([150, 1]);
    const [first] = both.requests;
    if (first === undefined) {
      throw new Error('no call');
    }
    return first;
  }

  /** Usage billing a call exactly `usd` at 1 USD a million tokens. */
  const billing = (usd: Decimal) => ({
    inputTokens: usd.times(1_000_000).toNumber(),
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
  });

  it('a call whose estimate is exactly what is left of the cap is made; then the cap stops it (job_cap)', async () => {
    const estimate = oneCallEstimate(await firstOfLines());
    // The cap is the first call's estimate to the last digit: it fits (G2). Billed all of it,
    // nothing is left for even one unit.
    const data = await setup();
    const { id } = await data.queue({ bytes: text(LINES), type: 'text/plain' });
    const provider = model(() => ({ usage: billing(estimate) }));
    await data.runner(provider, { maxUsd: estimate.toString() }).tick();
    expect(provider.requests.map((request) => unitsSent(request))).toEqual([150]);
    expect(await data.view(id)).toMatchObject({
      status: 'failed',
      error: 'job_cap',
      cost: estimate.toString(),
    });
    // The store's budget is untouched past that call.
    expect(await data.jobs.used(data.store.owner, NOW)).toEqual({
      spent: estimate.toString(),
      reserved: '0',
    });
  });

  it('a cap reached after rows were read keeps them as a ready draft, the file marked job_cap', async () => {
    const estimate = oneCallEstimate(await firstOfLines());
    const data = await setup();
    const { id } = await data.queue(
      { bytes: text(LINES), type: 'text/plain' },
      { bytes: text('Tea 2'), type: 'text/plain' },
    );
    const provider = model(() => ({
      usage: billing(estimate),
      text: JSON.stringify({ items: [{ title: 'Dish 0', unit: 0 }] }),
    }));
    await data.runner(provider, { maxUsd: estimate.toString() }).tick();
    expect(provider.requests).toHaveLength(1);
    const view = await data.view(id);
    expect(view).toMatchObject({ status: 'ready', cost: estimate.toString() });
    expect(view.draft?.rows.map((row) => [row.item.title, row.source])).toEqual([
      ['Dish 0', 'Dish 0'],
    ]);
    expect(view.draft?.files).toEqual([
      { index: 0, units: 151, images: 0, error: 'job_cap' },
      { index: 1, units: 0, images: 0, error: 'not_read' },
    ]);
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
    // 0.002 left: one unit's estimate (about 0.0025) does not fit.
    const data = await setup('0.002');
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
    // 0.01 left: an image's estimate (6 000 image and 8 000 answer tokens, about 0.0155) does not fit.
    const data = await setup('0.01');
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

/** The first unit's text of each extraction request, and how many units it sent. */
function partsSent(requests: readonly TurnRequest[]): [string, number][] {
  return requests.map((request) => {
    const [block] = request.messages[0]?.content ?? [];
    const first = block?.type === 'text' ? /^\[0\] (.*)$/mu.exec(block.text)?.[1] : undefined;
    return [first ?? '', unitsSent(request)];
  });
}

describe('a part made smaller grows back, a cut one is read in halves (5.8, F2, F4)', () => {
  const tiny = { inputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1 };
  const dishes = (count: number) =>
    Array.from({ length: count }, (_unused, index) => `Dish ${index}`).join('\n');

  it('after a call that answered, the size doubles back to 150 (G1)', async () => {
    const data = await setup();
    const { id } = await data.queue({ bytes: text(dishes(400)), type: 'text/plain' });
    // The store's budget refuses the first reservation only (another job held it, then settled).
    let refused = false;
    const reserve = data.jobs.reserve.bind(data.jobs);
    data.jobs.reserve = async (attempt, amount, until, now) => {
      if (!refused) {
        refused = true;
        return false;
      }
      return reserve(attempt, amount, until, now);
    };
    const provider = model(() => ({ usage: tiny }));
    await data.runner(provider).tick();
    expect(partsSent(provider.requests)).toEqual([
      ['Dish 0', 75],
      ['Dish 75', 150],
      ['Dish 225', 150],
      ['Dish 375', 25],
    ]);
    expect((await data.view(id)).status).toBe('ready');
  });

  it('an answer cut at its token cap is charged and its part read in halves, never growing back past the cut', async () => {
    const data = await setup();
    const { id } = await data.queue({ bytes: text(dishes(300)), type: 'text/plain' });
    let calls = 0;
    const provider = model(() => {
      calls += 1;
      return calls === 1 ? { stopReason: 'max_tokens' } : {};
    });
    await data.runner(provider).tick();
    expect(partsSent(provider.requests)).toEqual([
      ['Dish 0', 150],
      ['Dish 0', 75],
      ['Dish 75', 75],
      ['Dish 150', 75],
      ['Dish 225', 75],
    ]);
    // Every call, the cut one too, is charged its price.
    const spent = new Decimal(CALL_COST).times(5).toString();
    expect(await data.view(id)).toMatchObject({ status: 'ready', cost: spent });
    expect(await data.jobs.used(data.store.owner, NOW)).toEqual({ spent, reserved: '0' });
  });

  it('an image whose answer is cut is read once more at 16 000, then fails the import with page_cut', async () => {
    const data = await setup();
    const png = new Uint8Array(
      await sharp({ create: { width: 40, height: 30, channels: 3, background: '#123456' } })
        .png()
        .toBuffer(),
    );
    const { id } = await data.queue({ bytes: png, type: 'image/png' });
    const logs: string[] = [];
    const provider = model(() => ({ stopReason: 'max_tokens' }));
    await data.runner(provider, { log: (message) => logs.push(message) }).tick();
    expect(provider.requests.map((request) => request.maxTokens)).toEqual([8_000, 16_000]);
    expect(await data.view(id)).toMatchObject({
      status: 'failed',
      error: 'page_cut',
      cost: new Decimal(CALL_COST).times(2).toString(),
    });
    expect(logs).toEqual([`import ${id}: an image was cut at its 16000-token answer cap`]);
  });

  it('an image whose answer is cut and answers at 16 000 is read', async () => {
    const data = await setup();
    const png = new Uint8Array(
      await sharp({ create: { width: 40, height: 30, channels: 3, background: '#123456' } })
        .png()
        .toBuffer(),
    );
    const { id } = await data.queue({ bytes: png, type: 'image/png' });
    const provider = model((request) =>
      request.maxTokens < 16_000
        ? { stopReason: 'max_tokens' }
        : { text: JSON.stringify({ items: [{ title: 'Soup', price: '5' }] }) },
    );
    await data.runner(provider).tick();
    expect(provider.requests).toHaveLength(2);
    const view = await data.view(id);
    expect(view.status).toBe('ready');
    expect(view.draft?.rows.map((row) => row.item.title)).toEqual(['Soup']);
    expect(view.draft?.files).toEqual([{ index: 0, units: 0, images: 1 }]);
  });

  it('a single text unit cut, then answering at 16 000 under its own reservation, is read', async () => {
    const data = await setup();
    const { id } = await data.queue({ bytes: text('Soup 5'), type: 'text/plain' });
    const reserved: string[] = [];
    const reserve = data.jobs.reserve.bind(data.jobs);
    data.jobs.reserve = async (attempt, amount, until, now) => {
      reserved.push(amount);
      return reserve(attempt, amount, until, now);
    };
    const provider = model((request) =>
      request.maxTokens < 16_000
        ? { stopReason: 'max_tokens' }
        : { text: JSON.stringify({ items: [{ title: 'Soup', price: '5', unit: 0 }] }) },
    );
    await data.runner(provider).tick();
    const [first, second] = provider.requests;
    if (first === undefined || second === undefined) {
      throw new Error('two calls');
    }
    // The second call is the first one with its answer cap at 16 000, its own estimate reserved.
    expect(second).toEqual({ ...first, maxTokens: 16_000 });
    // 15 000 more answer tokens at 1 USD a million.
    const estimate = oneCallEstimate(first);
    expect(reserved).toEqual([
      estimate.toString(),
      estimate.plus(new Decimal(15_000).div(1_000_000)).toString(),
    ]);
    const view = await data.view(id);
    expect(view.status).toBe('ready');
    expect(view.draft?.rows.map((row) => row.item.title)).toEqual(['Soup']);
  });
});

describe("a page above the import's whole cap is too large (5.8, G4)", () => {
  const tiny = { inputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1 };
  const long = 'x'.repeat(3_000);

  it('a single unit whose estimate is above the cap fails the import with too_large, logged, no call', async () => {
    const data = await setup();
    const { id } = await data.queue({ bytes: text(long), type: 'text/plain' });
    const logs: string[] = [];
    const provider = model(() => ({ usage: tiny }));
    // About 0.008 for that unit alone: above a 0.003 cap however much is left.
    await data.runner(provider, { maxUsd: '0.003', log: (message) => logs.push(message) }).tick();
    expect(provider.requests).toHaveLength(0);
    expect(await data.view(id)).toMatchObject({ status: 'failed', error: 'too_large', cost: '0' });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(
      new RegExp(
        `^import ${id}: a text unit estimated at [\\d.]+ is above the import's cap 0\\.003$`,
      ),
    );
  });

  it('an image whose estimate is above the cap fails with too_large', async () => {
    const data = await setup();
    const png = new Uint8Array(
      await sharp({ create: { width: 40, height: 30, channels: 3, background: '#123456' } })
        .png()
        .toBuffer(),
    );
    const { id } = await data.queue({ bytes: png, type: 'image/png' });
    const provider = model(() => ({ usage: tiny }));
    await data.runner(provider, { maxUsd: '0.01' }).tick();
    expect(provider.requests).toHaveLength(0);
    expect(await data.view(id)).toMatchObject({
      status: 'failed',
      error: 'image_too_large',
      cost: '0',
    });
  });

  it('after rows were read, a too-large unit keeps them as a ready draft, the file marked page_too_large', async () => {
    const data = await setup();
    const { id } = await data.queue({ bytes: text(`Soup 5\n${long}`), type: 'text/plain' });
    const provider = model(() => ({
      usage: tiny,
      text: JSON.stringify({ items: [{ title: 'Soup', price: '5', unit: 0 }] }),
    }));
    // Both units (about 0.0115) do not fit 0.005, Soup alone (0.0025) does, the long one never.
    await data.runner(provider, { maxUsd: '0.005' }).tick();
    expect(partsSent(provider.requests)).toEqual([['Soup 5', 1]]);
    const view = await data.view(id);
    expect(view.status).toBe('ready');
    expect(view.draft?.rows.map((row) => row.item.title)).toEqual(['Soup']);
    expect(view.draft?.files).toEqual([{ index: 0, units: 2, images: 0, error: 'page_too_large' }]);
  });

  it("after rows were read, the store's budget running out keeps them, the file marked budget", async () => {
    const data = await setup('0.005');
    const { id } = await data.queue({ bytes: text(`Soup 5\n${long}`), type: 'text/plain' });
    const provider = model(() => ({
      usage: tiny,
      text: JSON.stringify({ items: [{ title: 'Soup', price: '5', unit: 0 }] }),
    }));
    // The import's own cap holds every call; the store's 0.005 budget holds Soup alone.
    await data.runner(provider).tick();
    expect(partsSent(provider.requests)).toEqual([['Soup 5', 1]]);
    const view = await data.view(id);
    expect(view.status).toBe('ready');
    expect(view.draft?.rows.map((row) => row.item.title)).toEqual(['Soup']);
    expect(view.draft?.files).toEqual([{ index: 0, units: 2, images: 0, error: 'budget' }]);
  });

  it('an earlier file read (an Askr CSV) is kept when a later file stops at its first unit', async () => {
    const data = await setup();
    const { id } = await data.queue(
      { bytes: text('d,title,price,currency\nwater,Water,1,USD\n'), type: 'text/plain' },
      { bytes: text(long), type: 'text/plain' },
      { bytes: text('Soup 5'), type: 'text/plain' },
    );
    const provider = model(() => ({ usage: tiny }));
    await data.runner(provider, { maxUsd: '0.003' }).tick();
    expect(provider.requests).toHaveLength(0);
    const view = await data.view(id);
    expect(view.status).toBe('ready');
    expect(view.draft?.rows.map((row) => row.item.title)).toEqual(['Water']);
    expect(view.draft?.files).toEqual([
      { index: 0, units: 1, images: 0 },
      { index: 1, units: 1, images: 0, error: 'page_too_large' },
      { index: 2, units: 0, images: 0, error: 'not_read' },
    ]);
  });

  it('an earlier file read is kept when a later image is above the whole cap: marked image_too_large', async () => {
    const data = await setup();
    const png = new Uint8Array(
      await sharp({ create: { width: 40, height: 30, channels: 3, background: '#123456' } })
        .png()
        .toBuffer(),
    );
    const { id } = await data.queue(
      { bytes: text('d,title,price,currency\nwater,Water,1,USD\n'), type: 'text/plain' },
      { bytes: png, type: 'image/png' },
    );
    await data
      .runner(
        model(() => ({ usage: tiny })),
        { maxUsd: '0.01' },
      )
      .tick();
    const view = await data.view(id);
    expect(view.status).toBe('ready');
    expect(view.draft?.rows.map((row) => row.item.title)).toEqual(['Water']);
    expect(view.draft?.files).toEqual([
      { index: 0, units: 1, images: 0 },
      { index: 1, units: 0, images: 1, error: 'image_too_large' },
    ]);
  });

  it('a single text unit still cut after its retry at 16 000 keeps the rows read before it, the file marked page_cut', async () => {
    const data = await setup();
    const { id } = await data.queue({ bytes: text('Soup 5\nDense 1'), type: 'text/plain' });
    const provider = model((request) => {
      const [block] = request.messages[0]?.content ?? [];
      const dense = block?.type === 'text' && block.text.includes('Dense 1');
      return dense
        ? { usage: tiny, stopReason: 'max_tokens' }
        : {
            usage: tiny,
            text: JSON.stringify({ items: [{ title: 'Soup', price: '5', unit: 0 }] }),
          };
    });
    await data.runner(provider).tick();
    expect(partsSent(provider.requests)).toEqual([
      ['Soup 5', 2],
      ['Soup 5', 1],
      ['Dense 1', 1],
      ['Dense 1', 1],
    ]);
    expect(provider.requests.at(-1)?.maxTokens).toBe(16_000);
    const view = await data.view(id);
    expect(view.status).toBe('ready');
    expect(view.draft?.rows.map((row) => row.item.title)).toEqual(['Soup']);
    expect(view.draft?.files).toEqual([{ index: 0, units: 2, images: 0, error: 'page_cut' }]);
  });

  it("a cut single unit whose full retry is above the whole cap stops with cap_too_low, the operator's cap", async () => {
    const data = await setup();
    const { id } = await data.queue({ bytes: text('Soup 5'), type: 'text/plain' });
    const logs: string[] = [];
    const provider = model(() => ({ usage: tiny, stopReason: 'max_tokens' }));
    // About 0.0025 at a 1 000 answer cap fits 0.01; about 0.0175 at 16 000 never does.
    await data.runner(provider, { maxUsd: '0.01', log: (message) => logs.push(message) }).tick();
    expect(provider.requests).toHaveLength(1);
    expect(await data.view(id)).toMatchObject({ status: 'failed', error: 'cap_too_low' });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(
      /a text unit read again at its full answer cap estimated at [\d.]+ is above the import's cap 0\.01$/u,
    );
  });

  it('a cut image whose full retry is above the whole cap keeps the earlier rows, the file marked cap_too_low', async () => {
    const data = await setup();
    const png = new Uint8Array(
      await sharp({ create: { width: 40, height: 30, channels: 3, background: '#123456' } })
        .png()
        .toBuffer(),
    );
    const { id } = await data.queue(
      { bytes: text('d,title,price,currency\nwater,Water,1,USD\n'), type: 'text/plain' },
      { bytes: png, type: 'image/png' },
    );
    const provider = model(() => ({ usage: tiny, stopReason: 'max_tokens' }));
    // About 0.0155 at an 8 000 answer cap fits 0.02; about 0.0235 at 16 000 never does.
    await data.runner(provider, { maxUsd: '0.02' }).tick();
    expect(provider.requests.map((request) => request.maxTokens)).toEqual([8_000]);
    const view = await data.view(id);
    expect(view.status).toBe('ready');
    expect(view.draft?.rows.map((row) => row.item.title)).toEqual(['Water']);
    expect(view.draft?.files).toEqual([
      { index: 0, units: 1, images: 0 },
      { index: 1, units: 0, images: 1, error: 'cap_too_low' },
    ]);
  });

  it("a cut single unit whose full retry the store's budget refuses stops with budget", async () => {
    // 0.01 left: the first call (about 0.0025) fits, its retry at 16 000 (about 0.0175) does not.
    const data = await setup('0.01');
    const { id } = await data.queue({ bytes: text('Soup 5'), type: 'text/plain' });
    const provider = model(() => ({ usage: tiny, stopReason: 'max_tokens' }));
    await data.runner(provider).tick();
    expect(provider.requests).toHaveLength(1);
    expect(await data.view(id)).toMatchObject({ status: 'failed', error: 'budget' });
  });

  it('a cut single unit billed above its estimate: its charge and the retry above the whole cap stop with cap_too_low, though both estimates fit it', async () => {
    const data = await setup();
    const { id } = await data.queue({ bytes: text('Soup 5'), type: 'text/plain' });
    // About 0.0025 cut and 0.0175 again in full fit 0.025; the cut call is billed 0.011, so a
    // fresh import pays 0.011 and 0.0175, above 0.025: it could never read it.
    const provider = model(() => ({ stopReason: 'max_tokens' }));
    await data.runner(provider, { maxUsd: '0.025' }).tick();
    expect(provider.requests).toHaveLength(1);
    const [cutRequest] = provider.requests;
    if (cutRequest === undefined) {
      throw new Error('no call');
    }
    const retry = new Decimal(16_000 - cutRequest.maxTokens).div(1_000_000);
    expect(oneCallEstimate(cutRequest).times(2).plus(retry).lessThan('0.025')).toBe(true);
    expect(await data.view(id)).toMatchObject({
      status: 'failed',
      error: 'cap_too_low',
      cost: CALL_COST,
    });
  });

  it("cap_too_low exactly when the cut call's charge and its retry's estimate are above the whole cap, job_cap at it", async () => {
    /** Dense alone is cut and billed 0.011; the pair holding it is cut for almost nothing. */
    const provider = () =>
      model((request) => {
        const [block] = request.messages[0]?.content ?? [];
        if (!(block?.type === 'text' && block.text.includes('Dense 1'))) {
          return {};
        }
        return unitsSent(request) > 1
          ? { usage: tiny, stopReason: 'max_tokens' }
          : { stopReason: 'max_tokens' };
      });
    /** Dense's cut call's charge (0.011) plus its retry's estimate, from an uncapped run. */
    const bothFor = async (file: string): Promise<Decimal> => {
      const probe = await setup();
      await probe.queue({ bytes: text(file), type: 'text/plain' });
      const probed = provider();
      await probe.runner(probed).tick();
      const cut = probed.requests.at(-2);
      if (cut === undefined || probed.requests.at(-1)?.maxTokens !== 16_000) {
        throw new Error('no retry');
      }
      // The retry sends the cut call's request with its answer cap at 16 000.
      const retry = oneCallEstimate(cut).plus(new Decimal(16_000 - cut.maxTokens).div(1_000_000));
      return retry.plus(CALL_COST);
    };
    // Alone: a cap that holds both reads the retry (still cut: page_cut); one under it never can.
    const alone = await bothFor('Dense 1');
    for (const [cap, calls, error] of [
      [alone, 2, 'page_cut'],
      [alone.minus('0.000001'), 1, 'cap_too_low'],
    ] as const) {
      const data = await setup();
      const { id } = await data.queue({ bytes: text('Dense 1'), type: 'text/plain' });
      const answering = provider();
      await data.runner(answering, { maxUsd: cap.toString() }).tick();
      expect(answering.requests).toHaveLength(calls);
      expect(await data.view(id)).toMatchObject({ status: 'failed', error });
    }
    // After Empty was charged 0.011, the retry never fits what is left: job_cap while a fresh
    // import holds both, cap_too_low just under it.
    const after = await bothFor('Empty 1\nDense 1');
    for (const [cap, error] of [
      [after, 'job_cap'],
      [after.minus('0.000001'), 'cap_too_low'],
    ] as const) {
      const data = await setup();
      const { id } = await data.queue({ bytes: text('Empty 1\nDense 1'), type: 'text/plain' });
      const answering = provider();
      await data.runner(answering, { maxUsd: cap.toString() }).tick();
      expect(partsSent(answering.requests)).toEqual([
        ['Empty 1', 2],
        ['Empty 1', 1],
        ['Dense 1', 1],
      ]);
      expect(await data.view(id)).toMatchObject({ status: 'failed', error });
    }
  });

  it("a retry the store's budget refuses is budget, even with the cut call and retry above the whole cap", async () => {
    // 0.01 left of the budget; the cut call is billed almost nothing, so the 0.02 cap still holds
    // the retry (about 0.0175), though both estimates together are above it.
    const data = await setup('0.01');
    const { id } = await data.queue({ bytes: text('Soup 5'), type: 'text/plain' });
    const provider = model(() => ({ usage: tiny, stopReason: 'max_tokens' }));
    await data.runner(provider, { maxUsd: '0.02' }).tick();
    expect(provider.requests).toHaveLength(1);
    expect(await data.view(id)).toMatchObject({ status: 'failed', error: 'budget' });
  });

  it('rows read for free (an Askr CSV), the cut unit and its retry above the whole cap: cap_too_low, the rows kept', async () => {
    const data = await setup();
    const { id } = await data.queue(
      { bytes: text('d,title,price,currency\nwater,Water,1,USD\n'), type: 'text/plain' },
      { bytes: text('Soup 5'), type: 'text/plain' },
    );
    const provider = model(() => ({ stopReason: 'max_tokens' }));
    await data.runner(provider, { maxUsd: '0.02' }).tick();
    expect(provider.requests).toHaveLength(1);
    const view = await data.view(id);
    expect(view.status).toBe('ready');
    expect(view.draft?.rows.map((row) => row.item.title)).toEqual(['Water']);
    expect(view.draft?.files).toEqual([
      { index: 0, units: 1, images: 0 },
      { index: 1, units: 1, images: 0, error: 'cap_too_low' },
    ]);
  });

  it('charged before the cut unit, no row read, its cut call and retry within the whole cap: job_cap', async () => {
    const data = await setup();
    const { id } = await data.queue({ bytes: text('Empty 1\nDense 1'), type: 'text/plain' });
    // The pair and Dense alone are cut (billed almost nothing); Empty alone answers no item and is
    // billed 0.011, leaving under 0.0175 for Dense's retry. Dense alone (its cut call billed almost
    // nothing, 0.0175 in full) fits 0.025: a smaller import would read it.
    const provider = model((request) => {
      const [block] = request.messages[0]?.content ?? [];
      const dense = block?.type === 'text' && block.text.includes('Dense 1');
      return dense ? { usage: tiny, stopReason: 'max_tokens' } : {};
    });
    await data.runner(provider, { maxUsd: '0.025' }).tick();
    expect(partsSent(provider.requests)).toEqual([
      ['Empty 1', 2],
      ['Empty 1', 1],
      ['Dense 1', 1],
    ]);
    expect(await data.view(id)).toMatchObject({ status: 'failed', error: 'job_cap' });
  });

  it('a cut unit reached by halving: its own cut call and retry against the whole cap, the rows kept either way', async () => {
    const provider = () =>
      model((request) => {
        const [block] = request.messages[0]?.content ?? [];
        const dense = block?.type === 'text' && block.text.includes('Dense 1');
        return dense
          ? { usage: tiny, stopReason: 'max_tokens' }
          : { text: JSON.stringify({ items: [{ title: 'Soup', price: '5', unit: 0 }] }) };
      });
    // Soup alone answers its row (0.011). Dense alone is cut for almost nothing; its retry, about
    // 0.0175, is above a 0.017 cap (cap_too_low, though a row was read and the pair's cut call was
    // charged before it); a 0.02 cap holds it, though not after Soup (job_cap: a smaller import
    // would read it).
    for (const [cap, error] of [
      ['0.017', 'cap_too_low'],
      ['0.02', 'job_cap'],
    ] as const) {
      const data = await setup();
      const { id } = await data.queue({ bytes: text('Soup 5\nDense 1'), type: 'text/plain' });
      const answering = provider();
      await data.runner(answering, { maxUsd: cap }).tick();
      expect(partsSent(answering.requests)).toEqual([
        ['Soup 5', 2],
        ['Soup 5', 1],
        ['Dense 1', 1],
      ]);
      const view = await data.view(id);
      expect(view.status).toBe('ready');
      expect(view.draft?.rows.map((row) => row.item.title)).toEqual(['Soup']);
      expect(view.draft?.files).toEqual([{ index: 0, units: 2, images: 0, error }]);
    }
  });

  it('a cut unit its cut call barely charged is read alone within the cap, and is job_cap after earlier spend', async () => {
    // Dense is cut for almost nothing below 16 000 and answers its row at 16 000; Soup answers.
    const provider = () =>
      model((request) => {
        const [block] = request.messages[0]?.content ?? [];
        const dense = block?.type === 'text' && block.text.includes('Dense 1');
        if (!dense) {
          return { text: JSON.stringify({ items: [{ title: 'Soup', price: '5', unit: 0 }] }) };
        }
        return request.maxTokens < 16_000
          ? { usage: tiny, stopReason: 'max_tokens' }
          : { text: JSON.stringify({ items: [{ title: 'Dense', price: '1', unit: 0 }] }) };
      });
    // Alone, about 0.0025 cut (billed almost nothing) and 0.0175 in full: within 0.02.
    const alone = await setup();
    const first = await alone.queue({ bytes: text('Dense 1'), type: 'text/plain' });
    const onlyDense = provider();
    await alone.runner(onlyDense, { maxUsd: '0.02' }).tick();
    expect(onlyDense.requests).toHaveLength(2);
    expect(onlyDense.requests.at(-1)?.maxTokens).toBe(16_000);
    const read = await alone.view(first.id);
    expect(read.status).toBe('ready');
    expect(read.draft?.rows.map((row) => row.item.title)).toEqual(['Dense']);
    expect(read.draft?.files).toEqual([{ index: 0, units: 1, images: 0 }]);
    // After Soup's 0.011, what is left of 0.02 does not hold the retry: job_cap, Soup kept.
    const after = await setup();
    const second = await after.queue({ bytes: text('Soup 5\nDense 1'), type: 'text/plain' });
    const both = provider();
    await after.runner(both, { maxUsd: '0.02' }).tick();
    expect(partsSent(both.requests)).toEqual([
      ['Soup 5', 2],
      ['Soup 5', 1],
      ['Dense 1', 1],
    ]);
    const view = await after.view(second.id);
    expect(view.status).toBe('ready');
    expect(view.draft?.rows.map((row) => row.item.title)).toEqual(['Soup']);
    expect(view.draft?.files).toEqual([{ index: 0, units: 2, images: 0, error: 'job_cap' }]);
  });

  it('a cut image whose retry does not fit what is left: cap_too_low when its cut call and retry are above the whole cap, job_cap otherwise', async () => {
    const png = new Uint8Array(
      await sharp({ create: { width: 40, height: 30, channels: 3, background: '#123456' } })
        .png()
        .toBuffer(),
    );
    const isImage = (request: TurnRequest) =>
      request.messages.some((message) => message.content.some((block) => block.type === 'image'));
    const provider = () =>
      model((request) =>
        isImage(request)
          ? { stopReason: 'max_tokens' }
          : { text: JSON.stringify({ items: [{ title: 'Soup', price: '5', unit: 0 }] }) },
      );
    // The cut call at 8 000 (about 0.0155) is billed 0.011, its retry at 16 000 about 0.0235:
    // 0.0345 together. A 0.03 cap holds either alone, not both (cap_too_low); 0.04 holds both.
    const alone = await setup();
    const first = await alone.queue({ bytes: png, type: 'image/png' });
    const onlyImage = provider();
    await alone.runner(onlyImage, { maxUsd: '0.03' }).tick();
    expect(onlyImage.requests).toHaveLength(1);
    expect(await alone.view(first.id)).toMatchObject({ status: 'failed', error: 'cap_too_low' });
    // After a text file read and paid for (0.011), a 0.04 cap leaves under 0.0235 for the retry.
    const after = await setup();
    const second = await after.queue(
      { bytes: text('Soup 5'), type: 'text/plain' },
      { bytes: png, type: 'image/png' },
    );
    const both = provider();
    await after.runner(both, { maxUsd: '0.04' }).tick();
    expect(both.requests).toHaveLength(2);
    const view = await after.view(second.id);
    expect(view.status).toBe('ready');
    expect(view.draft?.rows.map((row) => row.item.title)).toEqual(['Soup']);
    expect(view.draft?.files).toEqual([
      { index: 0, units: 1, images: 0 },
      { index: 1, units: 0, images: 1, error: 'job_cap' },
    ]);
    // The same after a paid row, at 0.034: the image could never be read, cap_too_low.
    const lower = await setup();
    const third = await lower.queue(
      { bytes: text('Soup 5'), type: 'text/plain' },
      { bytes: png, type: 'image/png' },
    );
    await lower.runner(provider(), { maxUsd: '0.034' }).tick();
    expect((await lower.view(third.id)).draft?.files).toEqual([
      { index: 0, units: 1, images: 0 },
      { index: 1, units: 0, images: 1, error: 'cap_too_low' },
    ]);
    // After a paid row, at 0.035, the image read alone (its charge and retry, 0.0345) would fit:
    // job_cap, not cap_too_low (its two estimates, 0.039, do not fit; its charge counts).
    const between = await setup();
    const sixth = await between.queue(
      { bytes: text('Soup 5'), type: 'text/plain' },
      { bytes: png, type: 'image/png' },
    );
    await between.runner(provider(), { maxUsd: '0.035' }).tick();
    expect((await between.view(sixth.id)).draft?.files).toEqual([
      { index: 0, units: 1, images: 0 },
      { index: 1, units: 0, images: 1, error: 'job_cap' },
    ]);
    // A text file paid for that read no row, at 0.04: job_cap, nothing read.
    const empty = await setup();
    const fourth = await empty.queue(
      { bytes: text('Empty 1'), type: 'text/plain' },
      { bytes: png, type: 'image/png' },
    );
    const noRow = model((request) => (isImage(request) ? { stopReason: 'max_tokens' } : {}));
    await empty.runner(noRow, { maxUsd: '0.04' }).tick();
    expect(noRow.requests).toHaveLength(2);
    expect(await empty.view(fourth.id)).toMatchObject({ status: 'failed', error: 'job_cap' });
    // Rows read for free (an Askr CSV), at 0.03: cap_too_low, the rows kept.
    const csv = await setup();
    const fifth = await csv.queue(
      { bytes: text('d,title,price,currency\nwater,Water,1,USD\n'), type: 'text/plain' },
      { bytes: png, type: 'image/png' },
    );
    await csv.runner(provider(), { maxUsd: '0.03' }).tick();
    expect((await csv.view(fifth.id)).draft?.files).toEqual([
      { index: 0, units: 1, images: 0 },
      { index: 1, units: 0, images: 1, error: 'cap_too_low' },
    ]);
  });

  it('a PDF whose text page reads a row, then a scanned page cut whose retry does not fit what is left: job_cap, the row kept (F5)', async () => {
    const data = await setup();
    const { id } = await data.queue({
      bytes: pdfOf('Latte 4.50 contains milk', ''),
      type: 'application/pdf',
    });
    const isImage = (request: TurnRequest) =>
      request.messages.some((message) => message.content.some((block) => block.type === 'image'));
    const provider = model((request) =>
      isImage(request)
        ? { stopReason: 'max_tokens' }
        : { text: JSON.stringify({ items: [{ title: 'Latte', price: '4.50', unit: 0 }] }) },
    );
    // The text block and the cut page are billed 0.011 each, leaving 0.018 of 0.04 for the page's
    // retry (about 0.0235); the cut call's charge and its retry (about 0.0345) fit the whole cap.
    await data.runner(provider, { maxUsd: '0.04' }).tick();
    expect(provider.requests.map((request) => isImage(request))).toEqual([false, true]);
    const view = await data.view(id);
    expect(view.status).toBe('ready');
    expect(view.draft?.rows.map((row) => row.item.title)).toEqual(['Latte']);
    expect(view.draft?.files).toEqual([{ index: 0, units: 1, images: 1, error: 'job_cap' }]);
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
