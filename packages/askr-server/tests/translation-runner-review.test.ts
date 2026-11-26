import type { CatalogItem } from '@elisym/askr';
import {
  LlmError,
  type LlmProvider,
  StoreCatalog,
  buildTranslationCall,
  maskNumbers,
  tooNumberHeavy,
  type TurnRequest,
  type TurnResponse,
} from '@elisym/askr-agent';
import Decimal from 'decimal.js-light';
import { describe, expect, it, vi } from 'vitest';
import { MIGRATIONS } from '../src/db/migrations';
import { JobBudget } from '../src/state/job-budget';
import { deleteStoreRows } from '../src/state/stores';
import { TranslationDirectory } from '../src/state/translations';
import {
  type TranslationRunnerDeps,
  TranslationRunner,
  canaryIndex,
  nextBatch,
} from '../src/translations/runner';
import {
  DESCRIPTION_TRANSLATED_CHARS,
  catalogStrings,
  contentHash,
  itemStrings,
} from '../src/translations/strings';
import { HOLDER, NOW, stateWith, storeRecord, syntheticStore } from './fixtures';
import { CONFIG_FOR_TESTS, itemFor } from './translation-fixtures';

const PRICE = { input: '1', cachedInput: '0.1', cacheWrite: '1', output: '1' };
/** 1 000 input and 100 output tokens at 1 USD a million each. */
const CALL_COST = '0.0011';
/**
 * What the progress rule logged when it kept a string (5.8): it no longer keeps one (no keep without
 * evidence), so no run logs this; tests assert it stays absent.
 */
const PROGRESS_LOG =
  'kept in its source language: a fresh run could not translate it within its cap';

type Answer = (
  asked: Record<string, string>,
  request: TurnRequest,
) => Promise<Partial<TurnResponse>> | Partial<TurnResponse>;

/** A model that "translates" by putting DE in front, unless `answer` says otherwise. */
function translator(answer: Answer = () => ({})): LlmProvider & { asked: string[][] } {
  const asked: string[][] = [];
  return {
    model: 'stub',
    asked,
    async turn(request) {
      const block = request.messages[0]?.content[0];
      const text = block?.type === 'text' ? block.text : '';
      const sources = JSON.parse(text.slice(text.indexOf('{'))) as Record<string, string>;
      asked.push(Object.values(sources));
      return {
        text: JSON.stringify({
          translations: Object.fromEntries(
            Object.entries(sources).map(([id, value]) => [id, `DE ${value}`]),
          ),
        }),
        toolCalls: [],
        usage: { inputTokens: 1_000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 100 },
        stopReason: 'end_turn',
        ...(await answer(sources, request)),
      };
    },
  };
}

function catalogOf(items: CatalogItem[]): StoreCatalog {
  return new StoreCatalog(CONFIG_FOR_TESTS, undefined, items, [], {});
}

async function setup(items: CatalogItem[], budget = '1') {
  const store = syntheticStore();
  const seeded = await stateWith([storeRecord(store)]);
  await seeded.db.query('update tiers set job_budget_usd = $1', [budget]);
  await seeded.state.acquireLeases(HOLDER, NOW, 3_600);
  const translations = new TranslationDirectory(seeded.db);
  const jobs = new JobBudget(seeded.db);
  const catalog = catalogOf(items);
  const runner = (
    provider: LlmProvider,
    overrides: Partial<TranslationRunnerDeps> & { maxUsd?: string } = {},
  ) =>
    new TranslationRunner({
      translations,
      jobs,
      model: { provider, price: PRICE, maxUsd: overrides.maxUsd ?? '0.5' },
      catalogFor: () => catalog,
      languagesFor: async () => ['de'],
      holder: HOLDER,
      now: () => NOW,
      ...overrides,
    });
  const job = async () =>
    (
      await seeded.db.query<{ status: string; cost: string; lease_holder: string | null }>(
        'select status, cost, lease_holder from translation_jobs',
      )
    )[0];
  const owner = store.owner;
  return { seeded, owner, translations, jobs, catalog, runner, job };
}

/**
 * What a batch counts toward its 12 000 characters (F2): each string as sent, placeholders
 * numbered across the batch, plus 8 a placeholder and 70 a string; a number-heavy one nothing.
 */
function accounted(strings: readonly string[]): number {
  let total = 0;
  let offset = 0;
  for (const text of strings) {
    if (!tooNumberHeavy(text)) {
      const masked = maskNumbers(text, offset);
      total += masked.text.length + masked.numbers.length * 8 + 70;
      offset += masked.numbers.length;
    }
  }
  return total;
}

/** The placeholders a sent batch holds. */
const placeholderCount = (batch: readonly string[]) => batch.join('').split('\u27e6').length - 1;

/** The amounts `jobs` reserves from now on, the ones it granted. */
function recordReservations(jobs: JobBudget): string[] {
  const granted: string[] = [];
  const reserve = jobs.reserve.bind(jobs);
  jobs.reserve = async (attempt, amount, until, now) => {
    const held = await reserve(attempt, amount, until, now);
    if (held) {
      granted.push(amount);
    }
    return held;
  };
  return granted;
}

/**
 * The answer cap a translation request should carry (5.8), worked out apart from the code under
 * test: 4 tokens for each masked character sent and 64 for each string, between 512 and 8 000.
 */
function expectedMaxTokens(request: TurnRequest): number {
  const block = request.messages[0]?.content[0];
  const text = block?.type === 'text' ? block.text : '';
  const sources = JSON.parse(text.slice(text.indexOf('{'))) as Record<string, string>;
  const wanted = Object.values(sources).reduce(
    (total, masked) => total + 4 * masked.length + 64,
    0,
  );
  return Math.min(8_000, Math.max(512, wanted));
}

const titles = (count: number, prefix = 'Dish') =>
  Array.from({ length: count }, (_unused, index) => itemFor(`d${index}`, `${prefix} ${index}`, ''));

const SOUP_TEA = ['Soup', 'Tea'];
/** What the runner logs for a string kept after it came back unusable alone 20 hours apart (5.8). */
const UNUSABLE_KEPT_LOG =
  'a string whose answer was not in the form asked for, at least 20 hours after an answer of its own failed, is kept in its source language';
/** What the runner logs for a string struck (5.8). */
const STRUCK_LOG = 'a string whose answer was not in the form asked for is asked again in 20 hours';
/** What the runner logs for a string struck because its canary did not fit the cap (5.8). */
const STALL_STRUCK_LOG = 'struck: a fresh run could not translate or check it within its cap';
/** What the runner logs for a string whose old strike moved to now for the same reason (5.8). */
const STALL_RENEWED_LOG =
  'strike renewed: a fresh run could not translate or check it within its cap';
/** What the runner logs for a string held back with nothing to check its answer (5.8). */
const UNCHECKED_LOG = 'nothing could check its answer, asked again in 20 hours';
const DAY_SECS = 86_400;
/** What the runner logs for a string struck after its answer was cut, alone, at its answer cap. */
const CUT_STRUCK_LOG = 'a string whose answer was cut at its answer cap is asked again in 20 hours';
/** What the runner logs for a string kept after its answer was cut alone twice 20 hours apart. */
const CUT_KEPT_LOG =
  'a string whose answer was cut at its answer cap, at least 20 hours after an answer of its own failed, is kept in its source language';
/** What the runner logs for a string struck after an answer to it alone left it out. */
const DROP_STRUCK_LOG = 'a string whose answer left it out is asked again in 20 hours';
/** What the runner logs for a string kept after answers to it alone left it out 20 hours apart. */
const DROP_KEPT_LOG =
  'a string whose answer left it out, at least 20 hours after an answer of its own failed, is kept in its source language';

/**
 * What `text` asked alone can cost at most (its call's estimate): the room a canary needs beside
 * a batch sent before any evidence the model works (5.8, F3).
 */
function aloneEstimate(text: string): Decimal {
  return buildTranslationCall({
    price: PRICE,
    sources: [{ id: contentHash(text), text }],
    from: CONFIG_FOR_TESTS.language,
    to: 'de',
  }).estimate;
}

/** `amount` in USD as tokens at PRICE (1 USD a million): an integer count. */
const tokensOf = (amount: Decimal) => amount.times(1_000_000).toNumber();

/**
 * A canary picker: the first of `texts` in the pool it picks from (the first string of the pool
 * when none is), plus `size` times `wrap` (the runner takes it modulo the pool's size).
 */
function pickFirst(
  texts: readonly string[],
  wrap = 0,
): (seed: string, pool: readonly string[]) => number {
  return (_seed, pool) => {
    const found = texts.find((text) => pool.includes(text));
    return (found === undefined ? 0 : pool.indexOf(found)) + pool.length * wrap;
  };
}

type Setup = Awaited<ReturnType<typeof setup>>;

/** Run once `day` days after NOW: the job's status; finished jobs are cleared for the next run. */
async function runOn(
  data: Setup,
  provider: LlmProvider,
  day: number,
  overrides: Partial<TranslationRunnerDeps> & { maxUsd?: string } = {},
): Promise<string | undefined> {
  return runAt(data, provider, NOW + day * DAY_SECS, overrides);
}

/** Run once at unix second `at` (the runner's clock unless `overrides` sets its own), as `runOn`. */
async function runAt(
  data: Setup,
  provider: LlmProvider,
  at: number,
  overrides: Partial<TranslationRunnerDeps> & { maxUsd?: string } = {},
): Promise<string | undefined> {
  const now = () => at;
  await data.seeded.state.acquireLeases(HOLDER, now(), 3_600);
  await data.runner(provider, { now, ...overrides }).enqueueFor(data.owner);
  await data.runner(provider, { now, ...overrides }).tick();
  const status = (await data.job())?.status;
  await data.seeded.db.query("delete from translation_jobs where status in ('done', 'failed')");
  return status;
}

/** What the store spent on jobs on every day so far. */
async function spentTotal(data: Setup): Promise<string> {
  const [row] = await data.seeded.db.query<{ total: string | null }>(
    'select sum(spent) as total from job_days where owner = $1',
    [data.owner],
  );
  return new Decimal(row?.total ?? 0).toString();
}

/** The listing as [machine text, kept] pairs, sorted. */
async function listedPairs(data: Setup): Promise<[string | undefined, boolean][]> {
  const listing = await data.translations.listing(data.owner, 'de');
  return listing
    .map((entry): [string | undefined, boolean] => [entry.machine, entry.keptSource === true])
    .sort();
}

/** The strike rows as [text hash, seconds after NOW it was struck], sorted. */
async function strikeRows(data: Setup): Promise<[string, number][]> {
  const rows = await data.seeded.db.query<{ content_hash: string; last_strike_at: number }>(
    'select content_hash, last_strike_at from translation_strikes',
  );
  return rows.map((row): [string, number] => [row.content_hash, row.last_strike_at - NOW]).sort();
}

/**
 * A strike on `text` in `lang`, `ago` seconds before NOW; `failedAlone`, a failed answer of its own
 * struck it (the default), else the progress rule did.
 */
async function strikeAgo(
  data: Setup,
  text: string,
  ago: number,
  lang = 'de',
  failedAlone = true,
): Promise<void> {
  await data.seeded.db.query(
    `insert into translation_strikes (owner, lang, content_hash, last_strike_at, failed_alone)
     values ($1, $2, $3, $4, $5)`,
    [data.owner, lang, contentHash(text), NOW - ago, failedAlone],
  );
}

/** The strike rows as [text hash, failed alone], sorted. */
async function strikeFlags(data: Setup): Promise<[string, boolean][]> {
  const rows = await data.seeded.db.query<{ content_hash: string; failed_alone: boolean }>(
    'select content_hash, failed_alone from translation_strikes',
  );
  return rows.map((row): [string, boolean] => [row.content_hash, row.failed_alone]).sort();
}

describe('the translation runner batches (7)', () => {
  it('asks at most 40 strings a call, then only what is still missing', async () => {
    const data = await setup(titles(45));
    const provider = translator();
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider).tick();
    expect(provider.asked.map((batch) => batch.length)).toEqual([40, 5]);
    // The model sees "Dish ⟦1:0⟧", "Dish ⟦2:1⟧"...: every title is stored with its own number back.
    expect((await data.translations.translated(data.owner, 'de')).size).toBe(45);
    expect(
      await data.translations.lookup(data.owner, 'de', [
        contentHash('Dish 7'),
        contentHash('Dish 44'),
      ]),
    ).toEqual(
      new Map([
        [contentHash('Dish 7'), 'DE Dish 7'],
        [contentHash('Dish 44'), 'DE Dish 44'],
      ]),
    );
    expect((await data.job())?.status).toBe('done');
  });

  it('asks at most 12 000 characters a call, 70 more counted a string (F2)', async () => {
    const long = (index: number) =>
      itemFor(`l${index}`, `T${index}`, String.fromCharCode(97 + index).repeat(3_858));
    const data = await setup([long(0), long(1), long(2), long(3)]);
    const provider = translator();
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider).tick();
    // T0 a… T1 b… T2 c… is 11 580 characters and six strings, 12 000 counted exactly: T3 waits
    // for the next call.
    expect(provider.asked.map((batch) => batch.join('').length)).toEqual([11_580, 3_860]);
    expect(provider.asked.map((batch) => accounted(batch))).toEqual([12_000, 4_000]);
    expect(provider.asked[0]).toHaveLength(6);
    // One more character in the first three strings and T2's description waits too.
    const over = await setup([itemFor('l0', 'T0', 'a'.repeat(3_859)), long(1), long(2), long(3)]);
    const second = translator();
    await over.runner(second).enqueueFor(over.owner);
    await over.runner(second).tick();
    expect(second.asked.map((batch) => batch.length)).toEqual([5, 3]);
  });

  it('counts each placeholder 8 characters more than sent (F2)', async () => {
    // 100 numbers, sent as 100 placeholders: counted 800 more than their text as sent.
    const numbers = Array.from({ length: 100 }, () => 'pack of 7 cups').join(', ');
    const strings = (filler: number) => [
      'Aa',
      numbers,
      'Bb',
      'b'.repeat(4_000),
      'Ee',
      'e'.repeat(4_000),
      'Cc',
      'c'.repeat(filler),
      'Dd',
    ];
    // Filled to count 12 001 with Dd: it waits, though it would fit without the 800.
    const filler = 1 + 12_001 - accounted(strings(1));
    expect(accounted(strings(filler))).toBe(12_001);
    expect(tooNumberHeavy(numbers)).toBe(false);
    const data = await setup([
      itemFor('a', 'Aa', numbers),
      itemFor('b', 'Bb', 'b'.repeat(4_000)),
      itemFor('e', 'Ee', 'e'.repeat(4_000)),
      itemFor('c', 'Cc', 'c'.repeat(filler)),
      itemFor('d', 'Dd', ''),
    ]);
    const provider = translator();
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider).tick();
    expect(placeholderCount(provider.asked[0] ?? [])).toBe(100);
    expect(filler).toBeLessThan(DESCRIPTION_TRANSLATED_CHARS);
    expect(provider.asked.map((batch) => batch.length)).toEqual([8, 1]);
    expect(provider.asked[1]).toEqual(['Dd']);
  });

  it('counts ids numbered across the batch: a tenth placeholder is one character longer (F2)', async () => {
    // Nine numbers in the first title, so "5 x" is sent as "⟦10:5⟧ x", not "⟦1:5⟧ x".
    const nine = '1 2 3 4 5 6 7 8 9';
    const ask = async (filler: number) => {
      const data = await setup([
        itemFor('a', nine, 'a'.repeat(4_000)),
        itemFor('b', 'Bb', 'b'.repeat(4_000)),
        itemFor('c', 'Cc', 'c'.repeat(filler)),
        itemFor('d', '5 x', ''),
      ]);
      const provider = translator();
      await data.runner(provider).enqueueFor(data.owner);
      await data.runner(provider).tick();
      return provider.asked;
    };
    const strings = (filler: number) => [
      nine,
      'a'.repeat(4_000),
      'Bb',
      'b'.repeat(4_000),
      'Cc',
      'c'.repeat(filler),
      '5 x',
    ];
    expect(accounted(strings(3_365))).toBe(12_000);
    // At 12 000 counted "⟦10:5⟧ x" goes in the same call.
    const fits = await ask(3_365);
    expect(fits).toHaveLength(1);
    expect(fits[0]?.at(-1)).toBe('⟦10:5⟧ x');
    // One character more and it waits for the next call, where it is "⟦1:5⟧ x": counted with the
    // id it would have had in this batch, not its first one.
    const waits = await ask(3_366);
    expect(waits.map((batch) => batch.length)).toEqual([6, 1]);
    expect(waits[1]).toEqual(['⟦1:5⟧ x']);
  });

  it('counts the characters as sent, numbers as placeholders', async () => {
    // 190 long numbers are 2 659 characters written and close to 3 800 sent ("⟦1:1234567890123⟧
    // ..."), numbered across the batch: four such descriptions fit one call written, not sent.
    const numbers = Array.from({ length: 190 }, () => '1234567890123').join(' ');
    const data = await setup(
      ['a', 'b', 'c', 'd'].map((letter) =>
        itemFor(letter, `Tea ${letter}`, `${letter} ${numbers}`),
      ),
    );
    const provider = translator();
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider).tick();
    const sizes = provider.asked.map((batch) => batch.join('').length);
    expect(sizes.every((size) => size <= 12_000)).toBe(true);
    expect(provider.asked).toHaveLength(2);
    const description = `d ${numbers}`;
    expect(await data.translations.lookup(data.owner, 'de', [contentHash(description)])).toEqual(
      new Map([[contentHash(description), `DE ${description}`]]),
    );
    expect((await data.job())?.status).toBe('done');
  });

  it('keeps a number-heavy description in its source language without sending it (round 10 F3)', async () => {
    // 2 048 ones mask to far more than the answer's token cap could hold back.
    const ones = Array.from({ length: 2_048 }, () => '1').join(' ');
    const data = await setup([itemFor('n', 'Nails', ones)]);
    const provider = translator();
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider).tick();
    expect(provider.asked).toEqual([['Nails']]);
    expect(
      await data.translations.lookup(data.owner, 'de', [contentHash('Nails'), contentHash(ones)]),
    ).toEqual(
      new Map([
        [contentHash('Nails'), 'DE Nails'],
        [contentHash(ones), ones],
      ]),
    );
    // One call, for the title: the description costs nothing and is never asked again.
    expect((await data.job())?.status).toBe('done');
    expect((await data.jobs.used(data.owner, NOW)).spent).toBe(CALL_COST);
    expect(await data.runner(provider).enqueueFor(data.owner)).toEqual([]);
  });

  it('counts a number-heavy string as nothing: the strings after it share its call (F2)', async () => {
    // Three descriptions of 4 095 characters each, more than 12 000 together, never sent.
    const heavy = (digit: number) => Array.from({ length: 2_048 }, () => `${digit}`).join(' ');
    const data = await setup([
      itemFor('a', 'Nails a', heavy(1)),
      itemFor('b', 'Nails b', heavy(2)),
      itemFor('c', 'Nails c', heavy(3)),
      itemFor('d', 'Soup', ''),
    ]);
    const provider = translator();
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider).tick();
    expect(provider.asked).toEqual([['Nails a', 'Nails b', 'Nails c', 'Soup']]);
    expect((await data.translations.translated(data.owner, 'de')).size).toBe(7);
    expect((await data.jobs.used(data.owner, NOW)).spent).toBe(CALL_COST);
  });

  it('a dropped language is not translated; a store with no job budget left is not queued', async () => {
    const data = await setup(titles(2));
    const provider = translator();
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider, { languagesFor: async () => [] }).tick();
    expect(provider.asked).toEqual([]);
    expect((await data.job())?.status).toBe('done');
    const broke = await setup(titles(2), '0');
    expect(await broke.runner(provider).enqueueFor(broke.owner)).toEqual([]);
    const spent = await setup(titles(2), '0.01');
    await spent.seeded.db.query('insert into job_days (owner, day, spent) values ($1, $2, 0.01)', [
      spent.owner,
      Math.floor(NOW / 86_400),
    ]);
    expect(await spent.runner(provider).enqueueFor(spent.owner)).toEqual([]);
  });
});

describe('the translation runner charges what a call cost (5.8, F1)', () => {
  it('a call that costs more than its estimate is charged in full and logged', async () => {
    const data = await setup(titles(2));
    // The stub bills 100 000 answer tokens, far past the 8 000 the estimate counts: an
    // estimator miss, under a cap (0.5) that holds it.
    const usage = {
      inputTokens: 1_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 100_000,
    };
    const provider = translator(() => ({ usage }));
    const reserved = recordReservations(data.jobs);
    const logs: string[] = [];
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider, { log: (message) => logs.push(message) }).tick();
    expect(provider.asked).toHaveLength(1);
    const charged = '0.101';
    const [estimate] = reserved;
    if (estimate === undefined) {
      throw new Error('nothing reserved');
    }
    expect(new Decimal(charged).greaterThan(estimate)).toBe(true);
    expect(await data.jobs.used(data.owner, NOW)).toEqual({ spent: charged, reserved: '0' });
    const [row] = await data.seeded.db.query<{ id: string; cost: string; status: string }>(
      'select id, cost, status from translation_jobs',
    );
    if (row === undefined) {
      throw new Error('no job');
    }
    expect(new Decimal(row.cost).equals(charged)).toBe(true);
    expect(row.status).toBe('done');
    expect(logs).toContain(
      `translation ${row.id}: a call cost ${charged}, over its ${estimate} estimate`,
    );
  });

  it('a call that costs no more than its estimate is not logged', async () => {
    const data = await setup(titles(2));
    const provider = translator();
    const logs: string[] = [];
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider, { log: (message) => logs.push(message) }).tick();
    expect(provider.asked).toHaveLength(1);
    expect(logs).toEqual([]);
  });

  it('a string the model declined or did not answer as JSON, beside one it answered, is charged its price, struck on day 1, kept on day 2, the rest translated, and spend stops growing (F3)', async () => {
    const zero = { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
    // Spend after each run: day 1 twice, day 2, day 3. Day 1 asks both, the canary (the good one),
    // the bad one alone and the good one again as a probe (evidence comes after the unusable answer
    // it vouches for); day 2 the bad one alone and the good one as a probe.
    for (const [name, answer, spent] of [
      ['declined', { stopReason: 'refusal' }, ['0.0044', '0.0044', '0.0066', '0.0066']],
      ['filtered', { stopReason: 'content_filter' }, ['0.0044', '0.0044', '0.0066', '0.0066']],
      ['not JSON', { text: 'Sorry, here you go: Suppe' }, ['0.0044', '0.0044', '0.0066', '0.0066']],
      [
        'declined with no output tokens',
        { stopReason: 'refusal', usage: zero },
        ['0.0022', '0.0022', '0.0033', '0.0033'],
      ],
      [
        'empty with no usage at all',
        { text: '', usage: zero },
        ['0.0022', '0.0022', '0.0033', '0.0033'],
      ],
      [
        'not JSON with no output tokens',
        { text: 'Sorry', usage: { ...zero, inputTokens: 1_000 } },
        ['0.0042', '0.0042', '0.0063', '0.0063'],
      ],
    ] as const) {
      for (const bad of ['Soup', 'Tea']) {
        const label = `${name}, ${bad}`;
        const good = bad === 'Soup' ? 'Tea' : 'Soup';
        const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
        const provider = translator((asked) => (Object.values(asked).includes(bad) ? answer : {}));
        const logs: string[] = [];
        const spentAfter: string[] = [];
        const statuses: (string | undefined)[] = [];
        for (const day of [0, 0, 1, 2]) {
          statuses.push(
            await runOn(data, provider, day, {
              log: (line) => logs.push(line),
              pickCanary: pickFirst([good]),
            }),
          );
          spentAfter.push(await spentTotal(data));
        }
        // Day 3 misses nothing: no job is queued.
        expect(statuses, label).toEqual(['done', 'done', 'done', undefined]);
        expect(provider.asked, label).toEqual([
          [...SOUP_TEA],
          [good],
          [bad],
          [good],
          [bad],
          [good],
        ]);
        expect(spentAfter, label).toEqual([...spent]);
        expect(await listedPairs(data), label).toEqual(
          [
            [bad, true],
            [`DE ${good}`, false],
          ].sort(),
        );
        expect(
          logs.filter((line) => line.includes(STRUCK_LOG) || line.includes(UNUSABLE_KEPT_LOG)),
          label,
        ).toEqual([
          expect.stringContaining(STRUCK_LOG),
          expect.stringContaining(UNUSABLE_KEPT_LOG),
        ]);
        expect(await strikeRows(data), label).toEqual([]);
      }
    }
  });

  it('a provider glitch (an unknown, an error or a new stop reason) fails every run, keeping nothing, and the next run asks again (F1, G3)', async () => {
    const zero = { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
    for (const [name, answer, spent] of [
      [
        'empty with an unknown stop reason and no usage',
        { text: '', stopReason: 'unknown', usage: zero },
        '0',
      ],
      ['an unknown stop reason', { text: '', stopReason: 'unknown' }, '0.0033'],
      ['an unknown stop reason with an answer', { stopReason: 'unknown' }, '0.0033'],
      ['an OpenRouter error', { text: '', stopReason: 'error' }, '0.0033'],
      ['a stop reason not known yet', { stopReason: 'pause_turn' }, '0.0033'],
    ] as const) {
      const data = await setup(titles(2));
      const provider = translator(() => answer);
      for (let run = 0; run < 3; run += 1) {
        await data.runner(provider).enqueueFor(data.owner);
        await data.runner(provider).tick();
        expect((await data.job())?.status, name).toBe('failed');
        await data.seeded.db.query('delete from translation_jobs');
      }
      expect(
        provider.asked.map((batch) => batch.length),
        name,
      ).toEqual([2, 2, 2]);
      expect(await data.translations.listing(data.owner, 'de'), name).toEqual([]);
      expect((await data.jobs.used(data.owner, NOW)).spent, name).toBe(spent);
    }
  });

  it("the reviewer's 45 titles answered empty with an unknown stop reason and no usage: one call, nothing kept, the job failed (F1)", async () => {
    const zero = { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
    const data = await setup(titles(45));
    const provider = translator(() => ({ text: '', stopReason: 'unknown', usage: zero }));
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider).tick();
    expect(provider.asked.map((batch) => batch.length)).toEqual([40]);
    expect(await data.translations.listing(data.owner, 'de')).toEqual([]);
    expect((await data.job())?.status).toBe('failed');
  });

  it('a provider status, a network error, an abort or a failure with no price fails the run on every attempt, keeping nothing (F3)', async () => {
    for (const [name, failure] of [
      ['a status', () => new LlmError('LLM request failed with status 529', 529)],
      [
        'a status, even with a price',
        () => new LlmError('LLM request failed with status 500', 500, new Decimal('0.0011')),
      ],
      ['no status and no price', () => new LlmError('unknown failure')],
      ['a network error', () => new TypeError('fetch failed')],
      ['an abort', () => new DOMException('The operation was aborted.', 'AbortError')],
    ] as const) {
      const data = await setup(titles(2));
      const provider = translator(() => {
        throw failure();
      });
      for (let run = 0; run < 3; run += 1) {
        await data.runner(provider).enqueueFor(data.owner);
        await data.runner(provider).tick();
        expect((await data.job())?.status, name).toBe('failed');
        await data.seeded.db.query('delete from translation_jobs');
      }
      // Asked whole on each run, never halved, and nothing recorded.
      expect(
        provider.asked.map((batch) => batch.length),
        name,
      ).toEqual([2, 2, 2]);
      expect(await data.translations.listing(data.owner, 'de'), name).toEqual([]);
    }
  });

  it('a call the provider refused with an HTTP status is charged nothing', async () => {
    const data = await setup(titles(2));
    const provider = translator(() => {
      throw new LlmError('LLM request failed with status 429', 429);
    });
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider, { maxUsd: '0.2' }).tick();
    expect(await data.jobs.used(data.owner, NOW)).toEqual({ spent: '0', reserved: '0' });
    expect((await data.job())?.status).toBe('failed');
  });

  it("a call whose price is unknown is charged one call's estimate, not the cap", async () => {
    const data = await setup(titles(2));
    const requests: TurnRequest[] = [];
    const provider = translator((_asked, request) => {
      requests.push(request);
      throw new Error('socket hang up');
    });
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider, { maxUsd: '0.2' }).tick();
    const [request] = requests;
    if (request === undefined) {
      throw new Error('no call');
    }
    // Worked out apart from the code: one token for each UTF-8 byte of the prompt, 16 a message
    // and 8 a block (system, content and tool spec), plus the answer cap (4 tokens a masked
    // character and 64 a string, at least 512), at 1 USD a million each (input and cache write
    // cost the same here).
    expect(request.maxTokens).toBe(expectedMaxTokens(request));
    expect(request.maxTokens).toBe(512);
    const encoder = new TextEncoder();
    const bytes = [
      ...request.system.map((block) => block.text),
      ...request.messages.flatMap((message) =>
        message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])),
      ),
    ].reduce((total, part) => total + encoder.encode(part).length, 0);
    const framing =
      request.messages.length * 16 +
      (request.system.length +
        request.messages.flatMap((message) => message.content).length +
        request.tools.length) *
        8;
    const estimate = new Decimal(bytes)
      .plus(framing)
      .plus(request.maxTokens)
      .div(1_000_000)
      .toString();
    expect((await data.jobs.used(data.owner, NOW)).spent).toBe(estimate);
    expect(new Decimal(estimate).lessThan('0.2')).toBe(true);
    expect((await data.job())?.status).toBe('failed');
  });

  it('a call charged exactly its estimate (its price unknown) is not logged as over it', async () => {
    const data = await setup(titles(2));
    const provider = translator(() => {
      throw new Error('socket hang up');
    });
    const reserved = recordReservations(data.jobs);
    const logs: string[] = [];
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider, { log: (message) => logs.push(message) }).tick();
    expect(reserved).toHaveLength(1);
    expect((await data.jobs.used(data.owner, NOW)).spent).toBe(reserved[0]);
    const [row] = await data.seeded.db.query<{ id: string }>('select id from translation_jobs');
    expect(logs).toEqual([`translation ${row?.id} failed: socket hang up`]);
  });

  it("a store with less left than the cap still translates: one call's estimate fits", async () => {
    // 0.05 left, under the 0.5 cap; one call (512 answer tokens and the prompt) fits.
    const data = await setup(titles(2), '0.05');
    const provider = translator();
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider, { maxUsd: '0.5' }).tick();
    expect(provider.asked).toHaveLength(1);
    expect((await data.jobs.used(data.owner, NOW)).spent).toBe(CALL_COST);
    expect((await data.job())?.status).toBe('done');
  });

  it("refuses a call whose estimate does not fit the store's budget left", async () => {
    // 0.001 left: the prompt alone (about 1 500 tokens) is 0.0015.
    const data = await setup(titles(2), '0.001');
    const provider = translator();
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider).tick();
    expect(provider.asked).toHaveLength(0);
    expect((await data.jobs.used(data.owner, NOW)).spent).toBe('0');
  });
});

describe('a batch whose estimate does not fit is asked in halves (5.8, F6)', () => {
  /** The stub bills almost nothing, so what is left barely moves between calls. */
  const tiny = { inputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1 };

  it("a batch too big for the cap or the store's budget is halved, each half within it", async () => {
    const whole = await setup(titles(4));
    const granted = recordReservations(whole.jobs);
    const once = translator(() => ({ usage: tiny }));
    await whole.runner(once).enqueueFor(whole.owner);
    await whole.runner(once).tick();
    expect(once.asked.map((batch) => batch.length)).toEqual([4]);
    const [four] = granted;
    if (four === undefined) {
      throw new Error('nothing reserved');
    }
    const limit = new Decimal(four).minus('0.000001');
    for (const where of ['cap', 'budget'] as const) {
      const data = await setup(titles(4), where === 'budget' ? limit.toString() : '1');
      const reserved = recordReservations(data.jobs);
      const provider = translator(() => ({ usage: tiny }));
      await data.runner(provider).enqueueFor(data.owner);
      // The cap keeps room for a canary beside a batch sent before any evidence (F3).
      const cap = limit.plus(aloneEstimate('Dish 0')).toString();
      await data.runner(provider, { maxUsd: where === 'cap' ? cap : '0.5' }).tick();
      expect(provider.asked.map((batch) => batch.length)).toEqual([2, 2]);
      expect(reserved).toHaveLength(2);
      expect(reserved.every((amount) => new Decimal(amount).lessThanOrEqualTo(limit))).toBe(true);
      expect((await data.translations.translated(data.owner, 'de')).size).toBe(4);
      expect(
        new Decimal((await data.jobs.used(data.owner, NOW)).spent).lessThanOrEqualTo(limit),
      ).toBe(true);
      expect((await data.job())?.status).toBe('done');
    }
  });

  it('a single string that does not fit stops the run, its source not kept, and waits for room', async () => {
    // 0.001 left: the prompt alone (about 1 500 tokens) is 0.0015.
    const data = await setup(titles(2), '0.001');
    const asked: string[] = [];
    const reserve = data.jobs.reserve.bind(data.jobs);
    data.jobs.reserve = async (attempt, amount, until, now) => {
      asked.push(amount);
      return reserve(attempt, amount, until, now);
    };
    const provider = translator();
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider).tick();
    // Both strings, then the first alone: the run stops before the second is tried.
    expect(asked).toHaveLength(2);
    expect(new Decimal(asked[1] ?? '0').lessThan(asked[0] ?? '0')).toBe(true);
    expect(provider.asked).toHaveLength(0);
    expect((await data.translations.translated(data.owner, 'de')).size).toBe(0);
    expect(await data.jobs.used(data.owner, NOW)).toEqual({ spent: '0', reserved: '0' });
    // With room again, the next run asks both.
    await data.seeded.db.query('update tiers set job_budget_usd = 1');
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider).tick();
    expect(provider.asked.map((batch) => batch.length)).toEqual([2]);
    expect((await data.translations.translated(data.owner, 'de')).size).toBe(2);
  });
});

describe("a string above the run's whole cap is skipped, never kept (5.8, G4, N2)", () => {
  const tiny = { inputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1 };

  it('is never sent, stored or struck, logged once a run, the strings beside it translated, and a run with a higher cap translates it', async () => {
    const long = 'Long '.repeat(600).trim();
    const data = await setup([itemFor('a', 'Soup', long), itemFor('b', 'Tea', '')]);
    const provider = translator(() => ({ usage: tiny }));
    const logs: string[] = [];
    // About 0.01 for the long one alone (3 000 characters sent, 6 064 answer tokens): above a
    // 0.005 cap however much is left; the short ones (about 0.002) fit, beside a canary too. The
    // long one is never asked nor the canary.
    expect(
      await runOn(data, provider, 0, {
        maxUsd: '0.005',
        log: (message) => logs.push(message),
        pickCanary: pickFirst([long]),
      }),
    ).toBe('done');
    expect(provider.asked).toEqual([['Soup', 'Tea']]);
    expect(await listedPairs(data)).toEqual([
      ['DE Soup', false],
      ['DE Tea', false],
    ]);
    expect(await strikeRows(data)).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(
      /^translation [0-9a-f]+: a string estimated at [\d.]+ is above the run's cap 0\.005, not asked until the cap is raised$/,
    );
    // It is still missing, so the language is queued again; that run asks nothing and costs nothing.
    const spent = await spentTotal(data);
    expect(await runOn(data, provider, 0, { maxUsd: '0.005' })).toBe('done');
    expect(provider.asked).toHaveLength(1);
    expect(await spentTotal(data)).toBe(spent);
    // The operator raises the cap: the next run translates it.
    expect(await runOn(data, provider, 0, { maxUsd: '0.5' })).toBe('done');
    expect(provider.asked.slice(1)).toEqual([[long]]);
    expect(await listedPairs(data)).toEqual([
      [`DE ${long}`, false],
      ['DE Soup', false],
      ['DE Tea', false],
    ]);
  });

  it('a string above the cap does not hold the loop: a batch of it and a never-sent string records the never-sent one and the run ends', async () => {
    const long = 'Long '.repeat(600).trim();
    const heavy = '1 2 3 4 5 6 7 8 9 10 11 12';
    expect(tooNumberHeavy(heavy)).toBe(true);
    const data = await setup([itemFor('a', heavy, long)]);
    const provider = translator(() => ({ usage: tiny }));
    expect(await runOn(data, provider, 0, { maxUsd: '0.005' })).toBe('done');
    expect(provider.asked).toEqual([]);
    expect(await listedPairs(data)).toEqual([[heavy, true]]);
    expect(await strikeRows(data)).toEqual([]);
  });

  it('a string that fits the whole cap but not what is left of a run that stored nothing is struck, never kept (the progress rule); the next run asks the rest', async () => {
    const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
    // The first call is cut and billed 0.0035 of a 0.005 cap: neither half (about 0.002 each)
    // fits what is left, though each fits the whole cap.
    const usage = {
      inputTokens: 3_500,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
    };
    const provider = translator(() => ({ stopReason: 'max_tokens', usage }));
    const logs: string[] = [];
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider, { maxUsd: '0.005', log: (line) => logs.push(line) }).tick();
    expect(provider.asked).toEqual([['Soup', 'Tea']]);
    // The run stored nothing: the first string of the call it stopped at (the first half's) is
    // struck, not kept (nothing shows the model fails on it); Tea, never reached, waits.
    expect((await data.translations.translated(data.owner, 'de')).size).toBe(0);
    expect(await strikeRows(data)).toEqual([[contentHash('Soup'), 0]]);
    const [row] = await data.seeded.db.query<{ id: string }>('select id from translation_jobs');
    expect(logs.filter((line) => line.includes('kept in its source language'))).toEqual([]);
    expect(logs.filter((line) => line.includes(STALL_STRUCK_LOG))).toEqual([
      expect.stringContaining(`translation ${row?.id}: ${contentHash('Soup')} ${STALL_STRUCK_LOG}`),
    ]);
    await data.seeded.db.query("delete from translation_jobs where status in ('done', 'failed')");
    // The next run, its cap whole again, asks only Tea; 20 hours on, Soup alone is translated.
    const next = translator();
    expect(await runOn(data, next, 0, { maxUsd: '0.005' })).toBe('done');
    expect(next.asked).toEqual([['Tea']]);
    expect(await runOn(data, next, 1, { maxUsd: '0.005' })).toBe('done');
    expect(next.asked).toEqual([['Tea'], ['Soup']]);
    expect(
      await data.translations.lookup(data.owner, 'de', [contentHash('Soup'), contentHash('Tea')]),
    ).toEqual(
      new Map([
        [contentHash('Soup'), 'DE Soup'],
        [contentHash('Tea'), 'DE Tea'],
      ]),
    );
    expect(await strikeRows(data)).toEqual([]);
  });
});

describe('a batch cut at the answer token cap is asked again in halves (round 11 F2)', () => {
  it('splits within the run, charging each call, and stores every string', async () => {
    const data = await setup(titles(5));
    const provider = translator((asked) =>
      Object.keys(asked).length > 2 ? { stopReason: 'max_tokens' } : {},
    );
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider).tick();
    expect(provider.asked.map((batch) => batch.length)).toEqual([5, 3, 2, 1, 2]);
    expect(await data.translations.listing(data.owner, 'de')).toHaveLength(5);
    expect(
      (await data.translations.listing(data.owner, 'de')).every(
        (entry) => entry.keptSource === undefined,
      ),
    ).toBe(true);
    expect((await data.jobs.used(data.owner, NOW)).spent).toBe('0.0055');
    expect(await data.job()).toMatchObject({ status: 'done' });
    expect(Number((await data.job())?.cost)).toBe(0.0055);
  });

  it('a single string still cut after its retry at 8 000, with a working model, is struck on evidence, then kept by a run 20 hours on after a probe answers, and never asked again', async () => {
    const data = await setup([itemFor('a', 'Soup', 'Endless'), itemFor('b', 'Tea', '')]);
    const caps: number[] = [];
    const provider = translator((asked, request) => {
      caps.push(request.maxTokens);
      return Object.values(asked).includes('Endless') ? { stopReason: 'max_tokens' } : {};
    });
    const logs: string[] = [];
    const log = (message: string) => logs.push(message);
    expect(await runOn(data, provider, 0, { log })).toBe('done');
    // "Endless" alone is asked once more with its answer cap at 8 000, still cut: Soup, the
    // witness, is asked again as the canary and answers, so Endless is struck, not kept.
    expect(provider.asked).toEqual([
      ['Soup', 'Endless', 'Tea'],
      ['Soup', 'Endless'],
      ['Soup'],
      ['Endless'],
      ['Endless'],
      ['Soup'],
      ['Tea'],
    ]);
    expect(caps[4]).toBe(8_000);
    expect(caps[3]).toBeLessThan(8_000);
    expect(logs).toEqual([expect.stringContaining(CUT_STRUCK_LOG)]);
    expect(await strikeRows(data)).toEqual([[contentHash('Endless'), 0]]);
    // The same day it waits; 20 hours on it is asked alone, cut twice again, and kept on the
    // evidence of a probe (Soup, the longest machine translation) answered after it.
    expect(await runOn(data, provider, 0.5, { log })).toBe('done');
    expect(provider.asked).toHaveLength(7);
    expect(await runOn(data, provider, 1, { log })).toBe('done');
    expect(provider.asked.slice(7)).toEqual([['Endless'], ['Endless'], ['Soup']]);
    expect(logs.slice(1)).toEqual([expect.stringContaining(CUT_KEPT_LOG)]);
    expect(
      await data.translations.lookup(data.owner, 'de', [
        contentHash('Soup'),
        contentHash('Endless'),
        contentHash('Tea'),
      ]),
    ).toEqual(
      new Map([
        [contentHash('Soup'), 'DE Soup'],
        [contentHash('Endless'), 'Endless'],
        [contentHash('Tea'), 'DE Tea'],
      ]),
    );
    expect(
      (await data.translations.listing(data.owner, 'de')).find(
        (entry) => entry.hash === contentHash('Endless'),
      ),
    ).toEqual({ hash: contentHash('Endless'), machine: 'Endless', keptSource: true });
    expect(await strikeRows(data)).toEqual([]);
    expect(await data.runner(provider).enqueueFor(data.owner)).toEqual([]);
  });

  it('a cut batch halves only the strings it sent: never-sent ones keep their source text once (round 12 F1)', async () => {
    const heavy = Array.from({ length: 2_048 }, () => '2').join(' ');
    const data = await setup([
      itemFor('a', 'Endless', heavy),
      itemFor('b', 'Box \u27e67\u27e7', ''),
    ]);
    const provider = translator((asked) =>
      Object.values(asked).includes('Endless') ? { stopReason: 'max_tokens' } : {},
    );
    expect(await runOn(data, provider, 0)).toBe('failed');
    // "Endless" alone was cut, so it is not asked again as a half: only once more at 8 000. Still
    // cut, with no other string to check the model against, it is not kept: the run fails, and it
    // waits 20 hours under a strike that shows no failure of it (F3).
    expect(provider.asked).toEqual([['Endless'], ['Endless']]);
    const hashes = [contentHash('Endless'), contentHash(heavy), contentHash('Box \u27e67\u27e7')];
    expect(await data.translations.lookup(data.owner, 'de', hashes)).toEqual(
      new Map([
        [contentHash(heavy), heavy],
        [contentHash('Box \u27e67\u27e7'), 'Box \u27e67\u27e7'],
      ]),
    );
    const listing = await data.translations.listing(data.owner, 'de');
    expect(listing).toHaveLength(2);
    expect(listing.every((entry) => entry.keptSource === true)).toBe(true);
    expect(await strikeFlags(data)).toEqual([[contentHash('Endless'), false]]);
    expect(await strikeRows(data)).toEqual([[contentHash('Endless'), 0]]);
    const twoCalls = new Decimal(CALL_COST).times(2).toString();
    expect((await data.jobs.used(data.owner, NOW)).spent).toBe(twoCalls);
    // The next run asks only Endless again: the never-sent strings were recorded once.
    expect(await runOn(data, provider, 1)).toBe('failed');
    expect(provider.asked).toEqual([['Endless'], ['Endless'], ['Endless'], ['Endless']]);
    expect(await data.translations.listing(data.owner, 'de')).toHaveLength(2);
  });

  it('a single string cut alone, then cut at 8 000, with nothing to check it against, is not kept: the run fails', async () => {
    const data = await setup([itemFor('a', 'Soup', '')]);
    const provider = translator(() => ({ stopReason: 'length' }));
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider).tick();
    expect(provider.asked).toEqual([['Soup'], ['Soup']]);
    expect((await data.translations.translated(data.owner, 'de')).size).toBe(0);
    expect(await strikeRows(data)).toEqual([[contentHash('Soup'), 0]]);
    expect(await strikeFlags(data)).toEqual([[contentHash('Soup'), false]]);
    expect((await data.jobs.used(data.owner, NOW)).spent).toBe(
      new Decimal(CALL_COST).times(2).toString(),
    );
    expect((await data.job())?.status).toBe('failed');
  });

  it('a single string cut at a cap already 8 000 is not asked again at 8 000: a canary answers after it, so it is struck', async () => {
    const long = 'word '.repeat(500).trim();
    const data = await setup([itemFor('a', 'Soup', long)]);
    const caps: number[] = [];
    const provider = translator((asked, request) => {
      caps.push(request.maxTokens);
      return Object.values(asked).includes(long) ? { stopReason: 'max_tokens' } : {};
    });
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider).tick();
    expect(provider.asked).toEqual([['Soup', long], ['Soup'], [long], ['Soup']]);
    expect(caps).toEqual([8_000, 512, 8_000, 512]);
    expect(await data.translations.lookup(data.owner, 'de', [contentHash(long)])).toEqual(
      new Map(),
    );
    expect(await strikeRows(data)).toEqual([[contentHash(long), 0]]);
  });

  it('a single string cut, then answering at 8 000 under its own reservation, is translated', async () => {
    const data = await setup([itemFor('a', 'Soup', '')]);
    const granted = recordReservations(data.jobs);
    const provider = translator((_asked, request) =>
      request.maxTokens < 8_000 ? { stopReason: 'max_tokens' } : {},
    );
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider).tick();
    expect(provider.asked).toEqual([['Soup'], ['Soup']]);
    // The retry reserves its own estimate: 8 000 - 512 more answer tokens at 1 USD a million.
    const [first, second] = granted;
    if (first === undefined || second === undefined) {
      throw new Error('two reservations');
    }
    expect(new Decimal(second).minus(first).toString()).toBe(
      new Decimal(8_000 - 512).div(1_000_000).toString(),
    );
    expect(await data.translations.lookup(data.owner, 'de', [contentHash('Soup')])).toEqual(
      new Map([[contentHash('Soup'), 'DE Soup']]),
    );
    expect((await data.translations.listing(data.owner, 'de'))[0]?.keptSource).toBeUndefined();
  });

  it('a single string cut whose retry does not fit what is left of a run that stored nothing is struck, never kept (the progress rule): asked once every 20 hours, its strike renewed', async () => {
    const cut = (_asked: Record<string, string>, request: TurnRequest) =>
      request.maxTokens < 8_000 ? { stopReason: 'max_tokens' } : {};
    // The cut call's and the retry's estimates, from a run with room for both.
    const uncapped = await setup([itemFor('a', 'Soup', '')]);
    const granted = recordReservations(uncapped.jobs);
    const all = translator(cut);
    await uncapped.runner(all).enqueueFor(uncapped.owner);
    await uncapped.runner(all).tick();
    const [first, retry] = granted;
    if (first === undefined || retry === undefined) {
      throw new Error('no reservations');
    }
    // A cap holding the first call and the retry each alone, but not the cut call's real cost
    // plus the retry: every run would pay for the cut and then have no room to retry.
    const cap = new Decimal(CALL_COST).plus(retry).minus('0.0001').toString();
    expect(new Decimal(retry).lessThanOrEqualTo(cap)).toBe(true);
    expect(new Decimal(first).lessThanOrEqualTo(cap)).toBe(true);
    const data = await setup([itemFor('a', 'Soup', '')]);
    const provider = translator(cut);
    const logs: string[] = [];
    await data
      .runner(provider, { maxUsd: cap, log: (line: string) => logs.push(line) })
      .enqueueFor(data.owner);
    await data.runner(provider, { maxUsd: cap, log: (line: string) => logs.push(line) }).tick();
    expect(provider.asked).toEqual([['Soup']]);
    expect((await data.translations.translated(data.owner, 'de')).size).toBe(0);
    expect(logs).toEqual([expect.stringContaining(`${contentHash('Soup')} ${STALL_STRUCK_LOG}`)]);
    expect(await strikeRows(data)).toEqual([[contentHash('Soup'), 0]]);
    await data.seeded.db.query("delete from translation_jobs where status in ('done', 'failed')");
    // Not asked again the same day; 20 hours on its cut call is paid once more, its strike moved.
    const log = (line: string) => logs.push(line);
    expect(await runOn(data, provider, 0.5, { maxUsd: cap, log })).toBe('done');
    expect(provider.asked).toEqual([['Soup']]);
    expect(await runOn(data, provider, 1, { maxUsd: cap, log })).toBe('done');
    expect(provider.asked).toEqual([['Soup'], ['Soup']]);
    expect(logs.slice(1)).toEqual([
      expect.stringContaining(`${contentHash('Soup')} ${STALL_RENEWED_LOG}`),
    ]);
    expect(await strikeRows(data)).toEqual([[contentHash('Soup'), DAY_SECS]]);
    expect((await data.translations.translated(data.owner, 'de')).size).toBe(0);
  });

  // Before (2026-11-26) this pinned "keeps nothing, struck nothing: the next run, at once, asks it
  // again and translates it", so the paid cut call repeated on every run while the budget refused
  // the retry. Now the paid cut call holds Soup back 20 hours (no failed answer of its own), and
  // the run 20 hours on translates it.
  it("a single string cut whose retry the store's budget refuses keeps nothing: it is held back 20 hours, then translated", async () => {
    const cut = (_asked: Record<string, string>, request: TurnRequest) =>
      request.maxTokens < 8_000 ? { stopReason: 'max_tokens' } : {};
    const uncapped = await setup([itemFor('a', 'Soup', '')]);
    const granted = recordReservations(uncapped.jobs);
    const all = translator(cut);
    await uncapped.runner(all).enqueueFor(uncapped.owner);
    await uncapped.runner(all).tick();
    const [first, retry] = granted;
    if (first === undefined || retry === undefined) {
      throw new Error('no reservations');
    }
    // A cap holding both calls, and a store budget that refuses the retry's reservation once.
    const data = await setup([itemFor('a', 'Soup', '')]);
    const reserve = data.jobs.reserve.bind(data.jobs);
    let calls = 0;
    data.jobs.reserve = async (...args) => {
      calls += 1;
      return calls === 2 ? false : reserve(...args);
    };
    const provider = translator(cut);
    const cap = new Decimal(first).plus(retry).plus('0.001').toString();
    const logs: string[] = [];
    await data.runner(provider, { maxUsd: cap }).enqueueFor(data.owner);
    await data.runner(provider, { maxUsd: cap, log: (line) => logs.push(line) }).tick();
    expect(provider.asked).toEqual([['Soup']]);
    expect((await data.translations.translated(data.owner, 'de')).size).toBe(0);
    expect(logs.some((line) => line.includes(PROGRESS_LOG))).toBe(false);
    expect(logs.filter((line) => line.includes(`struck: ${UNCHECKED_LOG}`))).toEqual([
      expect.stringContaining(contentHash('Soup')),
    ]);
    expect(await strikeRows(data)).toEqual([[contentHash('Soup'), 0]]);
    expect(await strikeFlags(data)).toEqual([[contentHash('Soup'), false]]);
    await data.seeded.db.query("delete from translation_jobs where status in ('done', 'failed')");
    // Not asked again within 20 hours; 20 hours on, its retry answers.
    expect(await runAt(data, provider, NOW + 3_600, { maxUsd: cap })).toBe('done');
    expect(provider.asked).toEqual([['Soup']]);
    expect(await runAt(data, provider, NOW + 20 * 3_600, { maxUsd: cap })).toBe('done');
    expect(provider.asked).toEqual([['Soup'], ['Soup'], ['Soup']]);
    expect(await strikeRows(data)).toEqual([]);
    expect(await data.translations.lookup(data.owner, 'de', [contentHash('Soup')])).toEqual(
      new Map([[contentHash('Soup'), 'DE Soup']]),
    );
    expect((await data.translations.listing(data.owner, 'de'))[0]?.keptSource).toBeUndefined();
  });

  it("a single string the store's budget refuses before any call of its own is not held back: nothing was paid, and the next run translates it", async () => {
    const data = await setup([itemFor('a', 'Soup', '')]);
    const reserve = data.jobs.reserve.bind(data.jobs);
    let reservations = 0;
    data.jobs.reserve = async (...args) => {
      reservations += 1;
      return reservations === 1 ? false : reserve(...args);
    };
    const provider = translator();
    const logs: string[] = [];
    expect(await runOn(data, provider, 0, { log: (line) => logs.push(line) })).toBe('done');
    expect(provider.asked).toEqual([]);
    expect(await strikeRows(data)).toEqual([]);
    expect(logs.filter((line) => line.includes('struck'))).toEqual([]);
    expect(await runOn(data, provider, 0)).toBe('done');
    expect(provider.asked).toEqual([['Soup']]);
    expect(await listedPairs(data)).toEqual([['DE Soup', false]]);
  });

  it("paid progress before a budget refusal after a paid failing call puts the rule off: a cut string's refused retry, or an unusable call's refused canary, strikes nothing, and the string waits for the next run", async () => {
    const cases: { name: string; answer: Answer; refuseAfter: number; asked: string[][] }[] = [
      {
        // The pair is cut (it holds Cake); Soup's half is translated, Cake's half is cut and its
        // retry's reservation is refused.
        name: 'a retry refused',
        answer: (asked, request) =>
          Object.values(asked).includes('Cake') && request.maxTokens < 8_000
            ? { stopReason: 'max_tokens' }
            : {},
        refuseAfter: 3,
        asked: [['Soup', 'Cake'], ['Soup'], ['Cake']],
      },
      {
        // The pair answers Soup and drops Cake; the next batch, Cake alone, is refused by the
        // provider, and its canary's reservation (the probe Soup) is refused.
        name: 'a canary refused',
        answer: (asked) => {
          const entries = Object.entries(asked);
          if (entries.length === 1 && entries[0]?.[1] === 'Cake') {
            return { stopReason: 'refusal' };
          }
          return {
            text: JSON.stringify({
              translations: Object.fromEntries(
                entries
                  .filter(([, value]) => value !== 'Cake')
                  .map(([id, value]) => [id, `DE ${value}`]),
              ),
            }),
          };
        },
        refuseAfter: 2,
        asked: [['Soup', 'Cake'], ['Cake']],
      },
    ];
    for (const entry of cases) {
      const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Cake', '')]);
      const provider = translator(entry.answer);
      const reserve = data.jobs.reserve.bind(data.jobs);
      data.jobs.reserve = async (...args) =>
        provider.asked.length === entry.refuseAfter ? false : reserve(...args);
      const logs: string[] = [];
      expect(await runOn(data, provider, 0, { log: (line) => logs.push(line) }), entry.name).toBe(
        'done',
      );
      expect(provider.asked, entry.name).toEqual(entry.asked);
      expect(await listedPairs(data), entry.name).toEqual([['DE Soup', false]]);
      expect(await strikeRows(data), entry.name).toEqual([]);
      expect(
        logs.filter((line) => line.includes(`struck: ${UNCHECKED_LOG}`)),
        entry.name,
      ).toEqual([]);
      expect(
        logs.filter((line) => line.includes('kept in its source language')),
        entry.name,
      ).toEqual([]);
      // Not held back: the next run, at once, asks Cake again.
      const before = provider.asked.length;
      data.jobs.reserve = reserve;
      await runOn(data, provider, 0);
      expect(provider.asked.slice(before)[0], entry.name).toEqual(['Cake']);
    }
  });

  it("a single string cut whose retry the store's budget refuses on every run: runs at +0h to +3h pay for its cut call once, then nothing until 20 hours on, never kept", async () => {
    const cut = (_asked: Record<string, string>, request: TurnRequest) =>
      request.maxTokens < 8_000 ? { stopReason: 'max_tokens' } : {};
    const data = await setup([itemFor('a', 'Soup', '')]);
    // Each run's second reservation, the retry's, is refused.
    const reserve = data.jobs.reserve.bind(data.jobs);
    let reservations = 0;
    data.jobs.reserve = async (...args) => {
      reservations += 1;
      return reservations % 2 === 0 ? false : reserve(...args);
    };
    const provider = translator(cut);
    const logs: string[] = [];
    const log = (line: string) => logs.push(line);
    const asked: number[] = [];
    for (const hours of [0, 1, 2, 3]) {
      expect(await runAt(data, provider, NOW + hours * 3_600, { log }), `${hours}`).toBe('done');
      asked.push(provider.asked.length);
    }
    expect(await runAt(data, provider, NOW + 20 * 3_600 - 1, { log })).toBe('done');
    asked.push(provider.asked.length);
    expect(asked).toEqual([1, 1, 1, 1, 1]);
    expect(await strikeRows(data)).toEqual([[contentHash('Soup'), 0]]);
    expect(await strikeFlags(data)).toEqual([[contentHash('Soup'), false]]);
    // 20 hours on its cut call is paid once more, the retry refused again: the strike renewed.
    expect(await runAt(data, provider, NOW + 20 * 3_600, { log })).toBe('done');
    expect(provider.asked).toEqual([['Soup'], ['Soup']]);
    expect(await strikeRows(data)).toEqual([[contentHash('Soup'), 20 * 3_600]]);
    expect(await strikeFlags(data)).toEqual([[contentHash('Soup'), false]]);
    expect((await data.translations.translated(data.owner, 'de')).size).toBe(0);
    expect(logs.filter((line) => line.includes(`struck: ${UNCHECKED_LOG}`))).toHaveLength(1);
    expect(logs.filter((line) => line.includes(`strike renewed: ${UNCHECKED_LOG}`))).toHaveLength(
      1,
    );
    expect(logs.some((line) => line.includes('kept in its source language'))).toBe(false);
  });

  it('a string whose retry never fits after its cut cascade is struck, never kept, by the first run that stores nothing: the strings after it are translated and spend stops growing', async () => {
    const usageOf = (request: TurnRequest) => ({
      inputTokens: 1_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: request.maxTokens,
    });
    // Any answer holding "Endless" is cut, billed its whole answer cap.
    const cut = (asked: Record<string, string>, request: TurnRequest) =>
      Object.values(asked).includes('Endless')
        ? { stopReason: 'max_tokens' as const, usage: usageOf(request) }
        : {};
    const items = [itemFor('a', 'Soup', 'Endless'), itemFor('b', 'Tea', '')];
    // The retry's estimate, from a run with room for it: the largest reservation granted.
    const uncapped = await setup(items);
    const granted = recordReservations(uncapped.jobs);
    const all = translator(cut);
    await uncapped.runner(all).enqueueFor(uncapped.owner);
    await uncapped.runner(all).tick();
    const retryEstimate = granted.reduce(
      (largest, amount) => (largest.greaterThan(amount) ? largest : new Decimal(amount)),
      new Decimal(0),
    );
    const cap = retryEstimate.plus('0.001').toString();
    const data = await setup(items);
    const provider = translator(cut);
    const logs: string[] = [];
    const spentAfter: string[] = [];
    const askedAfter: number[] = [];
    for (let run = 0; run < 4; run += 1) {
      await data.runner(provider, { maxUsd: cap }).enqueueFor(data.owner);
      await data.runner(provider, { maxUsd: cap, log: (line: string) => logs.push(line) }).tick();
      spentAfter.push((await data.jobs.used(data.owner, NOW)).spent);
      askedAfter.push(provider.asked.length);
    }
    const hashes = ['Soup', 'Endless', 'Tea'].map((text) => contentHash(text));
    expect(await data.translations.lookup(data.owner, 'de', hashes)).toEqual(
      new Map([
        [contentHash('Soup'), 'DE Soup'],
        [contentHash('Tea'), 'DE Tea'],
      ]),
    );
    expect(spentAfter[3]).toBe(spentAfter[2]);
    expect(logs).toEqual([
      expect.stringContaining(`${contentHash('Endless')} ${STALL_STRUCK_LOG}`),
    ]);
    expect(await strikeRows(data)).toEqual([[contentHash('Endless'), 0]]);
    // The first run stores Soup, so Endless (its retry unfit) is not struck and waits; the second
    // run stores nothing and stops at the same retry, so Endless is struck; the third asks only
    // Tea, the fourth nothing (Endless waits 20 hours).
    expect(provider.asked).toEqual([
      ['Soup', 'Endless', 'Tea'],
      ['Soup', 'Endless'],
      ['Soup'],
      ['Endless'],
      ['Endless', 'Tea'],
      ['Endless'],
      ['Tea'],
    ]);
    expect(askedAfter).toEqual([4, 6, 7, 7]);
  });

  it('stops at its cap between halves, storing what came back', async () => {
    // Before any evidence the cap keeps a canary's room beside a batch (F3): the first half is
    // billed that room too, so what is left after it holds not even one string.
    const room = aloneEstimate('Dish 0');
    const cut = (asked: Record<string, string>) =>
      Object.keys(asked).length > 2
        ? { stopReason: 'max_tokens' as const }
        : {
            usage: {
              inputTokens: 1_000 + tokensOf(room),
              cachedInputTokens: 0,
              cacheWriteTokens: 0,
              outputTokens: 100,
            },
          };
    const uncapped = await setup(titles(4));
    const granted = recordReservations(uncapped.jobs);
    const all = translator(cut);
    await uncapped.runner(all).enqueueFor(uncapped.owner);
    await uncapped.runner(all).tick();
    expect(all.asked.map((batch) => batch.length)).toEqual([4, 2, 2]);
    const [, firstHalf] = granted;
    if (firstHalf === undefined) {
      throw new Error('no half reserved');
    }
    // The cap holds the cut call, the first half and a canary's room; after them, not even one
    // string.
    const data = await setup(titles(4));
    const provider = translator(cut);
    await data.runner(provider).enqueueFor(data.owner);
    await data
      .runner(provider, { maxUsd: new Decimal(firstHalf).plus(CALL_COST).plus(room).toString() })
      .tick();
    expect(provider.asked.map((batch) => batch.length)).toEqual([4, 2]);
    expect(await data.translations.lookup(data.owner, 'de', [contentHash('Dish 0')])).toEqual(
      new Map([[contentHash('Dish 0'), 'DE Dish 0']]),
    );
    expect((await data.translations.translated(data.owner, 'de')).size).toBe(2);
    expect((await data.jobs.used(data.owner, NOW)).spent).toBe(
      new Decimal('0.0022').plus(room).toString(),
    );
    expect((await data.job())?.status).toBe('done');
  });

  it('a half that fails after another answered stores that one, then fails the job', async () => {
    const data = await setup(titles(4));
    const provider = translator((asked) => {
      const count = Object.keys(asked).length;
      if (count > 2) {
        return { stopReason: 'max_tokens' };
      }
      // "Dish 3", sent as "Dish ⟦2:3⟧" in the second half: the provider refuses it (no charge).
      if (Object.values(asked).some((value) => value.endsWith(':3\u27e7'))) {
        throw new LlmError('LLM request failed with status 529', 529);
      }
      return {};
    });
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider).tick();
    expect(provider.asked.map((batch) => batch.length)).toEqual([4, 2, 2]);
    expect((await data.translations.translated(data.owner, 'de')).size).toBe(2);
    expect((await data.jobs.used(data.owner, NOW)).spent).toBe('0.0022');
    expect((await data.job())?.status).toBe('failed');
  });

  it('a failure deep in a split stops the halves after it and fails the job', async () => {
    const data = await setup(titles(4));
    const provider = translator((asked) => {
      const values = Object.values(asked);
      // "Dish 0" with others is cut, "Dish 1" alone is refused by the provider (no charge).
      if (values.length > 1 && values.some((value) => value.endsWith(':0\u27e7'))) {
        return { stopReason: 'max_tokens' };
      }
      if (values.length === 1 && values[0]?.endsWith(':1\u27e7')) {
        throw new LlmError('LLM request failed with status 529', 529);
      }
      return {};
    });
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider).tick();
    // Dish 2 and Dish 3 are never asked: the run ends at the failure, Dish 0 stored first.
    expect(provider.asked.map((batch) => batch.length)).toEqual([4, 2, 1, 1]);
    expect(await data.translations.translated(data.owner, 'de')).toEqual(
      new Set([contentHash('Dish 0')]),
    );
    expect((await data.jobs.used(data.owner, NOW)).spent).toBe('0.0033');
    expect((await data.job())?.status).toBe('failed');
  });
});

describe('the progress rule: a run that stores nothing at its cap strikes one string, never keeps it (5.8)', () => {
  /** A canary's room, kept beside a batch sent before any evidence (F3). */
  const room = aloneEstimate('Soup');
  /** A cut answer billed its whole answer cap and a canary's room. */
  const billedCap = (request: TurnRequest) => ({
    stopReason: 'max_tokens' as const,
    usage: {
      inputTokens: 1_000 + tokensOf(room),
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: request.maxTokens,
    },
  });

  it('a cap holding one two-string call that is always cut: Soup is struck, Tea translated, spend stops growing, and Soup is translated alone 20 hours on (F1)', async () => {
    const cut = (asked: Record<string, string>, request: TurnRequest) =>
      Object.keys(asked).length > 1 ? billedCap(request) : {};
    const items = [itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')];
    const uncapped = await setup(items);
    const granted = recordReservations(uncapped.jobs);
    const all = translator(cut);
    await uncapped.runner(all).enqueueFor(uncapped.owner);
    await uncapped.runner(all).tick();
    const [pair] = granted;
    if (pair === undefined) {
      throw new Error('nothing reserved');
    }
    const cap = new Decimal(pair).plus(room).plus('0.0001').toString();
    const data = await setup(items);
    const provider = translator(cut);
    const logs: string[] = [];
    const spentAfter: string[] = [];
    const resolvedAfter: number[] = [];
    for (let run = 0; run < 4; run += 1) {
      await data.runner(provider, { maxUsd: cap }).enqueueFor(data.owner);
      await data.runner(provider, { maxUsd: cap, log: (line) => logs.push(line) }).tick();
      spentAfter.push((await data.jobs.used(data.owner, NOW)).spent);
      resolvedAfter.push((await data.translations.translated(data.owner, 'de')).size);
    }
    // Run 1: the pair is cut and leaves too little for Soup alone, nothing stored: Soup, the first
    // string of the call it stopped at, is struck, not kept. Run 2: Tea alone answers.
    expect(provider.asked).toEqual([['Soup', 'Tea'], ['Tea']]);
    expect(resolvedAfter).toEqual([0, 1, 1, 1]);
    expect(spentAfter[3]).toBe(spentAfter[1]);
    expect(logs.filter((line) => line.includes('kept in its source language'))).toEqual([]);
    expect(logs.filter((line) => line.includes(STALL_STRUCK_LOG))).toEqual([
      expect.stringContaining(contentHash('Soup')),
    ]);
    await data.seeded.db.query("delete from translation_jobs where status in ('done', 'failed')");
    // 20 hours on, Soup alone answers: the string the cap stopped at is translated, not lost.
    expect(await runOn(data, provider, 1, { maxUsd: cap })).toBe('done');
    expect(provider.asked).toEqual([['Soup', 'Tea'], ['Tea'], ['Soup']]);
    expect(
      await data.translations.lookup(data.owner, 'de', [contentHash('Soup'), contentHash('Tea')]),
    ).toEqual(
      new Map([
        [contentHash('Soup'), 'DE Soup'],
        [contentHash('Tea'), 'DE Tea'],
      ]),
    );
    expect(await strikeRows(data)).toEqual([]);
  });

  it('a string cut late in a run, after others drained the cap, is not kept: the next run translates it (F2a)', async () => {
    const cut = (asked: Record<string, string>, request: TurnRequest) =>
      Object.values(asked).includes('Soup') && request.maxTokens < 8_000
        ? { stopReason: 'max_tokens' as const }
        : {};
    const items = [itemFor('a', 'Tea', ''), itemFor('b', 'Soup', '')];
    // The retry's estimate, from a run with room for it: the largest reservation granted.
    const uncapped = await setup(items);
    const granted = recordReservations(uncapped.jobs);
    const all = translator(cut);
    await uncapped.runner(all).enqueueFor(uncapped.owner);
    await uncapped.runner(all).tick();
    const retryEstimate = granted.reduce(
      (largest, amount) => (largest.greaterThan(amount) ? largest : new Decimal(amount)),
      new Decimal(0),
    );
    // A fresh run holds Soup's cut call and its retry beside its canary (Tea, the probe, before
    // any evidence); after the cut pair and Tea, it does not hold the retry.
    const cap = new Decimal(CALL_COST)
      .plus(retryEstimate)
      .plus(aloneEstimate('Tea'))
      .plus('0.0001')
      .toString();
    const data = await setup(items);
    const provider = translator(cut);
    const logs: string[] = [];
    await data.runner(provider, { maxUsd: cap }).enqueueFor(data.owner);
    await data.runner(provider, { maxUsd: cap, log: (line) => logs.push(line) }).tick();
    expect(provider.asked).toEqual([['Tea', 'Soup'], ['Tea'], ['Soup']]);
    expect(await data.translations.translated(data.owner, 'de')).toEqual(
      new Set([contentHash('Tea')]),
    );
    expect(logs.some((line) => line.includes(PROGRESS_LOG))).toBe(false);
    await data.runner(provider, { maxUsd: cap }).enqueueFor(data.owner);
    await data.runner(provider, { maxUsd: cap, log: (line) => logs.push(line) }).tick();
    expect(provider.asked.slice(3)).toEqual([['Soup'], ['Soup']]);
    expect(await data.translations.lookup(data.owner, 'de', [contentHash('Soup')])).toEqual(
      new Map([[contentHash('Soup'), 'DE Soup']]),
    );
    expect(
      (await data.translations.listing(data.owner, 'de')).every(
        (entry) => entry.keptSource === undefined,
      ),
    ).toBe(true);
    expect(logs.some((line) => line.includes(PROGRESS_LOG))).toBe(false);
  });

  it('a string cut in a later batch of a run that stored an earlier one is not kept: the next run translates it (F2a)', async () => {
    // The first batch is billed a canary's room too, the room the cap keeps beside it (F3).
    const titleRoom = aloneEstimate('Dish 0');
    const cut = (asked: Record<string, string>, request: TurnRequest) => {
      if (Object.values(asked).includes('Soup')) {
        return request.maxTokens < 8_000 ? { stopReason: 'max_tokens' as const } : {};
      }
      return {
        usage: {
          inputTokens: 1_000 + tokensOf(titleRoom),
          cachedInputTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 100,
        },
      };
    };
    const items = [...titles(40), itemFor('s', 'Soup', '')];
    const uncapped = await setup(items);
    const granted = recordReservations(uncapped.jobs);
    const all = translator(cut);
    await uncapped.runner(all).enqueueFor(uncapped.owner);
    await uncapped.runner(all).tick();
    const retryEstimate = granted.reduce(
      (largest, amount) => (largest.greaterThan(amount) ? largest : new Decimal(amount)),
      new Decimal(0),
    );
    const cap = new Decimal(CALL_COST)
      .plus(titleRoom)
      .plus(retryEstimate)
      .plus('0.0005')
      .toString();
    const data = await setup(items);
    const provider = translator(cut);
    const logs: string[] = [];
    await data.runner(provider, { maxUsd: cap }).enqueueFor(data.owner);
    await data.runner(provider, { maxUsd: cap, log: (line) => logs.push(line) }).tick();
    // The forty titles are stored by the first batch; Soup, cut in the second, cannot be retried.
    expect(provider.asked.map((batch) => batch.length)).toEqual([40, 1]);
    expect((await data.translations.translated(data.owner, 'de')).size).toBe(40);
    expect(logs.some((line) => line.includes(PROGRESS_LOG))).toBe(false);
    await data.runner(provider, { maxUsd: cap }).enqueueFor(data.owner);
    await data.runner(provider, { maxUsd: cap }).tick();
    expect(provider.asked.slice(2)).toEqual([['Soup'], ['Soup']]);
    expect(await data.translations.lookup(data.owner, 'de', [contentHash('Soup')])).toEqual(
      new Map([[contentHash('Soup'), 'DE Soup']]),
    );
  });

  it('a retry that finds no cap left stops the run at its cap: a run that stored nothing strikes the string, never keeps it (M1)', async () => {
    const uncapped = await setup([itemFor('a', 'Soup', '')]);
    const granted = recordReservations(uncapped.jobs);
    const plain = translator();
    await uncapped.runner(plain).enqueueFor(uncapped.owner);
    await uncapped.runner(plain).tick();
    const [first] = granted;
    if (first === undefined) {
      throw new Error('nothing reserved');
    }
    // The cut call is billed at least the whole cap: its retry finds nothing left.
    const capTokens = new Decimal(first)
      .times(1_000_000)
      .toDecimalPlaces(0, Decimal.ROUND_UP)
      .toNumber();
    const cut = (_asked: Record<string, string>, request: TurnRequest) =>
      request.maxTokens < 8_000
        ? {
            stopReason: 'max_tokens' as const,
            usage: {
              inputTokens: capTokens,
              cachedInputTokens: 0,
              cacheWriteTokens: 0,
              outputTokens: 0,
            },
          }
        : {};
    const data = await setup([itemFor('a', 'Soup', '')]);
    const provider = translator(cut);
    const logs: string[] = [];
    await data.runner(provider, { maxUsd: first }).enqueueFor(data.owner);
    await data.runner(provider, { maxUsd: first, log: (line) => logs.push(line) }).tick();
    expect(provider.asked).toEqual([['Soup']]);
    expect(
      new Decimal((await data.jobs.used(data.owner, NOW)).spent).greaterThanOrEqualTo(first),
    ).toBe(true);
    expect(await data.translations.listing(data.owner, 'de')).toEqual([]);
    expect(logs.filter((line) => line.includes('kept in its source language'))).toEqual([]);
    expect(logs.filter((line) => line.includes(STALL_STRUCK_LOG))).toEqual([
      expect.stringContaining(contentHash('Soup')),
    ]);
    expect(await strikeRows(data)).toEqual([[contentHash('Soup'), 0]]);
  });

  it('a renewal refused before the retry is no stop at the cap: nothing is kept (M4)', async () => {
    const data = await setup([itemFor('a', 'Soup', '')]);
    const provider = translator((_asked, request) =>
      request.maxTokens < 8_000 ? { stopReason: 'max_tokens' } : {},
    );
    await data.runner(provider).enqueueFor(data.owner);
    // The check before the first call passes, the one before the retry is refused; the lease
    // itself (its renewals with onHeld) is kept.
    const original = data.translations.renew.bind(data.translations);
    let checks = 0;
    data.translations.renew = async (job, holder, now, onHeld) => {
      if (onHeld !== undefined) {
        return original(job, holder, now, onHeld);
      }
      checks += 1;
      return checks === 1 ? original(job, holder, now) : false;
    };
    const logs: string[] = [];
    await data.runner(provider, { log: (line) => logs.push(line) }).tick();
    data.translations.renew = original;
    expect(checks).toBe(2);
    expect(provider.asked).toEqual([['Soup']]);
    expect((await data.translations.translated(data.owner, 'de')).size).toBe(0);
    expect(logs.some((line) => line.includes(PROGRESS_LOG))).toBe(false);
    expect((await data.job())?.status).toBe('done');
  });

  it('a lease lost during the cut call is no stop at the cap: nothing is kept (M4)', async () => {
    const data = await setup([itemFor('a', 'Soup', '')]);
    const original = data.translations.renew.bind(data.translations);
    const provider = translator(async (_asked, request) => {
      if (request.maxTokens >= 8_000) {
        return {};
      }
      data.translations.renew = async (job, holder, now, onHeld) =>
        onHeld === undefined ? original(job, holder, now) : false;
      await new Promise((resolve) => setTimeout(resolve, 60));
      return { stopReason: 'max_tokens' };
    });
    await data.runner(provider).enqueueFor(data.owner);
    const logs: string[] = [];
    await data.runner(provider, { renewMs: 10, log: (line) => logs.push(line) }).tick();
    data.translations.renew = original;
    expect(provider.asked).toEqual([['Soup']]);
    expect((await data.translations.translated(data.owner, 'de')).size).toBe(0);
    expect(logs.some((line) => line.includes(PROGRESS_LOG))).toBe(false);
  });
});

describe('the translation runner and its lease (7, R7, F7)', () => {
  it('stops before a call once its lease is gone', async () => {
    const data = await setup(titles(2));
    const provider = translator();
    await data.runner(provider).enqueueFor(data.owner);
    const original = data.translations.renew.bind(data.translations);
    data.translations.renew = async () => false;
    await data.runner(provider).tick();
    data.translations.renew = original;
    expect(provider.asked).toEqual([]);
  });

  it('renews its lease and moves the reservation deadline while a call runs', async () => {
    const data = await setup(titles(2));
    const clock = { now: NOW };
    const deadlines: number[] = [];
    const provider = translator(async () => {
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
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider, { renewMs: 10, now: () => clock.now }).tick();
    expect(deadlines.at(-1)).toBeGreaterThan(deadlines[0] ?? Number.POSITIVE_INFINITY);
    expect((await data.job())?.status).toBe('done');
  });

  it('a lease lost during a call writes nothing: no translation, no end of the job', async () => {
    const data = await setup(titles(45));
    const provider = translator(async () => {
      await data.seeded.db.query("update translation_jobs set lease_holder = 'thief'");
      await new Promise((resolve) => setTimeout(resolve, 60));
      return {};
    });
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider, { renewMs: 10 }).tick();
    expect(provider.asked).toHaveLength(1);
    expect(await data.translations.translated(data.owner, 'de')).toEqual(new Set());
    expect(await data.job()).toMatchObject({ status: 'running', lease_holder: 'thief' });
    // The call is still charged.
    expect((await data.jobs.used(data.owner, NOW)).spent).toBe(CALL_COST);
  });

  it('a lease found lost during a call stops the run before its next call, though the row still names it', async () => {
    const data = await setup(titles(45));
    const provider = translator(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      return {};
    });
    await data.runner(provider).enqueueFor(data.owner);
    // The renewals during the call find the lease gone (the check before a call still passes),
    // so a put would not be fenced out: only the runner's own check stops it.
    const original = data.translations.renew.bind(data.translations);
    data.translations.renew = async (job, holder, now, onHeld) =>
      onHeld === undefined ? original(job, holder, now) : false;
    await data.runner(provider, { renewMs: 10 }).tick();
    data.translations.renew = original;
    expect(provider.asked).toHaveLength(1);
    expect((await data.jobs.used(data.owner, NOW)).spent).toBe(CALL_COST);
    expect(await data.translations.translated(data.owner, 'de')).toEqual(new Set());
  });

  it('a lease found lost during a half stops the split before its next half (round 12 F2)', async () => {
    const data = await setup(titles(4));
    const original = data.translations.renew.bind(data.translations);
    const provider = translator(async (asked) => {
      if (Object.keys(asked).length > 2) {
        return { stopReason: 'max_tokens' };
      }
      // During the first half, the renewals find the lease gone; the check before a call (no
      // onHeld) still passes, so only the runner's own check stops the second half.
      data.translations.renew = async (job, holder, now, onHeld) =>
        onHeld === undefined ? original(job, holder, now) : false;
      await new Promise((resolve) => setTimeout(resolve, 60));
      return {};
    });
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider, { renewMs: 10 }).tick();
    data.translations.renew = original;
    expect(provider.asked.map((batch) => batch.length)).toEqual([4, 2]);
    expect(await data.translations.translated(data.owner, 'de')).toEqual(new Set());
    expect((await data.jobs.used(data.owner, NOW)).spent).toBe('0.0022');
  });

  it('a lease lost between halves, the first half paid: the second half is never asked, nothing is written or kept (F6b)', async () => {
    const data = await setup(titles(4));
    const provider = translator(async (asked) => {
      if (Object.keys(asked).length > 2) {
        return { stopReason: 'max_tokens' };
      }
      // The first half answers (and is charged 0.0025); another holder takes the lease before the
      // second.
      await data.seeded.db.query("update translation_jobs set lease_holder = 'thief'");
      return {
        usage: { inputTokens: 2_400, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 100 },
      };
    });
    await data.runner(provider).enqueueFor(data.owner);
    const logs: string[] = [];
    // A cap that holds each batch and a canary's room (F3), but not the second half after the
    // first: a stop at the cap, were the lease checked later.
    await data.runner(provider, { maxUsd: '0.0055', log: (line) => logs.push(line) }).tick();
    expect(provider.asked.map((batch) => batch.length)).toEqual([4, 2]);
    expect((await data.jobs.used(data.owner, NOW)).spent).toBe('0.0036');
    expect(await data.translations.listing(data.owner, 'de')).toEqual([]);
    expect(logs.some((line) => line.includes('kept in its source language'))).toBe(false);
    expect(await data.job()).toMatchObject({ status: 'running', lease_holder: 'thief' });
  });

  it('a put refused (the lease fenced it out) ends the run', async () => {
    const data = await setup(titles(45));
    const provider = translator();
    await data.runner(provider).enqueueFor(data.owner);
    data.translations.put = async () => false;
    await data.runner(provider).tick();
    expect(provider.asked).toHaveLength(1);
  });
});

describe('the strings a storefront translates (7)', () => {
  it('title, summary, the description cut at 4 KiB, and topics', () => {
    const item = {
      title: 'Soup',
      summary: 'Hot',
      description: 'é'.repeat(DESCRIPTION_TRANSLATED_CHARS + 10),
      topics: ['Starters', 'Warm'],
    } as unknown as CatalogItem;
    const strings = itemStrings(item);
    expect(strings).toEqual([
      'Soup',
      'Hot',
      'é'.repeat(DESCRIPTION_TRANSLATED_CHARS),
      'Starters',
      'Warm',
    ]);
    expect(itemStrings({ ...item, description: '', summary: undefined })).toEqual([
      'Soup',
      'Starters',
      'Warm',
    ]);
  });

  it('trims each string and skips empty ones, keyed by the hash of the trimmed text', () => {
    const catalog = {
      items: new Map([
        ['a', { title: '  Soup ', description: '   ', topics: [' '] } as unknown as CatalogItem],
      ]),
      schema: undefined,
    } as unknown as StoreCatalog;
    expect([...catalogStrings(catalog)]).toEqual([[contentHash('Soup'), 'Soup']]);
  });
});

describe('a string whose answer changed a number keeps its source text, 20 hours on (7, round 3 F1, F1)', () => {
  /** A model that writes 6 for the placeholder of `changed`, and translates the rest. */
  const changing = (changed: readonly string[]) =>
    translator((asked) => ({
      text: JSON.stringify({
        translations: Object.fromEntries(
          Object.entries(asked).map(([id, value]) => [
            id,
            changed.includes(value) ? value.replace(/\u27e6\d+:\d+\u27e7/, '6') : `DE ${value}`,
          ]),
        ),
      }),
    }));
  const CHANGED_STRUCK_LOG = 'a string whose answer changed a number is asked again in 20 hours';
  const CHANGED_KEPT_LOG =
    'a string whose answer changed a number, at least 20 hours after an answer of its own failed, is kept in its source language';

  const NUMBERS_UNSEEN_LOG =
    "strike renewed: its answer changed a number again, but no other text's numbers came back intact";

  it('is struck on day 0 (a strike its own failure made), asked alone 20 hours on and kept once it changes again while another numbered string comes back intact, then never asked or queued again (F1)', async () => {
    const data = await setup([itemFor('w', '5 oz tea', ''), itemFor('e', '2 eggs', '')]);
    const provider = changing(['\u27e61:5\u27e7 oz tea']);
    const logs: string[] = [];
    const log = (line: string) => logs.push(line);
    expect(await runOn(data, provider, 0, { log })).toBe('done');
    // The model is sent the number as a placeholder and wrote another number; 2 eggs is translated.
    expect(provider.asked).toEqual([['\u27e61:5\u27e7 oz tea', '\u27e62:2\u27e7 eggs']]);
    expect(await listedPairs(data)).toEqual([['DE 2 eggs', false]]);
    expect(await strikeRows(data)).toEqual([[contentHash('5 oz tea'), 0]]);
    expect(await strikeFlags(data)).toEqual([[contentHash('5 oz tea'), true]]);
    expect(logs.filter((line) => line.includes(CHANGED_STRUCK_LOG))).toHaveLength(1);
    // A same-day run asks nothing; 19 hours on still nothing.
    expect(await runAt(data, provider, NOW + 19 * 3_600, { log })).toBe('done');
    expect(provider.asked).toHaveLength(1);
    // 20 hours on it is asked alone and changes the number again; the probe 2 eggs, holding a
    // placeholder, comes back intact, so it keeps its source text.
    expect(await runAt(data, provider, NOW + 20 * 3_600, { log })).toBe('done');
    expect(provider.asked).toEqual([
      ['\u27e61:5\u27e7 oz tea', '\u27e62:2\u27e7 eggs'],
      ['\u27e61:5\u27e7 oz tea'],
      ['\u27e61:2\u27e7 eggs'],
    ]);
    expect(await data.translations.lookup(data.owner, 'de', [contentHash('5 oz tea')])).toEqual(
      new Map([[contentHash('5 oz tea'), '5 oz tea']]),
    );
    expect(await listedPairs(data)).toEqual([
      ['5 oz tea', true],
      ['DE 2 eggs', false],
    ]);
    expect(await strikeRows(data)).toEqual([]);
    expect(logs.filter((line) => line.includes(CHANGED_KEPT_LOG))).toHaveLength(1);
    expect(logs.filter((line) => line.includes(NUMBERS_UNSEEN_LOG))).toEqual([]);
    // The next catalog load queues nothing, and a run asks nothing: it is not paid for again.
    expect(await data.runner(provider).enqueueFor(data.owner)).toEqual([]);
    await data.translations.enqueue(data.owner, 'de', NOW + DAY_SECS);
    await data.runner(provider, { now: () => NOW + DAY_SECS }).tick();
    expect(provider.asked).toHaveLength(3);
  });

  it('a model that mangles every number, on day 0 and day 1, keeps nothing: each numbered string is struck, then its strike renewed, and the strings are translated once the model recovers (F1)', async () => {
    const numbered = ['5 oz tea', '2 eggs', '3 pears'];
    const data = await setup([
      ...numbered.map((text, index) => itemFor(`n${index}`, text, '')),
      itemFor('t', 'Bread', ''),
    ]);
    const mangler = translator((asked) => ({
      text: JSON.stringify({
        translations: Object.fromEntries(
          Object.entries(asked).map(([id, value]) => [
            id,
            value.replace(/\u27e6\d+:\d+\u27e7/, '6'),
          ]),
        ),
      }),
    }));
    const logs: string[] = [];
    const log = (line: string) => logs.push(line);
    expect(await runOn(data, mangler, 0, { log })).toBe('done');
    expect(await listedPairs(data)).toEqual([['Bread', false]]);
    expect(await strikeFlags(data)).toEqual(
      numbered.map((text): [string, boolean] => [contentHash(text), true]).sort(),
    );
    // Day 1: each struck string asked alone changes its number again; its numbered canary (another
    // struck string) changes its own too, so no number came back intact: nothing is kept, every
    // strike is renewed to now.
    const before = mangler.asked.length;
    expect(await runOn(data, mangler, 1, { log })).toBe('done');
    expect(mangler.asked.length - before).toBe(3);
    expect(await listedPairs(data)).toEqual([['Bread', false]]);
    expect(await strikeRows(data)).toEqual(
      numbered.map((text): [string, number] => [contentHash(text), DAY_SECS]).sort(),
    );
    expect(logs.filter((line) => line.includes(CHANGED_KEPT_LOG))).toEqual([]);
    expect(logs.filter((line) => line.includes(NUMBERS_UNSEEN_LOG))).toHaveLength(3);
    // Day 2, the model recovered: every numbered string is translated, none kept.
    const working = translator();
    expect(await runOn(data, working, 2)).toBe('done');
    expect(await listedPairs(data)).toEqual([
      ['Bread', false],
      ['DE 2 eggs', false],
      ['DE 3 pears', false],
      ['DE 5 oz tea', false],
    ]);
    expect(await strikeRows(data)).toEqual([]);
  });

  it('with no other numbered string anywhere, a string whose number changes again is never kept: its strike is renewed every 20 hours at no canary call, until the merchant types its text (F1)', async () => {
    const data = await setup([itemFor('w', '5 oz tea', ''), itemFor('s', 'Soup', '')]);
    const provider = changing(['\u27e61:5\u27e7 oz tea']);
    const logs: string[] = [];
    const log = (line: string) => logs.push(line);
    expect(await runOn(data, provider, 0, { log })).toBe('done');
    expect(provider.asked).toEqual([['\u27e61:5\u27e7 oz tea', 'Soup']]);
    for (const day of [1, 2]) {
      expect(await runOn(data, provider, day, { log })).toBe('done');
      expect(await strikeRows(data)).toEqual([[contentHash('5 oz tea'), day * DAY_SECS]]);
      expect(await strikeFlags(data)).toEqual([[contentHash('5 oz tea'), true]]);
    }
    // One call a day, the string alone: Soup holds no placeholder, so no canary is asked.
    expect(provider.asked).toEqual([
      ['\u27e61:5\u27e7 oz tea', 'Soup'],
      ['\u27e61:5\u27e7 oz tea'],
      ['\u27e61:5\u27e7 oz tea'],
    ]);
    expect(await listedPairs(data)).toEqual([['DE Soup', false]]);
    expect(logs.filter((line) => line.includes(CHANGED_KEPT_LOG))).toEqual([]);
    expect(logs.filter((line) => line.includes(NUMBERS_UNSEEN_LOG))).toEqual([
      expect.stringContaining(contentHash('5 oz tea')),
      expect.stringContaining(contentHash('5 oz tea')),
    ]);
  });

  it('a one-off changed number is translated 20 hours on, never kept', async () => {
    const data = await setup([itemFor('w', '5 oz tea', '')]);
    expect(await runOn(data, changing(['\u27e61:5\u27e7 oz tea']), 0)).toBe('done');
    const working = translator();
    expect(await runOn(data, working, 1)).toBe('done');
    expect(working.asked).toEqual([['\u27e61:5\u27e7 oz tea']]);
    expect(await listedPairs(data)).toEqual([['DE 5 oz tea', false]]);
    expect(await strikeRows(data)).toEqual([]);
  });

  it('a model that changes every number keeps nothing on day 0 and is no evidence: one call, the rest translated, each numbered string struck', async () => {
    const numbered = ['5 oz tea', '2 eggs', '3 pears'];
    const data = await setup([
      ...numbered.map((text, index) => itemFor(`n${index}`, text, '')),
      itemFor('t', 'Bread', ''),
    ]);
    const masked = (text: string, index: number) =>
      text.replace(/^\d+/, `\u27e6${index + 1}:$&\u27e7`);
    const provider = changing(numbered.map(masked));
    expect(await runOn(data, provider, 0)).toBe('done');
    expect(provider.asked).toEqual([[...numbered.map(masked), 'Bread']]);
    expect(await listedPairs(data)).toEqual([['DE Bread', false]]);
    expect(await strikeRows(data)).toEqual(
      numbered.map((text): [string, number] => [contentHash(text), 0]).sort(),
    );
    expect(await strikeFlags(data)).toEqual(
      numbered.map((text): [string, boolean] => [contentHash(text), true]).sort(),
    );
  });

  it('a changed number is no evidence: a lone canary that changes a number gets a second canary, and the run fails when that is unusable', async () => {
    const data = await setup([
      itemFor('a', 'Soup', ''),
      itemFor('b', '5 oz tea', ''),
      itemFor('c', 'Tea', ''),
    ]);
    const provider = translator((asked) => {
      const values = Object.values(asked);
      if (values.includes('Soup') || values.includes('Tea')) {
        return { stopReason: 'refusal' };
      }
      return {
        text: JSON.stringify({
          translations: Object.fromEntries(Object.keys(asked).map((id) => [id, '6 oz Tee'])),
        }),
      };
    });
    expect(await runOn(data, provider, 0, { pickCanary: pickFirst(['5 oz tea']) })).toBe('failed');
    // The batch refused; its fresh canary changed its number (struck, no evidence); a second
    // canary refused too: the run fails, keeping nothing. The changed one is struck as its own
    // failure; with no probe, the batch's first string, Soup, is held back too (F2: no failure).
    expect(provider.asked).toEqual([
      ['Soup', '\u27e61:5\u27e7 oz tea', 'Tea'],
      ['\u27e61:5\u27e7 oz tea'],
      ['Soup'],
    ]);
    expect(await listedPairs(data)).toEqual([]);
    expect(await strikeFlags(data)).toEqual(
      [
        [contentHash('5 oz tea'), true],
        [contentHash('Soup'), false],
      ].sort(),
    );
  });

  it('a changed number is never the witness: a canary after it is a probe or a fresh string, not the changed one', async () => {
    const data = await setup([
      itemFor('a', 'A much longer 5 oz tea', ''),
      itemFor('b', 'Soup', ''),
      itemFor('c', 'Tea', ''),
    ]);
    const longMasked = 'A much longer \u27e61:5\u27e7 oz tea';
    const provider = translator((asked) => {
      const values = Object.values(asked);
      if (values.length === 1 && values[0] === 'Soup') {
        return { stopReason: 'refusal' };
      }
      return {
        text: JSON.stringify({
          translations: Object.fromEntries(
            Object.entries(asked).map(([id, value]) => [
              id,
              value === longMasked ? 'Viel 6 Tee' : `DE ${value}`,
            ]),
          ),
        }),
      };
    });
    // The first batch answers Tea and changes the long one: Tea, not the long one, is the witness.
    await strikeAgo(data, 'Soup', DAY_SECS);
    expect(await runOn(data, provider, 0)).toBe('done');
    expect(provider.asked).toEqual([[longMasked, 'Tea'], ['Soup'], ['Tea']]);
  });

  /** A machine translation of `text` stored before the run: a probe. */
  const probeOf = async (data: Setup, text: string) =>
    data.seeded.db.query(
      `insert into translations (owner, lang, content_hash, text, created_at)
       values ($1, 'de', $2, $3, $4)`,
      [data.owner, contentHash(text), `DE ${text}`, NOW],
    );
  /** The answer that writes 6 for the placeholder of every string asked. */
  const mangled = (asked: Record<string, string>) => ({
    text: JSON.stringify({
      translations: Object.fromEntries(
        Object.entries(asked).map(([id, value]) => [id, value.replace(/\u27e6\d+:\d+\u27e7/, '6')]),
      ),
    }),
  });

  it('a string translated without a placeholder is no evidence for numbers, and a canary whose number changed asks no canary of its own: kept nothing, the strike renewed (F1)', async () => {
    const data = await setup([
      itemFor('t', 'Tea', ''),
      itemFor('s', 'Soup', ''),
      itemFor('w', '5 oz tea', ''),
      itemFor('e', '2 eggs', ''),
    ]);
    await strikeAgo(data, '5 oz tea', DAY_SECS);
    await strikeAgo(data, '2 eggs', DAY_SECS);
    // The batch refused; Tea, its fresh canary, answers; Soup alone refused; the witness Tea
    // refused; the struck 5 oz tea, the second canary, changes its number.
    let calls = 0;
    const provider = translator((asked) => {
      calls += 1;
      if (calls === 2) {
        return {};
      }
      return calls === 5 ? mangled(asked) : { stopReason: 'refusal' };
    });
    const logs: string[] = [];
    expect(
      await runOn(data, provider, 0, {
        pickCanary: pickFirst(['Tea', '5 oz tea']),
        log: (line) => logs.push(line),
      }),
    ).toBe('failed');
    expect(provider.asked).toEqual([
      ['Tea', 'Soup'],
      ['Tea'],
      ['Soup'],
      ['Tea'],
      ['\u27e61:5\u27e7 oz tea'],
    ]);
    expect(await listedPairs(data)).toEqual([['DE Tea', false]]);
    expect(await strikeRows(data)).toEqual(
      [
        [contentHash('2 eggs'), -DAY_SECS],
        [contentHash('5 oz tea'), 0],
        [contentHash('Soup'), 0],
      ].sort(),
    );
    expect(logs.filter((line) => line.includes(CHANGED_KEPT_LOG))).toEqual([]);
    expect(logs.filter((line) => line.includes(NUMBERS_UNSEEN_LOG))).toEqual([
      expect.stringContaining(contentHash('5 oz tea')),
    ]);
  });

  for (const witness of ['mangled', 'refused'] as const) {
    it(`numbers seen intact before a failure are no evidence after it: a witness ${witness} after a refused half, the second canary's changed number keeps nothing (F1)`, async () => {
      const data = await setup([
        itemFor('b', 'Box 5', ''),
        itemFor('s', 'Soup', ''),
        itemFor('p', '7 pears', ''),
      ]);
      await strikeAgo(data, '7 pears', DAY_SECS);
      // The batch refused; Box 5, its fresh canary, comes back intact; Soup alone refused; the
      // witness Box 5 comes back mangled (or refused); the struck 7 pears, the second canary,
      // changes its number.
      let calls = 0;
      const provider = translator((asked) => {
        calls += 1;
        if (calls === 2) {
          return {};
        }
        if (calls === 5 || (calls === 4 && witness === 'mangled')) {
          return mangled(asked);
        }
        return { stopReason: 'refusal' };
      });
      const logs: string[] = [];
      expect(
        await runOn(data, provider, 0, {
          pickCanary: pickFirst(['Box 5']),
          log: (line) => logs.push(line),
        }),
      ).toBe('failed');
      expect(provider.asked).toEqual([
        ['Box \u27e61:5\u27e7', 'Soup'],
        ['Box \u27e61:5\u27e7'],
        ['Soup'],
        ['Box \u27e61:5\u27e7'],
        ['\u27e61:7\u27e7 pears'],
      ]);
      expect(await listedPairs(data)).toEqual([['DE Box 5', false]]);
      // 7 pears is renewed, never kept; no canary answered after Soup, so Soup is held back.
      expect(await strikeRows(data)).toEqual(
        [
          [contentHash('7 pears'), 0],
          [contentHash('Soup'), 0],
        ].sort(),
      );
      expect(await strikeFlags(data)).toEqual(
        [
          [contentHash('7 pears'), true],
          [contentHash('Soup'), false],
        ].sort(),
      );
      expect(logs.filter((line) => line.includes(CHANGED_KEPT_LOG))).toEqual([]);
      expect(logs.filter((line) => line.includes(NUMBERS_UNSEEN_LOG))).toEqual([
        expect.stringContaining(contentHash('7 pears')),
      ]);
    });
  }

  it('a numbered canary that does not fit what is left of the cap is not asked: the strike is renewed and the run goes on to the next string (F1)', async () => {
    const data = await setup([
      itemFor('a', 'Soup 5', ''),
      itemFor('b', 'Cake', ''),
      itemFor('e', '2 eggs', ''),
    ]);
    await probeOf(data, '2 eggs');
    await strikeAgo(data, 'Soup 5', DAY_SECS);
    await strikeAgo(data, 'Cake', DAY_SECS);
    // Soup 5 is billed 0.0035 of 0.005: neither the probe 2 eggs nor Cake (about 0.002) fits.
    const provider = translator((asked) => ({
      ...mangled(asked),
      usage: { inputTokens: 3_500, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
    }));
    const logs: string[] = [];
    expect(
      await runOn(data, provider, 0, { maxUsd: '0.005', log: (line) => logs.push(line) }),
    ).toBe('done');
    expect(provider.asked).toEqual([['Soup \u27e61:5\u27e7']]);
    expect(await listedPairs(data)).toEqual([['DE 2 eggs', false]]);
    // Soup 5 renewed for want of evidence; Cake, next, stalls at the cap and is renewed too.
    expect(await strikeRows(data)).toEqual(
      [
        [contentHash('Cake'), 0],
        [contentHash('Soup 5'), 0],
      ].sort(),
    );
    expect(logs.filter((line) => line.includes(NUMBERS_UNSEEN_LOG))).toHaveLength(1);
    expect(logs.filter((line) => line.includes(STALL_RENEWED_LOG))).toHaveLength(1);
  });

  it('a numbered canary that throws judged nothing: the strike is left as it was, and the run fails (F1, F3, F7)', async () => {
    const data = await setup([itemFor('w', '5 oz tea', ''), itemFor('e', '2 eggs', '')]);
    await probeOf(data, '2 eggs');
    await strikeAgo(data, '5 oz tea', DAY_SECS);
    const provider = translator((asked) => {
      if (Object.values(asked).some((value) => value.includes('eggs'))) {
        throw new LlmError('LLM request failed with status 529', 529);
      }
      return mangled(asked);
    });
    expect(await runOn(data, provider, 0)).toBe('failed');
    expect(provider.asked).toEqual([['\u27e61:5\u27e7 oz tea'], ['\u27e61:2\u27e7 eggs']]);
    expect(await listedPairs(data)).toEqual([['DE 2 eggs', false]]);
    expect(await strikeRows(data)).toEqual([[contentHash('5 oz tea'), -DAY_SECS]]);
    expect(await strikeFlags(data)).toEqual([[contentHash('5 oz tea'), true]]);
  });

  it('a numbered canary the budget refuses stops the run: the strike is renewed and the next string waits (F1)', async () => {
    const data = await setup([
      itemFor('w', '5 oz tea', ''),
      itemFor('b', 'Cake', ''),
      itemFor('e', '2 eggs', ''),
    ]);
    await probeOf(data, '2 eggs');
    await strikeAgo(data, '5 oz tea', DAY_SECS);
    await strikeAgo(data, 'Cake', DAY_SECS);
    let reservations = 0;
    const reserve = data.jobs.reserve.bind(data.jobs);
    data.jobs.reserve = async (attempt, amount, until, now) => {
      reservations += 1;
      return reservations === 2 ? false : reserve(attempt, amount, until, now);
    };
    const provider = translator(mangled);
    expect(await runOn(data, provider, 0)).toBe('done');
    expect(provider.asked).toEqual([['\u27e61:5\u27e7 oz tea']]);
    expect(await strikeRows(data)).toEqual(
      [
        [contentHash('5 oz tea'), 0],
        [contentHash('Cake'), -DAY_SECS],
      ].sort(),
    );
  });

  it('a numbered canary the budget refuses on every run renews the strike each time: runs at +0h, +1h and +2h pay one call, then nothing until 20 hours on (F1)', async () => {
    const data = await setup([itemFor('w', '5 oz tea', ''), itemFor('e', '2 eggs', '')]);
    await probeOf(data, '2 eggs');
    await strikeAgo(data, '5 oz tea', DAY_SECS);
    // The budget refuses the reservation that follows each answer: the check's.
    let refuseNext = false;
    const reserve = data.jobs.reserve.bind(data.jobs);
    data.jobs.reserve = async (attempt, amount, until, now) => {
      if (refuseNext) {
        refuseNext = false;
        return false;
      }
      return reserve(attempt, amount, until, now);
    };
    const provider = translator((asked) => {
      refuseNext = true;
      return mangled(asked);
    });
    const hour = 3_600;
    const asked: number[] = [];
    for (const at of [0, hour, 2 * hour, 20 * hour - 1, 20 * hour]) {
      expect(await runAt(data, provider, NOW + at)).toBe('done');
      asked.push(provider.asked.length);
    }
    expect(asked).toEqual([1, 1, 1, 1, 2]);
    expect(provider.asked).toEqual([['\u27e61:5\u27e7 oz tea'], ['\u27e61:5\u27e7 oz tea']]);
    expect(await listedPairs(data)).toEqual([['DE 2 eggs', false]]);
    expect(await strikeRows(data)).toEqual([[contentHash('5 oz tea'), 20 * hour]]);
    expect(await strikeFlags(data)).toEqual([[contentHash('5 oz tea'), true]]);
  });

  for (const check of ['refused', 'dropped'] as const) {
    it(`a struck check canary ${check} brings no number evidence: the changed string is not kept, its strike renewed to now (F2)`, async () => {
      const data = await setup([itemFor('w', '5 oz tea', ''), itemFor('e', '2 eggs', '')]);
      await strikeAgo(data, '5 oz tea', DAY_SECS);
      await strikeAgo(data, '2 eggs', DAY_SECS);
      // No probe: the check canary is the struck 2 eggs, whose every answer is refused (or drops it).
      const provider = translator((asked) => {
        if (Object.values(asked).some((value) => value.includes('eggs'))) {
          return check === 'refused'
            ? { stopReason: 'refusal' }
            : { text: JSON.stringify({ translations: {} }) };
        }
        return mangled(asked);
      });
      const logs: string[] = [];
      expect(await runOn(data, provider, 0, { log: (line) => logs.push(line) })).toBe('failed');
      // 5 oz tea alone, its check 2 eggs; then 2 eggs alone, with nothing left to check it.
      expect(provider.asked).toEqual([
        ['\u27e61:5\u27e7 oz tea'],
        ['\u27e61:2\u27e7 eggs'],
        ['\u27e61:2\u27e7 eggs'],
      ]);
      expect(await listedPairs(data)).toEqual([]);
      expect(await strikeRows(data)).toEqual(
        [
          [contentHash('2 eggs'), 0],
          [contentHash('5 oz tea'), 0],
        ].sort(),
      );
      expect(await strikeFlags(data)).toEqual(
        [
          [contentHash('2 eggs'), true],
          [contentHash('5 oz tea'), true],
        ].sort(),
      );
      expect(logs.filter((line) => line.includes(CHANGED_KEPT_LOG))).toEqual([]);
      expect(logs.filter((line) => line.includes(NUMBERS_UNSEEN_LOG))).toEqual([
        expect.stringContaining(contentHash('5 oz tea')),
      ]);
    });
  }

  it('a lease lost during the call whose number changed: the check is never sent and the strike stays as it was (F3)', async () => {
    const data = await setup([itemFor('w', '5 oz tea', ''), itemFor('e', '2 eggs', '')]);
    await probeOf(data, '2 eggs');
    await strikeAgo(data, '5 oz tea', DAY_SECS);
    const provider = translator(async (asked) => {
      await data.seeded.db.query("update translation_jobs set lease_holder = 'thief'");
      await new Promise((resolve) => setTimeout(resolve, 60));
      return mangled(asked);
    });
    const logs: string[] = [];
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider, { renewMs: 10, log: (line) => logs.push(line) }).tick();
    expect(provider.asked).toEqual([['\u27e61:5\u27e7 oz tea']]);
    expect(await listedPairs(data)).toEqual([['DE 2 eggs', false]]);
    expect(await strikeRows(data)).toEqual([[contentHash('5 oz tea'), -DAY_SECS]]);
    expect(await strikeFlags(data)).toEqual([[contentHash('5 oz tea'), true]]);
    expect(logs.filter((line) => line.includes(CHANGED_KEPT_LOG))).toEqual([]);
    expect(logs.filter((line) => line.includes(NUMBERS_UNSEEN_LOG))).toEqual([]);
    expect(await data.job()).toMatchObject({ status: 'running', lease_holder: 'thief' });
  });

  it('a lease lost while the number check runs: whether its numbers came back intact, the check was refused or it threw, nothing is kept, the strike stays as it was, and a throw still fails the run (F3)', async () => {
    // The call changes the number again; the lease is lost while the canary, the probe 2 eggs,
    // runs, and it comes back translated with its number intact, refused, or a provider failure.
    // Either another holder takes it, or the renewals during the canary find it gone while the row
    // still names this holder, so a put or a strike renewal would not be fenced out by the store:
    // only the runner's own check stops it. A check that threw still fails the run with its error.
    const cases = [
      { name: 'stolen', stolen: true, refused: false, threw: false },
      { name: 'found lost', stolen: false, refused: false, threw: false },
      { name: 'found lost, the check refused', stolen: false, refused: true, threw: false },
      { name: 'found lost, the check threw', stolen: false, refused: false, threw: true },
    ];
    for (const { name, stolen, refused, threw } of cases) {
      const data = await setup([itemFor('w', '5 oz tea', ''), itemFor('e', '2 eggs', '')]);
      await probeOf(data, '2 eggs');
      await strikeAgo(data, '5 oz tea', DAY_SECS);
      let calls = 0;
      const provider = translator(async (asked) => {
        calls += 1;
        if (calls === 1) {
          return mangled(asked);
        }
        if (stolen) {
          await data.seeded.db.query("update translation_jobs set lease_holder = 'thief'");
        }
        await new Promise((resolve) => setTimeout(resolve, 60));
        if (threw) {
          throw new LlmError('LLM request failed with status 500', 500, new Decimal('0.0011'));
        }
        return refused ? { stopReason: 'refusal' } : {};
      });
      const logs: string[] = [];
      await data.runner(provider).enqueueFor(data.owner);
      const original = data.translations.renew.bind(data.translations);
      data.translations.renew = async (job, holder, now, onHeld) =>
        onHeld !== undefined && calls > 1 ? false : original(job, holder, now, onHeld);
      await data.runner(provider, { renewMs: 10, log: (line) => logs.push(line) }).tick();
      data.translations.renew = original;
      expect(provider.asked, name).toEqual([['⟦1:5⟧ oz tea'], ['⟦1:2⟧ eggs']]);
      expect(await listedPairs(data), name).toEqual([['DE 2 eggs', false]]);
      expect(await strikeRows(data), name).toEqual([[contentHash('5 oz tea'), -DAY_SECS]]);
      expect(await strikeFlags(data), name).toEqual([[contentHash('5 oz tea'), true]]);
      expect(
        logs.filter((line) => line.includes(CHANGED_KEPT_LOG)),
        name,
      ).toEqual([]);
      expect(
        logs.filter((line) => line.includes(NUMBERS_UNSEEN_LOG)),
        name,
      ).toEqual([]);
      expect(
        logs.filter((line) => line.includes(' failed: ')),
        name,
      ).toEqual(threw ? [expect.stringContaining('LLM request failed with status 500')] : []);
      expect(await data.job(), name).toMatchObject({
        status: 'running',
        lease_holder: stolen ? 'thief' : HOLDER,
      });
    }
  });

  it('a lease lost while a call that changed a number runs, for a string with no strike: nothing is struck and no strike is logged (F3)', async () => {
    // The renewals during the call find the lease gone while the row still names this holder.
    const data = await setup([itemFor('w', '5 oz tea', '')]);
    let calls = 0;
    const provider = translator(async (asked) => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 60));
      return mangled(asked);
    });
    const logs: string[] = [];
    await data.runner(provider).enqueueFor(data.owner);
    const original = data.translations.renew.bind(data.translations);
    data.translations.renew = async (job, holder, now, onHeld) =>
      onHeld !== undefined && calls > 0 ? false : original(job, holder, now, onHeld);
    await data.runner(provider, { renewMs: 10, log: (line) => logs.push(line) }).tick();
    data.translations.renew = original;
    expect(provider.asked).toEqual([['\u27e61:5\u27e7 oz tea']]);
    expect(await listedPairs(data)).toEqual([]);
    expect(await strikeRows(data)).toEqual([]);
    expect(logs.filter((line) => line.includes(CHANGED_STRUCK_LOG))).toEqual([]);
    expect(await data.job()).toMatchObject({ status: 'running', lease_holder: HOLDER });
  });
});

describe('the admin sees which machine row is a kept source text (7, round 4)', () => {
  it('marks only the kept string of a batch, the kept one second', async () => {
    const data = await setup([itemFor('w', 'Green tea', '5 oz tea'), itemFor('e', '2 eggs', '')]);
    const provider = translator((asked) => ({
      text: JSON.stringify({
        translations: Object.fromEntries(
          Object.entries(asked).map(([id, value]) => [
            id,
            value === '\u27e61:5\u27e7 oz tea' ? '6 oz Tee' : `DE ${value}`,
          ]),
        ),
      }),
    }));
    expect(await runOn(data, provider, 0)).toBe('done');
    expect(provider.asked).toEqual([
      ['Green tea', '\u27e61:5\u27e7 oz tea', '\u27e62:2\u27e7 eggs'],
    ]);
    // Changed once: struck; changed again 20 hours on, asked alone, while the probe 2 eggs comes
    // back with its number intact: kept.
    expect(await runOn(data, provider, 1)).toBe('done');
    expect(provider.asked).toEqual([
      ['Green tea', '\u27e61:5\u27e7 oz tea', '\u27e62:2\u27e7 eggs'],
      ['\u27e61:5\u27e7 oz tea'],
      ['\u27e61:2\u27e7 eggs'],
    ]);
    const listing = await data.translations.listing(data.owner, 'de');
    expect(
      listing.sort((left, right) => (left.machine ?? '').localeCompare(right.machine ?? '')),
    ).toEqual([
      { hash: contentHash('5 oz tea'), machine: '5 oz tea', keptSource: true },
      { hash: contentHash('2 eggs'), machine: 'DE 2 eggs' },
      { hash: contentHash('Green tea'), machine: 'DE Green tea' },
    ]);
    // A later machine translation of the same string clears the mark.
    await data.seeded.db.query(
      `insert into translation_jobs (id, owner, lang, status, created_at, lease_holder, attempt)
       values ('later', $1, 'de', 'running', $2, $3, 1)`,
      [data.owner, NOW, HOLDER],
    );
    const job = { id: 'later', owner: data.owner, lang: 'de', attempt: 1 };
    const hash = contentHash('5 oz tea');
    expect(await data.translations.put(job, HOLDER, new Map([[hash, '5 oz Tee']]), NOW)).toBe(true);
    expect(
      (await data.translations.listing(data.owner, 'de')).find((entry) => entry.hash === hash),
    ).toEqual({ hash, machine: '5 oz Tee' });
  });
});

describe('never-sent strings in a batch (round 13)', () => {
  it('a cut batch halves only its sendable strings: no prompt is asked twice (F3)', async () => {
    const heavy = Array.from({ length: 2_048 }, () => '3').join(' ');
    const data = await setup([
      itemFor('a', 'Alpha', ''),
      itemFor('b', 'Beta', ''),
      itemFor('c', 'Gamma', ''),
      itemFor('d', 'Box \u27e67\u27e7', heavy),
      itemFor('e', 'Art. 12\u200b34', 'Size 38\u00ad40'),
    ]);
    const provider = translator((asked) =>
      Object.keys(asked).length > 2 ? { stopReason: 'max_tokens' } : {},
    );
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider).tick();
    // Halves of the seven strings would ask [Alpha, Beta, Gamma] again.
    expect(provider.asked).toEqual([['Alpha', 'Beta', 'Gamma'], ['Alpha', 'Beta'], ['Gamma']]);
    const prompts = provider.asked.map((batch) => batch.join('\n'));
    expect(new Set(prompts).size).toBe(prompts.length);
    expect((await data.translations.translated(data.owner, 'de')).size).toBe(7);
    expect((await data.jobs.used(data.owner, NOW)).spent).toBe('0.0033');
    expect((await data.job())?.status).toBe('done');
    expect(Number((await data.job())?.cost)).toBe(0.0033);
  });

  it('a batch of only never-sent strings is recorded with no reservation, and the run goes on (F4)', async () => {
    const heavy = Array.from({ length: 2_048 }, () => '4').join(' ');
    const sources = ['Box \u27e67\u27e7', heavy, 'Art. 12\u200b34', 'Size 38\u00ad40'];
    const data = await setup([
      itemFor('a', 'Box \u27e67\u27e7', heavy),
      itemFor('b', 'Art. 12\u200b34', 'Size 38\u00ad40'),
    ]);
    // A reservation would find no room and stop the run.
    const reserve = vi.spyOn(data.jobs, 'reserve').mockResolvedValue(false);
    const provider = translator();
    await data.runner(provider).enqueueFor(data.owner);
    expect(await data.runner(provider).tick()).toBe(true);
    expect(provider.asked).toEqual([]);
    expect(reserve).not.toHaveBeenCalled();
    const listing = await data.translations.listing(data.owner, 'de');
    expect(listing).toHaveLength(4);
    expect(listing.every((entry) => entry.keptSource === true)).toBe(true);
    expect(
      await data.translations.lookup(
        data.owner,
        'de',
        sources.map((text) => contentHash(text)),
      ),
    ).toEqual(new Map(sources.map((text) => [contentHash(text), text])));
    expect(await data.jobs.used(data.owner, NOW)).toEqual({ spent: '0', reserved: '0' });
    expect((await data.job())?.status).toBe('done');
    expect(await data.runner(provider).enqueueFor(data.owner)).toEqual([]);
  });

  it('a full batch of number-heavy strings does not stop the run: the next string is translated in the same tick (F5)', async () => {
    const heavy = (index: number) => `${'1 '.repeat(20)}${index}`;
    const items = Array.from({ length: 41 }, (_unused, index) =>
      itemFor(`h${index}`, heavy(index), ''),
    );
    const data = await setup([...items, itemFor('s', 'Soup', '')]);
    const reserve = vi.spyOn(data.jobs, 'reserve');
    const provider = translator();
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider).tick();
    expect(nextBatch(items.map((item) => [contentHash(item.title), item.title]))).toHaveLength(40);
    expect(provider.asked).toEqual([['Soup']]);
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(
      await data.translations.lookup(data.owner, 'de', [
        contentHash('Soup'),
        contentHash(heavy(0)),
        contentHash(heavy(40)),
      ]),
    ).toEqual(
      new Map([
        [contentHash('Soup'), 'DE Soup'],
        [contentHash(heavy(0)), heavy(0)],
        [contentHash(heavy(40)), heavy(40)],
      ]),
    );
    expect((await data.translations.translated(data.owner, 'de')).size).toBe(42);
    expect((await data.jobs.used(data.owner, NOW)).spent).toBe(CALL_COST);
    expect((await data.job())?.status).toBe('done');
  });

  it('nextBatch counts a string holding a bracket or a hidden glue as nothing (F6)', () => {
    const long = `Soup ${'x'.repeat(11_795)}`;
    const bracket = `Box \u27e6 ${'y'.repeat(12_000)}`;
    const glue = `Art. 12\u200b34 ${'z'.repeat(12_000)}`;
    const missing = [
      ['short', 'Tea'],
      ['bracket', bracket],
      ['glue', glue],
      ['long', long],
      ['after', 'Cake'],
    ] as const;
    // 73 + 0 + 0 + 11 870 is under 12 000; "Cake" (74 more) is not.
    expect(nextBatch(missing).map((source) => source.id)).toEqual([
      'short',
      'bracket',
      'glue',
      'long',
    ]);
  });
});

describe('only paid progress puts the progress rule off (5.8, second confirming review F1, F4, F6)', () => {
  const tiny = { inputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1 };
  /** Billed 0.0035, so a 0.005 cap has no room left for another call (about 0.002). */
  const drained = {
    inputTokens: 3_500,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
  };
  /** An answer leaving out every string the call asked for. */
  const dropAll = () => ({ text: JSON.stringify({ translations: {} }) });

  it('never-sent strings recorded for free do not put the rule off: the stalled string is struck in the same run, never kept', async () => {
    /** A canary's room, kept beside a batch sent before any evidence (F3). */
    const room = aloneEstimate('Soup');
    /** A cut answer billed its whole answer cap and a canary's room. */
    const billedCap = (request: TurnRequest) => ({
      stopReason: 'max_tokens' as const,
      usage: {
        inputTokens: 1_000 + tokensOf(room),
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: request.maxTokens,
      },
    });
    const cut = (asked: Record<string, string>, request: TurnRequest) =>
      Object.keys(asked).length > 1 ? billedCap(request) : {};
    const heavy = (index: number) => `${'1 '.repeat(20)}${index}`;
    // One never-sent string in the pair's batch, or a whole batch of them before it.
    for (const neverSent of [
      [itemFor('n', 'Box \u27e67\u27e7', '')],
      Array.from({ length: 41 }, (_unused, index) => itemFor(`h${index}`, heavy(index), '')),
    ]) {
      const items = [...neverSent, itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')];
      const uncapped = await setup(items);
      const granted = recordReservations(uncapped.jobs);
      const all = translator(cut);
      await uncapped.runner(all).enqueueFor(uncapped.owner);
      await uncapped.runner(all).tick();
      const [pair] = granted;
      if (pair === undefined) {
        throw new Error('nothing reserved');
      }
      const cap = new Decimal(pair).plus(room).plus('0.0001').toString();
      const data = await setup(items);
      const provider = translator(cut);
      const logs: string[] = [];
      const spentAfter: string[] = [];
      const resolvedAfter: number[] = [];
      for (let run = 0; run < 3; run += 1) {
        await data.runner(provider, { maxUsd: cap }).enqueueFor(data.owner);
        await data.runner(provider, { maxUsd: cap, log: (line) => logs.push(line) }).tick();
        spentAfter.push((await data.jobs.used(data.owner, NOW)).spent);
        resolvedAfter.push((await data.translations.translated(data.owner, 'de')).size);
      }
      // Run 1 records the never-sent strings for free, pays for the cut pair and stops at Soup:
      // Soup is struck, not kept. Run 2 translates Tea; run 3 asks nothing (Soup waits).
      const free = neverSent.length;
      expect(provider.asked).toEqual([['Soup', 'Tea'], ['Tea']]);
      expect(resolvedAfter).toEqual([free, free + 1, free + 1]);
      expect(spentAfter[2]).toBe(spentAfter[1]);
      expect(logs.filter((line) => line.includes(STALL_STRUCK_LOG))).toEqual([
        expect.stringContaining(contentHash('Soup')),
      ]);
      expect(await strikeRows(data)).toEqual([[contentHash('Soup'), 0]]);
    }
  });

  it('a cut call billed past the whole cap leaves no cap for its halves: with only a never-sent string recorded, the first half is struck, never kept', async () => {
    const data = await setup([
      itemFor('n', 'Box \u27e67\u27e7', ''),
      itemFor('a', 'Soup', ''),
      itemFor('b', 'Tea', ''),
    ]);
    // The pair (about 0.002) is cut and billed 0.01, over its estimate and the 0.005 cap.
    const over = {
      inputTokens: 10_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
    };
    const provider = translator(() => ({ stopReason: 'max_tokens', usage: over }));
    const logs: string[] = [];
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider, { maxUsd: '0.005', log: (line) => logs.push(line) }).tick();
    expect(provider.asked).toEqual([['Soup', 'Tea']]);
    expect(await data.translations.translated(data.owner, 'de')).toEqual(
      new Set([contentHash('Box \u27e67\u27e7')]),
    );
    expect(logs.filter((line) => line.includes(STALL_STRUCK_LOG))).toEqual([
      expect.stringContaining(contentHash('Soup')),
    ]);
    expect(await strikeRows(data)).toEqual([[contentHash('Soup'), 0]]);
  });

  it('a string whose retry is above the whole cap is judged as a string still cut: struck on the evidence of a canary after it, kept only by a run 20 hours on (F2)', async () => {
    const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
    // Every call holding Soup is cut for almost nothing; Soup's retry at 8 000 (about 0.0095) is
    // above the 0.005 cap, so it is never sent. Tea alone answers.
    const provider = translator((asked) =>
      Object.values(asked).includes('Soup') ? { stopReason: 'max_tokens', usage: tiny } : {},
    );
    const logs: string[] = [];
    const log = (line: string) => logs.push(line);
    expect(await runOn(data, provider, 0, { maxUsd: '0.005', log })).toBe('done');
    // Tea, the canary asked after Soup's cut, answers: Soup is struck, not kept.
    expect(provider.asked).toEqual([['Soup', 'Tea'], ['Soup'], ['Tea']]);
    expect(
      await data.translations.lookup(data.owner, 'de', [contentHash('Soup'), contentHash('Tea')]),
    ).toEqual(new Map([[contentHash('Tea'), 'DE Tea']]));
    expect(logs.filter((line) => line.includes("above the run's cap"))).toEqual([]);
    expect(logs).toEqual([expect.stringContaining(CUT_STRUCK_LOG)]);
    expect(await strikeRows(data)).toEqual([[contentHash('Soup'), 0]]);
    // 20 hours on, Soup alone is cut again and Tea, now a probe, answers after it: Soup is kept.
    expect(await runOn(data, provider, 1, { maxUsd: '0.005', log })).toBe('done');
    expect(provider.asked.slice(3)).toEqual([['Soup'], ['Tea']]);
    expect(logs.slice(1)).toEqual([expect.stringContaining(CUT_KEPT_LOG)]);
    expect(
      await data.translations.lookup(data.owner, 'de', [contentHash('Soup'), contentHash('Tea')]),
    ).toEqual(
      new Map([
        [contentHash('Soup'), 'Soup'],
        [contentHash('Tea'), 'DE Tea'],
      ]),
    );
    expect(await strikeRows(data)).toEqual([]);
  });

  it('a string whose retry is above the whole cap, under an outage that cuts every answer, is never kept', async () => {
    const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
    const provider = translator(() => ({ stopReason: 'max_tokens', usage: tiny }));
    for (const day of [0, 1, 2]) {
      await runOn(data, provider, day, { maxUsd: '0.005' });
    }
    expect((await data.translations.translated(data.owner, 'de')).size).toBe(0);
  });

  it('strings above the whole cap are skipped, no progress: the string a later batch stalled at is struck, never kept (F6a, N2)', async () => {
    // Eleven titles of 1 020 characters, each above the 0.005 cap at once (about 0.0066): skipped,
    // never sent or stored. The batch, Soup and Tea, is cut and billed 0.0035: neither half
    // (about 0.002) fits what is left.
    const letters = 'ABCDEFGHIJK';
    const long = [...letters].map((letter) =>
      itemFor(`l${letter}`, `${'Long '.repeat(203)}Dish${letter}`, ''),
    );
    const data = await setup([...long, itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
    const provider = translator(() => ({ stopReason: 'max_tokens', usage: drained }));
    const logs: string[] = [];
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider, { maxUsd: '0.005', log: (line) => logs.push(line) }).tick();
    expect(provider.asked).toEqual([['Soup', 'Tea']]);
    expect(logs.filter((line) => line.includes("above the run's cap"))).toHaveLength(11);
    const translated = await data.translations.translated(data.owner, 'de');
    expect(translated.size).toBe(0);
    expect(translated.has(contentHash('Soup'))).toBe(false);
    expect(translated.has(contentHash('Tea'))).toBe(false);
    expect(logs.filter((line) => line.includes(STALL_STRUCK_LOG))).toEqual([
      expect.stringContaining(contentHash('Soup')),
    ]);
    expect(await strikeRows(data)).toEqual([[contentHash('Soup'), 0]]);
  });

  it('a number changed again 20 hours after its own strike is kept, paid progress: the struck string stalled at the cap after it keeps its strike (F1)', async () => {
    const data = await setup([
      itemFor('a', 'Soup 5', ''),
      itemFor('b', 'Cake', ''),
      itemFor('e', '2 eggs', ''),
    ]);
    await data.seeded.db.query(
      `insert into translations (owner, lang, content_hash, text, created_at)
       values ($1, 'de', $2, 'DE 2 eggs', $3)`,
      [data.owner, contentHash('2 eggs'), NOW],
    );
    await strikeAgo(data, 'Soup 5', DAY_SECS);
    await strikeAgo(data, 'Cake', DAY_SECS);
    // Soup 5 alone changes its number again, billed 0.0029 of 0.005; the probe 2 eggs (about
    // 0.002) still fits, comes back intact for 0.0011, and Cake (about 0.002) no longer fits.
    const provider = translator((asked) =>
      Object.values(asked).some((value) => value.includes('eggs'))
        ? {}
        : {
            usage: { ...drained, inputTokens: 2_900 },
            text: JSON.stringify({
              translations: Object.fromEntries(Object.keys(asked).map((id) => [id, 'Suppe 6'])),
            }),
          },
    );
    const logs: string[] = [];
    expect(
      await runOn(data, provider, 0, { maxUsd: '0.005', log: (line) => logs.push(line) }),
    ).toBe('done');
    expect(provider.asked).toEqual([['Soup \u27e61:5\u27e7'], ['\u27e61:2\u27e7 eggs']]);
    expect(await listedPairs(data)).toEqual([
      ['DE 2 eggs', false],
      ['Soup 5', true],
    ]);
    expect(await strikeRows(data)).toEqual([[contentHash('Cake'), -DAY_SECS]]);
    expect(logs.filter((line) => line.includes(STALL_RENEWED_LOG))).toEqual([]);
  });

  it('paid progress before a stall at the cap puts the rule off: the stalled string waits', async () => {
    const cases: {
      name: string;
      items: CatalogItem[];
      answer: Answer;
      cap: string;
      resolved: string[];
      kept: boolean;
    }[] = [
      {
        name: 'a translation (Tea dropped beside it)',
        items: [itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')],
        answer: (asked) => {
          const [first] = Object.keys(asked);
          return {
            usage: drained,
            text: JSON.stringify({ translations: first === undefined ? {} : { [first]: 'Suppe' } }),
          };
        },
        cap: '0.005',
        resolved: ['Soup'],
        kept: false,
      },
      {
        name: 'translations from both halves of a cut batch (Tea dropped in the first)',
        items: [itemFor('a', 'Soup', ''), itemFor('b', 'Tea', ''), itemFor('c', 'Cake', '')],
        answer: (asked) => {
          const entries = Object.entries(asked);
          if (entries.length > 2) {
            return { stopReason: 'max_tokens', usage: tiny };
          }
          return {
            usage: entries.some(([, value]) => value === 'Cake') ? drained : tiny,
            text: JSON.stringify({
              translations: Object.fromEntries(
                entries
                  .filter(([, value]) => value !== 'Tea')
                  .map(([id, value]) => [id, `DE ${value}`]),
              ),
            }),
          };
        },
        cap: '0.005',
        resolved: ['Soup', 'Cake'],
        kept: false,
      },
    ];
    for (const entry of cases) {
      const data = await setup(entry.items);
      const provider = translator(entry.answer);
      const logs: string[] = [];
      await data.runner(provider).enqueueFor(data.owner);
      await data.runner(provider, { maxUsd: entry.cap, log: (line) => logs.push(line) }).tick();
      expect(await data.translations.translated(data.owner, 'de'), entry.name).toEqual(
        new Set(entry.resolved.map((text) => contentHash(text))),
      );
      expect(
        (await data.translations.listing(data.owner, 'de'))[0]?.keptSource ?? false,
        entry.name,
      ).toBe(entry.kept);
      expect(
        logs.filter((line) => line.includes(PROGRESS_LOG)),
        entry.name,
      ).toEqual([]);
    }
  });

  it('a single string dropped is no paid progress: with no room left for its canary it is struck, never kept', async () => {
    const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
    // The pair is dropped for almost nothing, Soup alone dropped and billed 0.0035: Tea, its
    // canary (about 0.002), no longer fits what is left.
    const provider = translator((asked) => ({
      ...dropAll(),
      usage: Object.keys(asked).length > 1 ? tiny : drained,
    }));
    const logs: string[] = [];
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider, { maxUsd: '0.005', log: (line) => logs.push(line) }).tick();
    expect(provider.asked).toEqual([['Soup', 'Tea'], ['Soup']]);
    expect((await data.translations.translated(data.owner, 'de')).size).toBe(0);
    expect(logs.filter((line) => line.includes('kept in its source language'))).toEqual([]);
    expect(logs.filter((line) => line.includes(STALL_STRUCK_LOG))).toEqual([
      expect.stringContaining(contentHash('Soup')),
    ]);
    expect(await strikeRows(data)).toEqual([[contentHash('Soup'), 0]]);
  });

  it('a string still cut at 8 000 is no paid progress: with no room left for its canary it is struck, never kept, and the string after it is translated by the next run', async () => {
    const usageOf = (request: TurnRequest) => ({
      inputTokens: 2_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: request.maxTokens,
    });
    // Every call holding Soup is cut; only the one at 8 000 is billed (its whole answer cap).
    const cut = (asked: Record<string, string>, request: TurnRequest) =>
      Object.values(asked).includes('Soup')
        ? {
            stopReason: 'max_tokens' as const,
            usage: request.maxTokens === 8_000 ? usageOf(request) : tiny,
          }
        : {};
    const items = [itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')];
    const uncapped = await setup(items);
    const granted = recordReservations(uncapped.jobs);
    const all = translator(cut);
    await uncapped.runner(all).enqueueFor(uncapped.owner);
    await uncapped.runner(all).tick();
    const retryEstimate = granted.reduce(
      (largest, amount) => (largest.greaterThan(amount) ? largest : new Decimal(amount)),
      new Decimal(0),
    );
    // Room for the retry beside its canary (Tea, before any evidence); after it is billed 0.010,
    // above its estimate, none for Tea (about 0.002).
    const cap = retryEstimate.plus(aloneEstimate('Tea')).plus('0.0001').toString();
    const data = await setup(items);
    const provider = translator(cut);
    const logs: string[] = [];
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider, { maxUsd: cap, log: (line) => logs.push(line) }).tick();
    expect(provider.asked).toEqual([['Soup', 'Tea'], ['Soup'], ['Soup']]);
    expect((await data.translations.translated(data.owner, 'de')).size).toBe(0);
    expect(logs.filter((line) => line.includes('kept in its source language'))).toEqual([]);
    expect(logs.filter((line) => line.includes(STALL_STRUCK_LOG))).toEqual([
      expect.stringContaining(contentHash('Soup')),
    ]);
    await data.seeded.db.query("delete from translation_jobs where status in ('done', 'failed')");
    expect(await runOn(data, provider, 0, { maxUsd: cap })).toBe('done');
    expect(provider.asked.slice(3)).toEqual([['Tea']]);
    expect(await data.translations.translated(data.owner, 'de')).toEqual(
      new Set([contentHash('Tea')]),
    );
  });
});

describe('a string an answer dropped is not paid for on every run (5.8, second confirming review F2)', () => {
  it('a single string whose answer left it out, left it empty or made it implausibly long, with a working model, is struck on evidence, kept by a run 20 hours on, and spend stops growing', async () => {
    const answers: { name: string; translation: (id: string) => Record<string, string> }[] = [
      { name: 'id missing', translation: () => ({ other: 'Suppe' }) },
      { name: 'empty', translation: (id) => ({ [id]: '   ' }) },
      { name: 'too long', translation: (id) => ({ [id]: 'x'.repeat(4 * 4 + 41) }) },
    ];
    for (const entry of answers) {
      // Tea is answered; Soup is dropped as `entry` says.
      const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
      const provider = translator((asked) => ({
        text: JSON.stringify({
          translations: Object.assign(
            {},
            ...Object.entries(asked).map(([id, value]) =>
              value === 'Soup' ? entry.translation(id) : { [id]: `DE ${value}` },
            ),
          ),
        }),
      }));
      const logs: string[] = [];
      const log = (line: string) => logs.push(line);
      const spentAfter: string[] = [];
      const statuses: (string | undefined)[] = [];
      for (const day of [0, 1, 2]) {
        statuses.push(await runOn(data, provider, day, { log }));
        spentAfter.push(await spentTotal(data));
      }
      expect(statuses, entry.name).toEqual(['done', 'done', undefined]);
      // Day 0: the pair answers Tea only; Soup alone is dropped and Tea, a probe, answers after
      // it: struck. Day 1: Soup alone is dropped again, Tea answers after it: kept. Day 2: nothing
      // is missing, so no job is queued.
      expect(provider.asked, entry.name).toEqual([
        ['Soup', 'Tea'],
        ['Soup'],
        ['Tea'],
        ['Soup'],
        ['Tea'],
      ]);
      expect(spentAfter[2], entry.name).toBe(spentAfter[1]);
      expect(
        await data.translations.lookup(data.owner, 'de', [contentHash('Soup')]),
        entry.name,
      ).toEqual(new Map([[contentHash('Soup'), 'Soup']]));
      expect(logs, entry.name).toEqual([
        expect.stringContaining(DROP_STRUCK_LOG),
        expect.stringContaining(DROP_KEPT_LOG),
      ]);
      expect(await strikeRows(data), entry.name).toEqual([]);
    }
  });

  it('a lone string an answer drops, with nothing to check the model against, is never kept: each daily run fails, its strike renewed and never failed alone (F3)', async () => {
    const data = await setup([itemFor('a', 'Soup', '')]);
    const provider = translator(() => ({ text: JSON.stringify({ translations: {} }) }));
    for (const day of [0, 1, 2]) {
      expect(await runOn(data, provider, day)).toBe('failed');
    }
    expect(provider.asked).toEqual([['Soup'], ['Soup'], ['Soup']]);
    expect(await data.translations.listing(data.owner, 'de')).toEqual([]);
    expect(await strikeRows(data)).toEqual([[contentHash('Soup'), 2 * DAY_SECS]]);
    expect(await strikeFlags(data)).toEqual([[contentHash('Soup'), false]]);
  });

  it('a string that answers within MAX_GROWTH is translated, not kept', async () => {
    const data = await setup([itemFor('a', 'Soup', '')]);
    const provider = translator((asked) => ({
      text: JSON.stringify({
        translations: { [Object.keys(asked)[0] ?? '']: 'x'.repeat(4 * 4 + 40) },
      }),
    }));
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider).tick();
    expect(await data.translations.lookup(data.owner, 'de', [contentHash('Soup')])).toEqual(
      new Map([[contentHash('Soup'), 'x'.repeat(4 * 4 + 40)]]),
    );
    expect((await data.translations.listing(data.owner, 'de'))[0]?.keptSource).not.toBe(true);
  });

  it('an outage answering {"translations":{}} keeps nothing over several runs: each is halved down to a single string, its two canaries dropped too, and the run fails, holding one string back (no probe, F2); once the provider is back, everything is translated', async () => {
    const data = await setup(titles(4));
    let down = true;
    const provider = translator(() => (down ? { text: JSON.stringify({ translations: {} }) } : {}));
    for (const day of [0, 1, 2]) {
      expect(await runOn(data, provider, day)).toBe('failed');
    }
    // Each run: the fresh ones, halved down to one, then two canaries; nothing kept. With no probe,
    // the single string asked is held back (not as its own failure), so the next run asks the rest.
    expect(provider.asked.map((batch) => batch.length)).toEqual([
      4, 2, 1, 1, 1, 3, 2, 1, 1, 1, 2, 1, 1, 1,
    ]);
    expect(await data.translations.listing(data.owner, 'de')).toEqual([]);
    expect(await strikeRows(data)).toEqual(
      [0, 1, 2].map((day): [string, number] => [contentHash(`Dish ${day}`), day * DAY_SECS]).sort(),
    );
    expect((await strikeFlags(data)).every(([, failedAlone]) => !failedAlone)).toBe(true);
    down = false;
    expect(await runOn(data, provider, 3)).toBe('done');
    const listing = await data.translations.listing(data.owner, 'de');
    expect(listing).toHaveLength(4);
    expect(listing.every((entry) => entry.keptSource === undefined)).toBe(true);
  });

  it('a string dropped beside answered ones is asked again in a later batch, not in halves, and struck alone on the evidence of a probe after it', async () => {
    const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
    // The answer always leaves Tea out.
    const provider = translator((asked) => ({
      text: JSON.stringify({
        translations: Object.fromEntries(
          Object.entries(asked)
            .filter(([, value]) => value !== 'Tea')
            .map(([id, value]) => [id, `DE ${value}`]),
        ),
      }),
    }));
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider).tick();
    expect(provider.asked).toEqual([['Soup', 'Tea'], ['Tea'], ['Soup']]);
    expect(
      await data.translations.lookup(data.owner, 'de', [contentHash('Soup'), contentHash('Tea')]),
    ).toEqual(new Map([[contentHash('Soup'), 'DE Soup']]));
    expect(await strikeRows(data)).toEqual([[contentHash('Tea'), 0]]);
  });
});

describe('unusable answers: the canary and strikes across days (5.8)', () => {
  const NO_USABLE = 'no usable answer this run: the provider or model looks unavailable';
  const DISHES = ['Soup', 'Tea', 'Cake', 'Bread'];
  /** What a run logs for a string held back with nothing to check its answer (5.8, F2, F3). */
  const UNCHECKED = 'nothing could check its answer, asked again in 20 hours';
  const dishes = () => DISHES.map((dish, index) => itemFor(`w${index}`, dish, ''));
  const zero = { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
  /** Titles with no digit, so the strings asked are the titles themselves. */
  const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const names = (count: number) =>
    Array.from({ length: count }, (_unused, index) =>
      index < LETTERS.length
        ? `Item ${LETTERS[index]}`
        : `Item ${LETTERS[Math.floor(index / LETTERS.length) - 1]}${LETTERS[index % LETTERS.length]}`,
    );
  const named = (texts: readonly string[]) =>
    texts.map((text, index) => itemFor(`n${index}`, text, ''));
  /** The model answers `answer` to every call that holds one of `bad`. */
  const failing = (
    bad: readonly string[],
    answer: Partial<TurnResponse> = { stopReason: 'refusal' },
  ) =>
    translator((asked) =>
      Object.values(asked).some((value) => bad.includes(value)) ? answer : {},
    );
  /** An answer translating only `text` of what was asked (the rest dropped). */
  const only = (asked: Record<string, string>, text: string): Partial<TurnResponse> => {
    const id = Object.keys(asked).find((key) => asked[key] === text) ?? '';
    return { text: JSON.stringify({ translations: { [id]: `DE ${text}` } }) };
  };

  const expected = (texts: readonly string[], bad: readonly string[]) =>
    texts
      .map((text): [string, boolean] => (bad.includes(text) ? [text, true] : [`DE ${text}`, false]))
      .sort();
  /** Strike rows of `texts` struck `day` days after NOW. */
  const struck = (texts: readonly string[], day: number) =>
    texts.map((text): [string, number] => [contentHash(text), day * DAY_SECS]).sort();
  /** Strike rows of each text struck the seconds after NOW given beside it. */
  const struckAt = (rows: readonly (readonly [string, number])[]) =>
    rows.map(([text, at]): [string, number] => [contentHash(text), at]).sort();
  const singles = (provider: { asked: string[][] }, text: string) =>
    provider.asked.filter((batch) => batch.length === 1 && batch[0] === text).length;

  it('the first 40 strings refused, 5 good after them: the good ones translated on day 1, the bad ones struck and skipped for 20 hours, each asked alone and kept on day 2, then spend stays flat (F2)', async () => {
    const texts = names(45);
    const bad = texts.slice(0, 40);
    const good = texts.slice(40);
    const data = await setup(named(texts));
    const provider = failing(bad);
    const logs: string[] = [];
    // The canary index wraps past the pool's size: the runner takes it modulo the size.
    const options = { pickCanary: pickFirst(good, 1), log: (line: string) => logs.push(line) };

    expect(await runOn(data, provider, 0, options)).toBe('done');
    expect(provider.asked[0]).toEqual(bad);
    expect(provider.asked[1]).toEqual([good[0]]);
    expect(provider.asked.at(-1)).toEqual(good.slice(1));
    expect(await listedPairs(data)).toEqual(expected(good, []));
    expect(await strikeRows(data)).toEqual(struck(bad, 0));
    expect(logs.filter((line) => line.includes(STRUCK_LOG))).toHaveLength(40);
    const dayOneCalls = provider.asked.length;
    // The batch, its canary, the 78 calls halving down to the 40 bad strings, a probe (good[0]
    // again) after each of them, and the 4 good strings left.
    expect(dayOneCalls).toBe(1 + 1 + 78 * 2 + 1);
    const dayOneSpent = await spentTotal(data);

    // Struck less than 20 hours ago: the rest of day 1 asks nothing.
    expect(await runOn(data, provider, 0, options)).toBe('done');
    expect(provider.asked).toHaveLength(dayOneCalls);
    expect(await spentTotal(data)).toBe(dayOneSpent);

    // Day 2: nothing fresh is missing, so each struck string is asked alone, a translated string
    // the probe after it.
    expect(await runOn(data, provider, 1, options)).toBe('done');
    expect(provider.asked[dayOneCalls]).toEqual([bad[0]]);
    expect(provider.asked[dayOneCalls + 1]).toEqual([good[0]]);
    expect(provider.asked[dayOneCalls + 2]).toEqual([bad[1]]);
    expect(await listedPairs(data)).toEqual(expected(texts, bad));
    expect(await strikeRows(data)).toEqual([]);
    expect(provider.asked.length - dayOneCalls).toBe(40 * 2);
    expect(logs.filter((line) => line.includes(UNUSABLE_KEPT_LOG))).toHaveLength(40);
    for (const text of bad) {
      expect(singles(provider, text), text).toBe(2);
    }
    // The probe's answer is evidence only: its translation is unchanged and not written again.
    expect(logs.filter((line) => line.includes(NO_USABLE))).toEqual([]);

    const callsAfter = provider.asked.length;
    const spentAfter = await spentTotal(data);
    for (const day of [1, 2, 3]) {
      await runOn(data, provider, day, options);
    }
    expect(provider.asked).toHaveLength(callsAfter);
    expect(await spentTotal(data)).toBe(spentAfter);
  });

  it('one bad string among 40 costs its halving cascade and a canary after each unusable answer on day 1, 2 calls on day 2, then nothing', async () => {
    const texts = names(40);
    const bad = texts[10] ?? '';
    const data = await setup(named(texts));
    const provider = failing([bad]);
    const options = { pickCanary: pickFirst([texts[0] ?? '']) };
    const callsAfter: number[] = [];
    for (const day of [0, 1, 2]) {
      await runOn(data, provider, day, options);
      callsAfter.push(provider.asked.length);
    }
    expect(await listedPairs(data)).toEqual(expected(texts, [bad]));
    const unusable = provider.asked.filter((batch) => batch.includes(bad)).length;
    // Day 1: 6 unusable answers holding it (the batch down to it alone), a canary after each and
    // 5 other halves; day 2: it alone (the seventh) and a probe.
    expect(unusable).toBe(7);
    expect(callsAfter).toEqual([17, 19, 19]);
  });

  it('a second strike never moves the first: the row is the strike, at its first time', async () => {
    const { translations, seeded, owner } = await setup([itemFor('a', 'Soup', '')]);
    await translations.enqueue(owner, 'de', NOW);
    const job = await translations.claim(HOLDER, NOW);
    if (job === undefined) {
      throw new Error('no job');
    }
    const rows = async () =>
      [...(await translations.strikes(owner, 'de'))].sort(([left], [right]) =>
        left.localeCompare(right),
      );
    const at = (time: number, failedAlone = false) => ({ at: time, failedAlone });
    expect(await translations.strike(job, HOLDER, ['h'], NOW)).toBe(true);
    expect(await rows()).toEqual([['h', at(NOW)]]);
    // Within 20 hours, and after them: the first strike stays as it was.
    expect(await translations.strike(job, HOLDER, ['h'], NOW + 3_600)).toBe(true);
    expect(await translations.strike(job, HOLDER, ['h'], NOW + DAY_SECS)).toBe(true);
    expect(await rows()).toEqual([['h', at(NOW)]]);
    // A failed-alone strike on a progress-rule one makes it failed alone, moved to its time (F2).
    expect(await translations.strike(job, HOLDER, ['h'], NOW + DAY_SECS, true)).toBe(true);
    expect(await rows()).toEqual([['h', at(NOW + DAY_SECS, true)]]);
    // Once failed alone, no strike moves it or clears the flag, and a renewal keeps the flag.
    expect(await translations.strike(job, HOLDER, ['h'], NOW + 2 * DAY_SECS, true)).toBe(true);
    expect(await translations.strike(job, HOLDER, ['h'], NOW + 2 * DAY_SECS)).toBe(true);
    expect(await rows()).toEqual([['h', at(NOW + DAY_SECS, true)]]);
    expect(await translations.refreshStrike(job, HOLDER, 'h', NOW + 3 * DAY_SECS)).toBe(true);
    expect(await rows()).toEqual([['h', at(NOW + 3 * DAY_SECS, true)]]);
    // A new failed-alone strike.
    expect(await translations.strike(job, HOLDER, ['f'], NOW, true)).toBe(true);
    expect(await rows()).toEqual([
      ['f', at(NOW, true)],
      ['h', at(NOW + 3 * DAY_SECS, true)],
    ]);
    // Fenced by the job's lease.
    expect(await translations.strike(job, 'someone-else', ['g'], NOW)).toBe(false);
    await seeded.db.query("update translation_jobs set lease_holder = 'thief'");
    expect(await translations.strike(job, HOLDER, ['g'], NOW)).toBe(false);
    expect(await translations.strike(job, HOLDER, ['h'], NOW + 4 * DAY_SECS, true)).toBe(false);
    expect(await rows()).toEqual([
      ['f', at(NOW, true)],
      ['h', at(NOW + 3 * DAY_SECS, true)],
    ]);
  });

  it('a strike renewed moves only that string of that language to now, never brings a strike back, and is fenced by the lease', async () => {
    const store = syntheticStore();
    const other = syntheticStore();
    const seeded = await stateWith([storeRecord(store), storeRecord(other)]);
    await seeded.state.acquireLeases(HOLDER, NOW, 3_600);
    const translations = new TranslationDirectory(seeded.db);
    await translations.enqueue(store.owner, 'de', NOW);
    const job = await translations.claim(HOLDER, NOW);
    if (job === undefined) {
      throw new Error('no job');
    }
    const insert = (owner: string, lang: string, hash: string) =>
      seeded.db.query(
        `insert into translation_strikes (owner, lang, content_hash, last_strike_at)
         values ($1, $2, $3, $4)`,
        [owner, lang, hash, NOW],
      );
    await insert(store.owner, 'de', 'h');
    await insert(store.owner, 'de', 'g');
    await insert(store.owner, 'fr', 'h');
    await insert(other.owner, 'de', 'h');
    const rows = async () =>
      (
        await seeded.db.query<{
          owner: string;
          lang: string;
          content_hash: string;
          last_strike_at: number;
        }>('select owner, lang, content_hash, last_strike_at from translation_strikes')
      )
        .map(
          (row) =>
            `${row.owner === store.owner ? 'own' : 'other'}:${row.lang}:${row.content_hash}:${row.last_strike_at - NOW}`,
        )
        .sort();
    const after = ['other:de:h:0', 'own:de:g:0', `own:de:h:${DAY_SECS}`, 'own:fr:h:0'];
    expect(await translations.refreshStrike(job, HOLDER, 'h', NOW + DAY_SECS)).toBe(true);
    expect(await rows()).toEqual(after);
    // A strike gone meanwhile stays gone, and no row moved (F6).
    expect(await translations.refreshStrike(job, HOLDER, 'x', NOW + DAY_SECS)).toBe(false);
    expect(await rows()).toEqual(after);
    // Fenced by the job's lease.
    expect(await translations.refreshStrike(job, 'someone-else', 'g', NOW + DAY_SECS)).toBe(false);
    const later = { ...job, attempt: job.attempt + 1 };
    expect(await translations.refreshStrike(later, HOLDER, 'g', NOW + DAY_SECS)).toBe(false);
    await seeded.db.query("update translation_jobs set status = 'done'");
    expect(await translations.refreshStrike(job, HOLDER, 'g', NOW + DAY_SECS)).toBe(false);
    await seeded.db.query("update translation_jobs set status = 'running'");
    expect(await rows()).toEqual(after);
    await seeded.db.query("update translation_jobs set lease_holder = 'thief'");
    expect(await translations.refreshStrike(job, HOLDER, 'g', NOW + DAY_SECS)).toBe(false);
    expect(await rows()).toEqual(after);
  });

  it('a transient blip on a single string on day 1, translated on day 2: never kept, and its strike row goes', async () => {
    for (const answer of [{ text: 'Sorry, no JSON' }, { stopReason: 'refusal' }] as const) {
      const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
      let soupAlone = 0;
      const provider = translator((asked) => {
        const values = Object.values(asked);
        if (values.length > 1) {
          // Soup left out: asked again alone, in a batch of its own.
          return only(asked, 'Tea');
        }
        if (values[0] === 'Soup') {
          soupAlone += 1;
          return soupAlone === 1 ? answer : {};
        }
        return {};
      });
      expect(await runOn(data, provider, 0)).toBe('done');
      // Tea, translated in the first batch, is the probe.
      expect(provider.asked).toEqual([SOUP_TEA, ['Soup'], ['Tea']]);
      expect(await strikeRows(data)).toEqual(struck(['Soup'], 0));
      expect(await runOn(data, provider, 1)).toBe('done');
      expect(provider.asked).toEqual([SOUP_TEA, ['Soup'], ['Tea'], ['Soup']]);
      expect(await listedPairs(data)).toEqual(expected(SOUP_TEA, []));
      expect(await strikeRows(data)).toEqual([]);
    }
  });

  it('a mid-run failure after a usable batch keeps nothing and holds back one string a run, not as its failure: 3 calls once it shows (F1, F2)', async () => {
    const texts = names(45);
    const data = await setup(named(texts));
    let calls = 0;
    const provider = translator(() => {
      calls += 1;
      return calls > 1 ? { stopReason: 'refusal' } : {};
    });
    const logs: string[] = [];
    expect(await runOn(data, provider, 0, { log: (line) => logs.push(line) })).toBe('failed');
    // The 5, the longest probe (of the 40 just written), then the next longest: 3 calls.
    expect(provider.asked.slice(1)).toEqual([texts.slice(40), ['Item AA'], ['Item AB']]);
    expect(await listedPairs(data)).toEqual(expected(texts.slice(0, 40), []));
    // No canary answered: the first string of the failing call is held back, never kept.
    expect(await strikeRows(data)).toEqual(struckAt([[texts[40] ?? '', 0]]));
    expect(await strikeFlags(data)).toEqual([[contentHash(texts[40] ?? ''), false]]);
    expect(logs.filter((line) => line.includes(NO_USABLE))).toHaveLength(1);
    // The next day, still failing: 3 calls on the fresh strings first, the next one held back,
    // and still nothing kept.
    expect(await runOn(data, provider, 1)).toBe('failed');
    expect(provider.asked.slice(4)).toEqual([texts.slice(41), ['Item AA'], ['Item AB']]);
    expect(await listedPairs(data)).toEqual(expected(texts.slice(0, 40), []));
    expect(await strikeRows(data)).toEqual(
      struckAt([
        [texts[40] ?? '', 0],
        [texts[41] ?? '', DAY_SECS],
      ]),
    );
    expect((await strikeFlags(data)).every(([, failedAlone]) => !failedAlone)).toBe(true);
  });

  it('a systemic refusal or bad JSON on 40 strings: 3 calls a run at most, nothing kept, over 3 days; with no probe one string a run is held back (F2)', async () => {
    for (const [name, answer] of [
      ['refusal', { stopReason: 'refusal' }],
      ['refusal with no output tokens', { stopReason: 'refusal', usage: zero }],
      ['content filter', { stopReason: 'content_filter' }],
      ['bad JSON', { text: 'Sorry, no JSON' }],
      ['empty with no usage', { text: '', usage: zero }],
    ] as const) {
      const data = await setup(named(names(40)));
      const provider = translator(() => answer);
      const logs: string[] = [];
      const statuses: (string | undefined)[] = [];
      for (const day of [0, 1, 2]) {
        // The production canary picker, seeded from the job id and the run's start time.
        statuses.push(await runOn(data, provider, day, { log: (line) => logs.push(line) }));
      }
      expect(
        provider.asked.map((batch) => batch.length),
        name,
      ).toEqual([40, 1, 1, 39, 1, 1, 38, 1, 1]);
      expect(statuses, name).toEqual(['failed', 'failed', 'failed']);
      expect(await data.translations.listing(data.owner, 'de'), name).toEqual([]);
      // No probe: each run holds back the first string of its batch, not as its own failure.
      expect(await strikeRows(data), name).toEqual(
        struckAt(names(3).map((text, day): [string, number] => [text, day * DAY_SECS])),
      );
      expect(
        (await strikeFlags(data)).every(([, failedAlone]) => !failedAlone),
        name,
      ).toBe(true);
      expect(
        logs.filter((line) => line.includes(NO_USABLE)),
        name,
      ).toHaveLength(3);
      expect(
        logs.filter((line) => line.includes('kept in its source language')),
        name,
      ).toEqual([]);
    }
  });

  it('a lone missing string under a failure is never kept: one call a run with nothing translated, two with a probe', async () => {
    for (const answer of [{ stopReason: 'refusal' }, { text: 'Sorry' }] as const) {
      const data = await setup([itemFor('a', 'Soup', '')]);
      const provider = translator(() => answer);
      const logs: string[] = [];
      for (const day of [0, 1, 2]) {
        expect(await runOn(data, provider, day, { log: (line) => logs.push(line) })).toBe('failed');
      }
      expect(provider.asked).toEqual([['Soup'], ['Soup'], ['Soup']]);
      expect(await data.translations.listing(data.owner, 'de')).toEqual([]);
      // No canary: held back 20 hours a run (F3), a strike that shows no failure of it.
      expect(await strikeRows(data)).toEqual(struck(['Soup'], 2));
      expect(await strikeFlags(data)).toEqual([[contentHash('Soup'), false]]);
      expect(logs.filter((line) => line.includes(NO_USABLE))).toHaveLength(3);
    }
    // Beside a translated string, the probe fails too: nothing kept, the probe's text unchanged,
    // and Soup held back 20 hours a run, not as its own failure.
    const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
    await data.seeded.db.query(
      `insert into translations (owner, lang, content_hash, text, created_at)
       values ($1, 'de', $2, 'Tee', $3)`,
      [data.owner, contentHash('Tea'), NOW],
    );
    const provider = translator(() => ({ stopReason: 'refusal' }));
    for (const day of [0, 1, 2]) {
      expect(await runOn(data, provider, day)).toBe('failed');
    }
    expect(provider.asked).toEqual([['Soup'], ['Tea'], ['Soup'], ['Tea'], ['Soup'], ['Tea']]);
    expect(await listedPairs(data)).toEqual([['Tee', false]]);
    expect(await strikeRows(data)).toEqual(struck(['Soup'], 2));
    expect(await strikeFlags(data)).toEqual([[contentHash('Soup'), false]]);
  });

  it('a lone bad string beside a translated one is struck on day 1 and kept on day 2; the probe answer is never stored', async () => {
    const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
    await data.seeded.db.query(
      `insert into translations (owner, lang, content_hash, text, created_at)
       values ($1, 'de', $2, 'Tee', $3)`,
      [data.owner, contentHash('Tea'), NOW],
    );
    const provider = failing(['Soup']);
    expect(await runOn(data, provider, 0)).toBe('done');
    expect(await strikeRows(data)).toEqual(struck(['Soup'], 0));
    expect(await runOn(data, provider, 0)).toBe('done');
    expect(await runOn(data, provider, 1)).toBe('done');
    expect(provider.asked).toEqual([['Soup'], ['Tea'], ['Soup'], ['Tea']]);
    expect(await listedPairs(data)).toEqual([
      ['Soup', true],
      ['Tee', false],
    ]);
    expect(await strikeRows(data)).toEqual([]);
  });

  it('a lone bad string a kept one does not probe: the strings kept in their source language are no evidence', async () => {
    const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
    await data.seeded.db.query(
      `insert into translations (owner, lang, content_hash, text, created_at, kept_source)
       values ($1, 'de', $2, 'Tea', $3, true)`,
      [data.owner, contentHash('Tea'), NOW],
    );
    const provider = failing(['Soup']);
    expect(await runOn(data, provider, 0)).toBe('failed');
    expect(provider.asked).toEqual([['Soup']]);
  });

  it('a lone bad string beside others that answer is struck on day 1 and kept on day 2, wherever it sits', async () => {
    for (const bad of DISHES) {
      const data = await setup(dishes());
      const provider = failing([bad]);
      const good = DISHES.find((dish) => dish !== bad) ?? '';
      const logs: string[] = [];
      const options = { log: (line: string) => logs.push(line), pickCanary: pickFirst([good]) };
      expect(await runOn(data, provider, 0, options), bad).toBe('done');
      expect(provider.asked[1], bad).toEqual([good]);
      expect(await strikeRows(data), bad).toEqual(struck([bad], 0));
      expect(await runOn(data, provider, 1, options), bad).toBe('done');
      expect(await listedPairs(data), bad).toEqual(expected(DISHES, [bad]));
      expect(singles(provider, bad), bad).toBe(2);
      expect(
        logs.filter((line) => line.includes(UNUSABLE_KEPT_LOG)),
        bad,
      ).toHaveLength(1);
      expect(
        logs.filter((line) => line.includes(NO_USABLE)),
        bad,
      ).toEqual([]);
    }
  });

  it('a string struck long ago, unusable again: kept, as 20 hours or more apart', async () => {
    const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
    const provider = failing(['Soup']);
    const options = { pickCanary: pickFirst(['Tea']) };
    expect(await runOn(data, provider, 0, options)).toBe('done');
    expect(await strikeRows(data)).toEqual(struck(['Soup'], 0));
    expect(await runOn(data, provider, 30, options)).toBe('done');
    expect(await listedPairs(data)).toEqual(expected(SOUP_TEA, ['Soup']));
  });

  it('a bad fresh canary is followed by a second one: when it answers, the run goes on and the bad canary is struck (F2)', async () => {
    const data = await setup(dishes());
    const provider = failing(['Cake']);
    const seeds: string[] = [];
    const ids: string[] = [];
    const pickCanary = (seed: string, pool: readonly string[]) => {
      seeds.push(seed);
      return pickFirst(['Cake'])(seed, pool);
    };
    const logs: string[] = [];
    for (const day of [0, 1]) {
      const now = () => NOW + day * DAY_SECS;
      await data.seeded.state.acquireLeases(HOLDER, now(), 3_600);
      await data.runner(provider, { now }).enqueueFor(data.owner);
      const [row] = await data.seeded.db.query<{ id: string }>('select id from translation_jobs');
      ids.push(row?.id ?? '');
      await data.runner(provider, { now, pickCanary, log: (line) => logs.push(line) }).tick();
      expect((await data.job())?.status).toBe('done');
      await data.seeded.db.query('delete from translation_jobs');
      if (day === 0) {
        // Cake, the fresh canary, refused; Soup, the second canary, answers: Cake is struck and
        // the rest asked in halves, the two canaries left out.
        expect(provider.asked).toEqual([DISHES, ['Cake'], ['Soup'], ['Tea'], ['Bread']]);
        expect(await listedPairs(data)).toEqual(expected(['Soup', 'Tea', 'Bread'], []));
        expect(await strikeRows(data)).toEqual(struck(['Cake'], 0));
        expect(logs.filter((line) => line.includes(NO_USABLE))).toEqual([]);
        expect(logs.filter((line) => line.includes(STRUCK_LOG))).toHaveLength(1);
      }
    }
    // A day later Cake alone, then the longest probe (Bread, translated): kept.
    expect(provider.asked.slice(5)).toEqual([['Cake'], ['Bread']]);
    expect(await listedPairs(data)).toEqual(expected(DISHES, ['Cake']));
    expect(await strikeRows(data)).toEqual([]);
    // The seed is the job id and the run's start time; a probe is not picked from it.
    expect(seeds).toEqual([`${ids[0]}:${NOW}`, `${ids[0]}:${NOW}`]);
  });

  it('a bad fresh canary followed by a second bad one fails the run, nothing kept: 3 calls, and with no probe the first string is held back (F2)', async () => {
    const data = await setup(dishes());
    const provider = failing(['Cake', 'Soup']);
    const logs: string[] = [];
    expect(
      await runOn(data, provider, 0, {
        pickCanary: pickFirst(['Cake', 'Soup']),
        log: (line) => logs.push(line),
      }),
    ).toBe('failed');
    expect(provider.asked).toEqual([DISHES, ['Cake'], ['Soup']]);
    expect(await data.translations.listing(data.owner, 'de')).toEqual([]);
    expect(await strikeFlags(data)).toEqual([[contentHash('Soup'), false]]);
    expect(logs.filter((line) => line.includes(NO_USABLE))).toHaveLength(1);
    expect(logs.filter((line) => line.includes(`struck: ${UNCHECKED}`))).toEqual([
      expect.stringContaining(contentHash('Soup')),
    ]);
  });

  it('the canary is picked from every missing string of the run, not only the failing batch (F2)', async () => {
    const texts = names(45);
    const data = await setup(named(texts));
    const provider = failing(texts.slice(0, 40));
    const pools: string[][] = [];
    const pickCanary = (seed: string, pool: readonly string[]) => {
      pools.push([...pool]);
      return pickFirst([texts[42] ?? ''])(seed, pool);
    };
    expect(await runOn(data, provider, 0, { pickCanary })).toBe('done');
    expect(pools[0]).toEqual(texts);
    expect(provider.asked[1]).toEqual([texts[42]]);
  });

  it('the production canary picker stays within the pool and moves with the seed', () => {
    const picks = new Set<number>();
    for (let seed = 0; seed < 50; seed += 1) {
      const index = canaryIndex(`job:${seed}`, 40);
      expect(index).toBeGreaterThanOrEqual(0);
      expect(index).toBeLessThan(40);
      expect(Number.isInteger(index)).toBe(true);
      expect(canaryIndex(`job:${seed}`, 40)).toBe(index);
      picks.add(index);
    }
    expect(picks.size).toBeGreaterThan(10);
    expect(canaryIndex('job:1', 1)).toBe(0);
  });

  it('a dropped-everything answer is no evidence: a single refused after it fails the run, nothing kept, and with no probe it is held back (F4, F2)', async () => {
    const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
    const provider = translator((asked) =>
      Object.values(asked).length > 1
        ? { text: JSON.stringify({ translations: {} }) }
        : { stopReason: 'refusal' },
    );
    expect(await runOn(data, provider, 0)).toBe('failed');
    // Soup, the first half, refused with no evidence: Tea is its canary, refused too.
    expect(provider.asked).toEqual([SOUP_TEA, ['Soup'], ['Tea']]);
    expect(await data.translations.listing(data.owner, 'de')).toEqual([]);
    expect(await strikeFlags(data)).toEqual([[contentHash('Soup'), false]]);
  });

  it('a canary the answer drops is never kept and is no evidence: one more canary is asked; the run fails when it drops too, else the dropped fresh canary is struck (F4)', async () => {
    for (const [dropped, status] of [
      [['Tea', 'Soup'], 'failed'],
      [['Tea'], 'done'],
    ] as const) {
      const data = await setup(dishes());
      const provider = translator((asked) => {
        const values = Object.values(asked);
        if (values.length > 1) {
          return { stopReason: 'refusal' };
        }
        return values.some((value) => dropped.includes(value))
          ? { text: JSON.stringify({ translations: {} }) }
          : {};
      });
      const logs: string[] = [];
      const name = dropped.join(',');
      expect(
        await runOn(data, provider, 0, {
          pickCanary: pickFirst(['Tea', 'Soup']),
          log: (line) => logs.push(line),
        }),
        name,
      ).toBe(status);
      expect(provider.asked.slice(0, 3), name).toEqual([DISHES, ['Tea'], ['Soup']]);
      if (status === 'failed') {
        expect(provider.asked, name).toHaveLength(3);
        expect(await listedPairs(data), name).toEqual([]);
        // No probe: the batch's first string is held back, not as its own failure (F2).
        expect(await strikeFlags(data), name).toEqual([[contentHash('Soup'), false]]);
        expect(
          logs.filter((line) => line.includes(NO_USABLE)),
          name,
        ).toHaveLength(1);
      } else {
        // Soup answered: the evidence, after which Tea, the dropped fresh canary, is struck; Cake
        // and Bread are asked in halves, the canaries left out.
        expect(await listedPairs(data), name).toEqual([
          ['DE Bread', false],
          ['DE Cake', false],
          ['DE Soup', false],
        ]);
        expect(await strikeRows(data), name).toEqual([[contentHash('Tea'), 0]]);
        expect(logs.filter((line) => line.includes(DROP_STRUCK_LOG))).toHaveLength(1);
        expect(
          logs.filter((line) => line.includes(NO_USABLE)),
          name,
        ).toEqual([]);
      }
    }
  });

  it('a refusal with no output tokens on one string among good ones is kept on day 2: no livelock', async () => {
    const data = await setup(dishes());
    const provider = failing(['Tea'], { stopReason: 'refusal', usage: zero });
    const spentAfter: string[] = [];
    for (const day of [0, 1, 2, 3]) {
      await runOn(data, provider, day, { pickCanary: pickFirst(['Soup']) });
      spentAfter.push(await spentTotal(data));
    }
    expect(await listedPairs(data)).toEqual(expected(DISHES, ['Tea']));
    expect(new Set(spentAfter.slice(1)).size).toBe(1);
  });

  it('a cut single whose retry at 8 000 is unusable counts as asked alone: struck with evidence, kept on day 2, failing the run with none (M15)', async () => {
    const answers = (
      asked: Record<string, string>,
      request: TurnRequest,
    ): Partial<TurnResponse> => {
      const values = Object.values(asked);
      if (values.length > 1) {
        return only(asked, 'Tea');
      }
      if (values[0] === 'Tea') {
        return {};
      }
      return request.maxTokens < 8_000 ? { stopReason: 'max_tokens' } : { stopReason: 'refusal' };
    };
    const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
    const caps: number[] = [];
    const provider = translator((asked, request) => {
      caps.push(request.maxTokens);
      return answers(asked, request);
    });
    const logs: string[] = [];
    expect(await runOn(data, provider, 0, { log: (line) => logs.push(line) })).toBe('done');
    // Soup cut, its retry at 8 000 refused; Tea, translated, is the probe at its own cap.
    expect(provider.asked).toEqual([SOUP_TEA, ['Soup'], ['Soup'], ['Tea']]);
    expect(caps[2]).toBe(8_000);
    expect(caps[3]).toBeLessThan(8_000);
    expect(await strikeRows(data)).toEqual(struck(['Soup'], 0));
    expect(await runOn(data, provider, 1, { log: (line) => logs.push(line) })).toBe('done');
    expect(await listedPairs(data)).toEqual(expected(SOUP_TEA, ['Soup']));
    expect(logs.filter((line) => line.includes(UNUSABLE_KEPT_LOG))).toHaveLength(1);

    // Alone in its run, with nothing to give evidence: the run fails, nothing kept.
    const lone = await setup([itemFor('a', 'Soup', '')]);
    const loneProvider = translator(answers);
    expect(await runOn(lone, loneProvider, 0)).toBe('failed');
    expect(loneProvider.asked).toEqual([['Soup'], ['Soup']]);
    expect(await lone.translations.listing(lone.owner, 'de')).toEqual([]);
  });

  // Was "keeps and strikes nothing" (F1, 2026-11-26): a canary the budget refuses after the paid
  // refused call now holds the first string of that call back, so the next runs do not pay for it.
  it('a budget refusal during the canary or the probe keeps nothing and holds the first string of the refused call back', async () => {
    for (const probe of [false, true]) {
      const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
      if (probe) {
        await data.seeded.db.query(
          `insert into translations (owner, lang, content_hash, text, created_at)
           values ($1, 'de', $2, 'Tee', $3)`,
          [data.owner, contentHash('Tea'), NOW],
        );
      }
      const provider = translator(() => ({ stopReason: 'refusal' }));
      const reserve = data.jobs.reserve.bind(data.jobs);
      let reservations = 0;
      data.jobs.reserve = async (...args) => {
        reservations += 1;
        return reservations === 2 ? false : reserve(...args);
      };
      const logs: string[] = [];
      expect(
        await runOn(data, provider, 0, {
          log: (line) => logs.push(line),
          pickCanary: pickFirst(['Soup']),
        }),
        `${probe}`,
      ).toBe('done');
      expect(provider.asked, `${probe}`).toEqual(probe ? [['Soup']] : [SOUP_TEA]);
      expect(await listedPairs(data), `${probe}`).toEqual(probe ? [['Tee', false]] : []);
      expect(await strikeRows(data), `${probe}`).toEqual(struck(['Soup'], 0));
      expect(await strikeFlags(data), `${probe}`).toEqual([[contentHash('Soup'), false]]);
      expect(
        logs.filter((line) => line.includes(`struck: ${UNCHECKED}`)),
        `${probe}`,
      ).toEqual([expect.stringContaining(contentHash('Soup'))]);
      expect(
        logs.filter((line) => line.includes('kept in its source language')),
        `${probe}`,
      ).toEqual([]);
    }
  });

  it('a lease lost during the canary or before a strike is written keeps and strikes nothing', async () => {
    for (const [name, lostAt] of [
      ['canary answered', 2],
      ['canary unusable', 2],
      ['strike', 3],
    ] as const) {
      const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
      let calls = 0;
      const provider = translator(async (asked) => {
        calls += 1;
        if (calls === lostAt) {
          await data.seeded.db.query("update translation_jobs set lease_holder = 'thief'");
          await new Promise((resolve) => setTimeout(resolve, 60));
        }
        const values = Object.values(asked);
        if (values.length > 1 || name === 'canary unusable' || values[0] === 'Soup') {
          return { stopReason: 'refusal' };
        }
        return {};
      });
      await data.runner(provider).enqueueFor(data.owner);
      await data.runner(provider, { renewMs: 10, pickCanary: pickFirst(['Tea']) }).tick();
      expect(calls, name).toBe(lostAt);
      expect(await data.translations.listing(data.owner, 'de'), name).toEqual([]);
      expect(await strikeRows(data), name).toEqual([]);
      expect(await data.job(), name).toMatchObject({ status: 'running', lease_holder: 'thief' });
    }
  });

  it('an odd batch: the canary, then the rest in halves of 3 and 2', async () => {
    const texts = names(6);
    const bad = texts[4] ?? '';
    const data = await setup(named(texts));
    const provider = failing([bad]);
    expect(await runOn(data, provider, 0, { pickCanary: pickFirst([texts[0] ?? '']) })).toBe(
      'done',
    );
    expect(provider.asked).toEqual([
      texts,
      [texts[0]],
      texts.slice(1, 4),
      texts.slice(4),
      // Each unusable answer asks the canary again (the batch's witness, as a probe).
      [texts[0]],
      [bad],
      [texts[0]],
      [texts[5]],
    ]);
    expect(await listedPairs(data)).toEqual(
      expected(
        texts.filter((text) => text !== bad),
        [],
      ),
    );
    expect(await strikeRows(data)).toEqual(struck([bad], 0));
  });

  /** Billed almost nothing, output written. */
  const tiny = { inputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1 };
  /** Billed about 0.0035, so a 0.005 cap has no room left for another call (about 0.002). */
  const drained = {
    inputTokens: 3_500,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 1,
  };

  it('a canary that does not fit what is left of the cap is not kept: the progress rule strikes the first string of the call that needed it (F3)', async () => {
    // A never-sent string is recorded for free beside them, so the run writes something either way.
    // The pair is billed above its estimate (about 0.0035 over 0.002058): its canary no longer fits.
    const heavy = `${'1 '.repeat(20)}9`;
    const data = await setup([
      itemFor('a', 'Soup', ''),
      itemFor('b', 'Tea', ''),
      itemFor('c', heavy, ''),
    ]);
    const provider = translator(() => ({ stopReason: 'refusal', usage: drained }));
    const logs: string[] = [];
    await data.runner(provider).enqueueFor(data.owner);
    await data
      .runner(provider, {
        maxUsd: '0.005',
        log: (line) => logs.push(line),
        pickCanary: pickFirst(['Tea']),
      })
      .tick();
    expect(provider.asked).toEqual([SOUP_TEA]);
    expect(
      await data.translations.lookup(data.owner, 'de', [
        contentHash('Soup'),
        contentHash('Tea'),
        contentHash(heavy),
      ]),
    ).toEqual(new Map([[contentHash(heavy), heavy]]));
    expect(logs.filter((line) => line.includes(PROGRESS_LOG))).toEqual([]);
    expect(logs.filter((line) => line.includes(STALL_STRUCK_LOG))).toEqual([
      expect.stringContaining(contentHash('Soup')),
    ]);
    expect(await strikeRows(data)).toEqual(struck(['Soup'], 0));
    expect((await data.job())?.status).toBe('done');
    await data.seeded.db.query("delete from translation_jobs where status in ('done', 'failed')");
    // The next days meet the same refusals: Tea, with no strike, is struck on day 2, and Soup,
    // asked alone on day 3, has its strike renewed. Neither is ever kept.
    const options = { maxUsd: '0.005', log: (line: string) => logs.push(line) };
    expect(await runOn(data, provider, 1, options)).toBe('done');
    expect(await runOn(data, provider, 2, options)).toBe('done');
    expect(provider.asked).toEqual([SOUP_TEA, ['Tea'], ['Soup']]);
    expect(await strikeRows(data)).toEqual(
      struckAt([
        ['Soup', 2 * DAY_SECS],
        ['Tea', DAY_SECS],
      ]),
    );
    expect(logs.filter((line) => line.includes(STALL_RENEWED_LOG))).toEqual([
      expect.stringContaining(contentHash('Soup')),
    ]);
    expect(logs.filter((line) => line.includes(PROGRESS_LOG))).toEqual([]);
    expect(logs.filter((line) => line.includes(UNUSABLE_KEPT_LOG))).toEqual([]);
  });

  it('before any evidence, a batch is sent only when its canary fits beside it: otherwise it is halved first (F3)', async () => {
    // Soup and Tea together cost about 0.002058 at most, each alone about 0.001985: 0.004 holds one
    // string and its canary (about 0.00397), not the pair and a canary (about 0.004043).
    const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
    const provider = translator();
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider, { maxUsd: '0.004' }).tick();
    expect(provider.asked).toEqual([['Soup'], ['Tea']]);
    expect(await listedPairs(data)).toEqual(expected(SOUP_TEA, []));
  });

  it('once a batch has evidence, its halves are sent with no room kept for a canary', async () => {
    // 0.0045 holds the 4 strings and a canary; after the canary (0.0011) the 3 left halve to a
    // pair (about 0.00203), which fits only without another canary beside it.
    const data = await setup(dishes());
    const provider = translator((asked) =>
      Object.values(asked).length === 4 ? { stopReason: 'refusal', usage: tiny } : {},
    );
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider, { maxUsd: '0.0045', pickCanary: pickFirst(['Soup']) }).tick();
    expect(provider.asked).toEqual([DISHES, ['Soup'], ['Tea', 'Cake'], ['Bread']]);
  });

  it('a string kept on its second day is paid progress: the string stalled at the cap after it waits', async () => {
    const data = await setup([
      itemFor('a', 'Soup', ''),
      itemFor('b', 'Tea', ''),
      itemFor('c', 'Cake', ''),
    ]);
    await data.seeded.db.query(
      `insert into translations (owner, lang, content_hash, text, created_at)
       values ($1, 'de', $2, 'Tee', $3)`,
      [data.owner, contentHash('Tea'), NOW],
    );
    // Soup and Cake struck yesterday: each is asked alone, Tea, translated, the probe after Soup.
    for (const text of ['Soup', 'Cake']) {
      await strikeAgo(data, text, DAY_SECS);
    }
    // 0.0041 holds Soup beside its probe's room; after Soup (billed almost nothing) and its probe
    // (0.0011), Cake (about 0.00198) no longer fits beside its own canary's room.
    const provider = translator((asked) =>
      Object.values(asked).includes('Tea') ? {} : { stopReason: 'refusal', usage: tiny },
    );
    const logs: string[] = [];
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider, { maxUsd: '0.0041', log: (line) => logs.push(line) }).tick();
    expect(provider.asked).toEqual([['Soup'], ['Tea']]);
    expect(await listedPairs(data)).toEqual([
      ['Soup', true],
      ['Tee', false],
    ]);
    expect(logs.filter((line) => line.includes(PROGRESS_LOG))).toEqual([]);
    expect(await strikeRows(data)).toEqual(struck(['Cake'], -1));
  });

  it('a canary from a later half of the batch is not asked again there', async () => {
    const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
    // The pair dropped: no evidence. Soup refused alone; Tea, its canary, answers.
    const provider = translator((asked) => {
      const values = Object.values(asked);
      if (values.length > 1) {
        return { text: JSON.stringify({ translations: {} }) };
      }
      return values[0] === 'Soup' ? { stopReason: 'refusal' } : {};
    });
    expect(await runOn(data, provider, 0)).toBe('done');
    expect(provider.asked).toEqual([SOUP_TEA, ['Soup'], ['Tea']]);
    expect(await listedPairs(data)).toEqual([['DE Tea', false]]);
    expect(await strikeRows(data)).toEqual(struck(['Soup'], 0));
  });

  it('a batch that only struck a string does not end the run: a string added meanwhile is asked', async () => {
    const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
    await data.seeded.db.query(
      `insert into translations (owner, lang, content_hash, text, created_at)
       values ($1, 'de', $2, 'Tee', $3)`,
      [data.owner, contentHash('Tea'), NOW],
    );
    const later = catalogOf([
      itemFor('a', 'Soup', ''),
      itemFor('b', 'Tea', ''),
      itemFor('c', 'Cake', ''),
    ]);
    const provider = failing(['Soup']);
    // Cake comes in once Soup and the probe were asked.
    const catalogFor = () => (provider.asked.length >= 2 ? later : data.catalog);
    expect(await runOn(data, provider, 0, { catalogFor })).toBe('done');
    expect(provider.asked).toEqual([['Soup'], ['Tea'], ['Cake']]);
    expect(await strikeRows(data)).toEqual(struck(['Soup'], 0));
    expect(await listedPairs(data)).toEqual([
      ['DE Cake', false],
      ['Tee', false],
    ]);
  });

  it('a lease found lost while the probe runs writes no strike, though the row still names it', async () => {
    const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
    await data.seeded.db.query(
      `insert into translations (owner, lang, content_hash, text, created_at)
       values ($1, 'de', $2, 'Tee', $3)`,
      [data.owner, contentHash('Tea'), NOW],
    );
    const original = data.translations.renew.bind(data.translations);
    const provider = translator(async (asked) => {
      if (Object.values(asked).includes('Soup')) {
        return { stopReason: 'refusal' };
      }
      // The renewal while the probe runs fails: the run counts its lease lost.
      data.translations.renew = async (job, holder, now, onHeld) =>
        onHeld === undefined ? original(job, holder, now) : false;
      await new Promise((resolve) => setTimeout(resolve, 60));
      return {};
    });
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider, { renewMs: 10 }).tick();
    data.translations.renew = original;
    expect(provider.asked).toEqual([['Soup'], ['Tea']]);
    expect(await strikeRows(data)).toEqual([]);
    expect(await data.job()).toMatchObject({ status: 'running', lease_holder: HOLDER });
  });

  it('a canary is never a string the batch already resolved', async () => {
    const data = await setup(dishes().slice(0, 3));
    // All three dropped, then Soup and Tea dropped: Soup alone dropped; Tea alone refused.
    const provider = translator((asked) => {
      const values = Object.values(asked);
      if (values.length > 1 || values[0] === 'Soup') {
        return { text: JSON.stringify({ translations: {} }) };
      }
      return values[0] === 'Tea' ? { stopReason: 'refusal' } : {};
    });
    expect(await runOn(data, provider, 0, { pickCanary: pickFirst(['Soup', 'Cake']) })).toBe(
      'done',
    );
    // Cake, Soup's canary, answers: Soup is struck, and Cake is not asked again as the second
    // half. Tea's canary is never Soup (struck, so resolved), though the picker prefers it: Cake,
    // the witness, is asked again as a probe, and Tea is struck.
    expect(provider.asked).toEqual([
      ['Soup', 'Tea', 'Cake'],
      ['Soup', 'Tea'],
      ['Soup'],
      ['Cake'],
      ['Tea'],
      ['Cake'],
    ]);
    expect(await listedPairs(data)).toEqual([['DE Cake', false]]);
    expect(await strikeRows(data)).toEqual(struck(['Soup', 'Tea'], 0));
  });

  it('with nothing fresh and nothing translated, a string struck on an earlier day is the canary', async () => {
    const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
    for (const text of SOUP_TEA) {
      await strikeAgo(data, text, DAY_SECS);
    }
    const provider = failing(['Soup']);
    expect(await runOn(data, provider, 0, { pickCanary: pickFirst(['Tea']) })).toBe('done');
    // Each struck string is asked alone: Soup, refused, then Tea, struck too, as its canary.
    expect(provider.asked).toEqual([['Soup'], ['Tea']]);
    expect(await listedPairs(data)).toEqual(expected(SOUP_TEA, ['Soup']));
    expect(await strikeRows(data)).toEqual([]);
  });

  it('a canary translated for a single string struck is paid progress: a string stalled at the cap after it waits', async () => {
    const data = await setup(dishes().slice(0, 3));
    // 0.004 holds no batch beside its canary, only a single one: halved down to Soup, refused
    // (billed almost nothing); Cake, its canary, is billed 0.0021, so Tea no longer fits.
    const provider = translator((asked) => {
      const values = Object.values(asked);
      if (values[0] === 'Soup') {
        return { stopReason: 'refusal', usage: tiny };
      }
      return {
        usage: { inputTokens: 2_000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 100 },
      };
    });
    const logs: string[] = [];
    expect(
      await runOn(data, provider, 0, {
        maxUsd: '0.004',
        pickCanary: pickFirst(['Cake']),
        log: (line) => logs.push(line),
      }),
    ).toBe('done');
    expect(provider.asked).toEqual([['Soup'], ['Cake']]);
    expect(await listedPairs(data)).toEqual([['DE Cake', false]]);
    expect(await strikeRows(data)).toEqual(struck(['Soup'], 0));
    expect(logs.filter((line) => line.includes(PROGRESS_LOG))).toEqual([]);
  });

  it('a never-sent string is never the canary: it brings no evidence', async () => {
    const heavy = `${'1 '.repeat(20)}9`;
    const data = await setup([
      itemFor('a', 'Soup', ''),
      itemFor('b', 'Tea', ''),
      itemFor('c', heavy, ''),
    ]);
    const provider = failing(['Soup']);
    expect(await runOn(data, provider, 0, { pickCanary: pickFirst([heavy, 'Tea']) })).toBe('done');
    expect(provider.asked).toEqual([SOUP_TEA, ['Tea'], ['Soup'], ['Tea']]);
    expect(await strikeRows(data)).toEqual(struck(['Soup'], 0));
  });

  it('a recent strike in another language does not hold a string back in this one', async () => {
    const data = await setup([itemFor('a', 'Soup', '')]);
    await strikeAgo(data, 'Soup', 0, 'fr');
    const provider = translator();
    expect(await runOn(data, provider, 0)).toBe('done');
    expect(provider.asked).toEqual([['Soup']]);
    expect(await listedPairs(data)).toEqual([['DE Soup', false]]);
  });

  it('a failure that starts after an answer of the same batch keeps nothing and only holds back the string it showed at; a string struck on an earlier day waits unasked behind the fresh ones: 3 calls after it shows (F2)', async () => {
    const data = await setup(dishes());
    await strikeAgo(data, 'Bread', DAY_SECS);
    // The batch is refused, its canary Soup answers, then the provider fails for good.
    let calls = 0;
    const provider = translator(() => {
      calls += 1;
      return calls === 2 ? {} : { stopReason: 'refusal' };
    });
    const logs: string[] = [];
    expect(
      await runOn(data, provider, 0, {
        pickCanary: pickFirst(['Soup']),
        log: (line) => logs.push(line),
      }),
    ).toBe('failed');
    // Bread, struck, waits for the strings with no strike, so it is never asked. The failure shows
    // at Tea; the witness after it (Soup again), then one more canary (Cake, fresh: never Soup
    // again, resolved, nor Tea, just asked alone) fail the run.
    expect(provider.asked).toEqual([
      DISHES.filter((text) => text !== 'Bread'),
      ['Soup'],
      ['Tea'],
      ['Soup'],
      ['Cake'],
    ]);
    expect(await listedPairs(data)).toEqual([['DE Soup', false]]);
    // No canary answered after Tea: Tea is held back, not as its own failure.
    expect(await strikeRows(data)).toEqual(
      struckAt([
        ['Bread', -DAY_SECS],
        ['Tea', 0],
      ]),
    );
    expect(await strikeFlags(data)).toEqual(
      [
        [contentHash('Bread'), true],
        [contentHash('Tea'), false],
      ].sort(),
    );
    expect(logs.filter((line) => line.includes('kept in its source language'))).toEqual([]);
    expect(logs.filter((line) => line.includes(STRUCK_LOG))).toEqual([]);
  });

  it("an earlier batch's evidence does not spare the next batch its canary's room (F1, F3)", async () => {
    const texts = names(42);
    const data = await setup(named(texts));
    // The first batch is billed 0.009 of the 0.012 cap: the last pair fits what is left (about
    // 0.00206), but not beside a canary (about 0.00198 more), nor does either of its strings: the
    // run stops there, its progress made.
    const provider = translator((asked) =>
      Object.values(asked).length === 40
        ? {
            usage: {
              inputTokens: 8_900,
              cachedInputTokens: 0,
              cacheWriteTokens: 0,
              outputTokens: 100,
            },
          }
        : {},
    );
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider, { maxUsd: '0.012' }).tick();
    expect(provider.asked.map((batch) => batch.length)).toEqual([40]);
    expect(await data.translations.translated(data.owner, 'de')).toHaveProperty('size', 40);
  });

  it('a canary translated is paid progress: the rest stalled at the cap afterwards waits', async () => {
    const data = await setup(dishes());
    const provider = translator((asked) =>
      Object.values(asked).length > 1 ? { stopReason: 'refusal', usage: tiny } : { usage: drained },
    );
    const logs: string[] = [];
    await data.runner(provider).enqueueFor(data.owner);
    await data
      .runner(provider, {
        maxUsd: '0.005',
        log: (line) => logs.push(line),
        pickCanary: pickFirst(['Cake']),
      })
      .tick();
    expect(provider.asked).toEqual([DISHES, ['Cake']]);
    expect(await data.translations.translated(data.owner, 'de')).toEqual(
      new Set([contentHash('Cake')]),
    );
    expect(logs.filter((line) => line.includes(PROGRESS_LOG))).toEqual([]);
    expect((await data.job())?.status).toBe('done');
  });

  const HOUR_SECS = 3_600;
  /** `texts` stored as machine translations in German ("DE ..."), before any run. */
  const translatedBefore = async (data: Setup, texts: readonly string[], lang = 'de') => {
    for (const text of texts) {
      await data.seeded.db.query(
        `insert into translations (owner, lang, content_hash, text, created_at)
         values ($1, $2, $3, $4, $5)`,
        [data.owner, lang, contentHash(text), `DE ${text}`, NOW],
      );
    }
  };

  it('a refused string whose only check, the longest probe, is cut: held back once every 20 hours, never kept, until the probe answers, then struck and kept 20 hours later (confirming review)', async () => {
    const long = 'Long '.repeat(200).trim();
    const data = await setup([itemFor('b', 'Bad', long)]);
    await translatedBefore(data, [long]);
    let checkable = false;
    const provider = translator((asked, request) => {
      if (Object.values(asked).includes('Bad')) {
        return { stopReason: 'refusal' };
      }
      return !checkable && request.maxTokens < 8_000 ? { stopReason: 'max_tokens' } : {};
    });
    const logs: string[] = [];
    const log = (line: string) => logs.push(line);
    // While the probe is cut, no check can be made: each try is 2 calls, fails, keeps nothing and
    // holds Bad back 20 hours, not as its own failure; a run in between asks nothing.
    const runs: [number, string, number][] = [];
    for (const at of [0, HOUR_SECS, 20 * HOUR_SECS - 1, 20 * HOUR_SECS, 40 * HOUR_SECS]) {
      runs.push([
        at,
        (await runAt(data, provider, NOW + at, { log })) ?? '',
        provider.asked.length,
      ]);
    }
    expect(runs).toEqual([
      [0, 'failed', 2],
      [HOUR_SECS, 'done', 2],
      [20 * HOUR_SECS - 1, 'done', 2],
      [20 * HOUR_SECS, 'failed', 4],
      [40 * HOUR_SECS, 'failed', 6],
    ]);
    expect(provider.asked).toEqual([['Bad'], [long], ['Bad'], [long], ['Bad'], [long]]);
    expect(await listedPairs(data)).toEqual([[`DE ${long}`, false]]);
    expect(await strikeRows(data)).toEqual(struckAt([['Bad', 40 * HOUR_SECS]]));
    expect(await strikeFlags(data)).toEqual([[contentHash('Bad'), false]]);
    expect(logs.filter((line) => line.includes(`struck: ${UNCHECKED}`))).toHaveLength(1);
    expect(logs.filter((line) => line.includes(`strike renewed: ${UNCHECKED}`))).toHaveLength(2);
    expect(logs.filter((line) => line.includes('kept in its source language'))).toEqual([]);
    // Once the probe answers, Bad's refusal is checked: struck as its own failure, then kept.
    checkable = true;
    expect(await runAt(data, provider, NOW + 60 * HOUR_SECS, { log })).toBe('done');
    expect(await strikeRows(data)).toEqual(struckAt([['Bad', 60 * HOUR_SECS]]));
    expect(await strikeFlags(data)).toEqual([[contentHash('Bad'), true]]);
    expect(await runAt(data, provider, NOW + 80 * HOUR_SECS, { log })).toBe('done');
    expect(provider.asked.slice(6)).toEqual([['Bad'], [long], ['Bad'], [long]]);
    expect(await listedPairs(data)).toEqual([
      ['Bad', true],
      [`DE ${long}`, false],
    ]);
    expect(logs.filter((line) => line.includes(UNUSABLE_KEPT_LOG))).toHaveLength(1);
  });

  it('only bad strings missing, beside machine translations: the probe vouches, they are struck, and kept 20 hours later (F1)', async () => {
    const data = await setup(dishes());
    await translatedBefore(data, ['Soup', 'Tea']);
    const provider = failing(['Cake', 'Bread']);
    const logs: string[] = [];
    const options = { pickCanary: pickFirst(['Soup']), log: (line: string) => logs.push(line) };
    expect(await runOn(data, provider, 0, options)).toBe('done');
    expect(provider.asked).toEqual([
      ['Cake', 'Bread'],
      ['Soup'],
      ['Cake'],
      ['Soup'],
      ['Bread'],
      ['Soup'],
    ]);
    expect(await strikeRows(data)).toEqual(struck(['Cake', 'Bread'], 0));
    expect(logs.filter((line) => line.includes(NO_USABLE))).toEqual([]);
    // 19 hours later both still wait; 20 hours later each is asked alone, the probe vouches after
    // it, and both are kept.
    expect(await runAt(data, provider, NOW + 19 * HOUR_SECS, options)).toBe('done');
    expect(provider.asked).toHaveLength(6);
    expect(await runAt(data, provider, NOW + 20 * HOUR_SECS, options)).toBe('done');
    expect(provider.asked.slice(6)).toEqual([['Cake'], ['Soup'], ['Bread'], ['Soup']]);
    expect(await listedPairs(data)).toEqual(expected(DISHES, ['Cake', 'Bread']));
    expect(await strikeRows(data)).toEqual([]);
    expect(logs.filter((line) => line.includes(UNUSABLE_KEPT_LOG))).toHaveLength(2);
  });

  it("a new bad string beside yesterday's struck one: the probe vouches, the struck one is kept and the new one struck", async () => {
    const data = await setup(dishes().slice(0, 3));
    await translatedBefore(data, ['Tea']);
    const provider = failing(['Cake', 'Pie']);
    const options = { pickCanary: pickFirst(['Tea']) };
    expect(await runOn(data, provider, 0, options)).toBe('done');
    expect(await strikeRows(data)).toEqual(struck(['Cake'], 0));
    const withPie = catalogOf([...dishes().slice(0, 3), itemFor('p', 'Pie', '')]);
    const calls = provider.asked.length;
    expect(await runOn(data, provider, 1, { ...options, catalogFor: () => withPie })).toBe('done');
    // Pie (fresh) first, alone, then Cake (struck) alone: Soup, the longest probe, after each.
    expect(provider.asked.slice(calls)).toEqual([['Pie'], ['Soup'], ['Cake'], ['Soup']]);
    expect(await strikeRows(data)).toEqual(struck(['Pie'], 1));
    expect(await listedPairs(data)).toEqual(expected(['Soup', 'Tea', 'Cake'], ['Cake']));
    expect(await runOn(data, provider, 2, { ...options, catalogFor: () => withPie })).toBe('done');
    expect(await listedPairs(data)).toEqual(
      expected(['Soup', 'Tea', 'Cake', 'Pie'], ['Cake', 'Pie']),
    );
  });

  it('a probe comes before a fresh missing string: a known-good string is the better canary (M7)', async () => {
    const data = await setup(dishes());
    await translatedBefore(data, ['Soup']);
    const provider = failing(['Cake']);
    const pools: string[][] = [];
    const pickCanary = (seed: string, pool: readonly string[]) => {
      pools.push([...pool]);
      return pickFirst(['Soup', 'Cake'])(seed, pool);
    };
    expect(await runOn(data, provider, 0, { pickCanary })).toBe('done');
    // The probe is the longest translated string, not picked from the seed.
    expect(pools).toEqual([]);
    expect(provider.asked.slice(0, 2)).toEqual([['Tea', 'Cake', 'Bread'], ['Soup']]);
    expect(await strikeRows(data)).toEqual(struck(['Cake'], 0));
  });

  it("a probe is never another language's translation (M24)", async () => {
    const data = await setup([itemFor('a', 'Soup', '')]);
    await translatedBefore(data, ['Soup'], 'fr');
    const provider = failing(['Soup']);
    expect(await runOn(data, provider, 0)).toBe('failed');
    expect(provider.asked).toEqual([['Soup']]);
    expect(await strikeRows(data)).toEqual(struck(['Soup'], 0));
  });

  it('a bad fresh single, then a canary struck earlier that answers: the run goes on (F2)', async () => {
    const data = await setup([itemFor('a', 'Cake', ''), itemFor('b', 'Tea', '')]);
    await strikeAgo(data, 'Tea', DAY_SECS);
    const provider = failing(['Cake']);
    expect(await runOn(data, provider, 0)).toBe('done');
    // Tea, struck, waits behind Cake, so Cake is asked alone; with nothing fresh left beside it,
    // Tea is its canary.
    expect(provider.asked).toEqual([['Cake'], ['Tea']]);
    expect(await listedPairs(data)).toEqual([['DE Tea', false]]);
    expect(await strikeRows(data)).toEqual(struck(['Cake'], 0));
  });

  it('the canaries are left out of the halves after a bad fresh canary and a second that answers (F2)', async () => {
    const texts = ['Cake', 'Soup', 'Tea', 'Bread', 'Milk', 'Rice', 'Pie'];
    const data = await setup(named(texts));
    const provider = failing(['Cake']);
    expect(await runOn(data, provider, 0, { pickCanary: pickFirst(['Cake']) })).toBe('done');
    expect(provider.asked).toEqual([
      texts,
      ['Cake'],
      ['Soup'],
      ['Tea', 'Bread', 'Milk'],
      ['Rice', 'Pie'],
    ]);
    expect(await strikeRows(data)).toEqual(struck(['Cake'], 0));
  });

  it('a canary struck earlier that comes back unusable gets one more canary: a second one unusable fails the run, striking nothing again, only the string asked renewed with no probe (F2)', async () => {
    const texts = [...SOUP_TEA, 'Cake'];
    const data = await setup(named(texts));
    for (const text of texts) {
      await strikeAgo(data, text, DAY_SECS);
    }
    const provider = translator(() => ({ stopReason: 'refusal' }));
    expect(await runOn(data, provider, 0, { pickCanary: pickFirst(['Tea']) })).toBe('failed');
    // Soup, struck, is asked alone; Tea and then Cake, both struck, are its canaries.
    expect(provider.asked).toEqual([['Soup'], ['Tea'], ['Cake']]);
    expect(await strikeRows(data)).toEqual(
      struckAt([
        ['Soup', 0],
        ['Tea', -DAY_SECS],
        ['Cake', -DAY_SECS],
      ]),
    );
  });

  it('a second canary translated is paid progress: the rest stalled at the cap afterwards waits', async () => {
    const data = await setup(dishes());
    const provider = translator((asked) => {
      const values = Object.values(asked);
      return values.length === 1 && values[0] === 'Soup'
        ? { usage: drained }
        : { stopReason: 'refusal', usage: tiny };
    });
    const logs: string[] = [];
    await data.runner(provider).enqueueFor(data.owner);
    await data
      .runner(provider, {
        maxUsd: '0.005',
        log: (line) => logs.push(line),
        pickCanary: pickFirst(['Cake']),
      })
      .tick();
    expect(provider.asked).toEqual([DISHES, ['Cake'], ['Soup']]);
    expect(await listedPairs(data)).toEqual([['DE Soup', false]]);
    expect(await strikeRows(data)).toEqual(struck(['Cake'], 0));
    expect(logs.filter((line) => line.includes(PROGRESS_LOG))).toEqual([]);
    expect((await data.job())?.status).toBe('done');
  });

  // Was "keeps and strikes nothing" (F1, 2026-11-26): the second canary the budget refuses now
  // holds the first string of the refused batch (Soup, not the bad Cake) back, never kept.
  it('a budget refusal of the second canary keeps nothing and holds the first string of the refused batch back', async () => {
    const data = await setup(dishes());
    const provider = failing(['Cake']);
    const reserve = data.jobs.reserve.bind(data.jobs);
    let reservations = 0;
    data.jobs.reserve = async (...args) => {
      reservations += 1;
      return reservations === 3 ? false : reserve(...args);
    };
    expect(await runOn(data, provider, 0, { pickCanary: pickFirst(['Cake']) })).toBe('done');
    expect(provider.asked).toEqual([DISHES, ['Cake']]);
    expect(await data.translations.listing(data.owner, 'de')).toEqual([]);
    expect(await strikeRows(data)).toEqual(struck(['Soup'], 0));
    expect(await strikeFlags(data)).toEqual([[contentHash('Soup'), false]]);
  });

  it('a strike holds a string back for 20 hours, not a calendar day: 19 hours old it waits, 20 or 21 it is asked and kept (F3)', async () => {
    for (const [hours, kept] of [
      [19, false],
      [20, true],
      [21, true],
    ] as const) {
      const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
      await translatedBefore(data, ['Tea']);
      await strikeAgo(data, 'Soup', hours * HOUR_SECS);
      const provider = failing(['Soup']);
      expect(await runOn(data, provider, 0), `${hours}`).toBe('done');
      expect(provider.asked, `${hours}`).toEqual(kept ? [['Soup'], ['Tea']] : []);
      expect(await listedPairs(data), `${hours}`).toEqual(
        kept
          ? [
              ['DE Tea', false],
              ['Soup', true],
            ]
          : [['DE Tea', false]],
      );
      expect(await strikeRows(data), `${hours}`).toEqual(
        kept ? [] : [[contentHash('Soup'), -hours * HOUR_SECS]],
      );
    }
  });

  it('runs on either side of UTC midnight, or one whose clock crosses it, never keep a string struck seconds before (F3)', async () => {
    const midnight = Math.ceil((NOW + 1) / DAY_SECS) * DAY_SECS;
    const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
    await translatedBefore(data, ['Tea']);
    const provider = failing(['Soup']);
    expect(await runAt(data, provider, midnight - 10)).toBe('done');
    expect(await runAt(data, provider, midnight + 10)).toBe('done');
    expect(provider.asked).toEqual([['Soup'], ['Tea']]);
    expect(await listedPairs(data)).toEqual([['DE Tea', false]]);

    // One run: its clock passes midnight right after the strike is written, and the loop goes on.
    const single = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
    await translatedBefore(single, ['Tea']);
    let clock = midnight - 10;
    const strike = single.translations.strike.bind(single.translations);
    single.translations.strike = async (...args) => {
      const done = await strike(...args);
      clock = midnight + 10;
      return done;
    };
    const lone = failing(['Soup']);
    await single.seeded.state.acquireLeases(HOLDER, clock, 3_600);
    await single.runner(lone, { now: () => clock }).enqueueFor(single.owner);
    await single.runner(lone, { now: () => clock }).tick();
    expect((await single.job())?.status).toBe('done');
    expect(lone.asked).toEqual([['Soup'], ['Tea']]);
    expect(await listedPairs(single)).toEqual([['DE Tea', false]]);
    expect(await single.translations.strikes(single.owner, 'de')).toEqual(
      new Map([[contentHash('Soup'), { at: midnight - 10, failedAlone: true }]]),
    );
  });

  it('the witness is the longest string resolved so far, as sent, the first of equals (F7)', async () => {
    for (const [canary, first, second, witness] of [
      ['Tea', 'Milk', 'Rice', 'Milk'],
      ['Tea', 'Rice', 'Lemonade', 'Lemonade'],
      ['Tea', 'Lemonade', 'Pie 12', 'Pie 12'],
      ['Lemonade', 'Milk', 'Rice', 'Lemonade'],
    ] as const) {
      const texts = [canary, first, second, 'Cake'];
      const data = await setup(named(texts));
      const provider = failing(['Cake']);
      const name = texts.join(',');
      expect(await runOn(data, provider, 0, { pickCanary: pickFirst([canary]) }), name).toBe(
        'done',
      );
      // As sent: a number masked as its placeholder.
      const sent = (text: string) => maskNumbers(text).text;
      expect(provider.asked, name).toEqual([
        texts.map(sent),
        [sent(canary)],
        [sent(first), sent(second)],
        ['Cake'],
        [sent(witness)],
      ]);
      expect(await strikeRows(data), name).toEqual(struck(['Cake'], 0));
    }
  });

  describe('a canary that brings no evidence gets exactly one more (confirming review 2026-11-26)', () => {
    /** A long translated string: the longest probe. */
    const WINE = 'Red wine from the hills, aged in oak barrels for two full years before bottling';
    const LONG_CAKE = 'Chocolate cake with three layers of cream, berries and a dark glaze on top';
    /** The model answers every call; it answers `answer` to those `when` matches. */
    const answering = (
      when: (values: readonly string[], request: TurnRequest) => boolean,
      answer: Partial<TurnResponse> = { stopReason: 'refusal' },
    ) => translator((asked, request) => (when(Object.values(asked), request) ? answer : {}));

    it('the stored probe the provider now refuses, with Cake bad and Tea good: Tea is translated, Cake struck, Wine neither struck nor touched', async () => {
      const data = await setup(named(['Cake', 'Tea', WINE]));
      await translatedBefore(data, [WINE]);
      const provider = failing(['Cake', WINE]);
      for (const day of [0, 1]) {
        expect(await runOn(data, provider, day, { pickCanary: pickFirst(['Tea']) })).toBe('done');
      }
      expect(provider.asked).toEqual([
        ['Cake', 'Tea'],
        [WINE],
        ['Tea'],
        ['Cake'],
        ['Tea'],
        // A day later: Cake alone, the probe Wine refused again, Tea (translated) the second.
        ['Cake'],
        [WINE],
        ['Tea'],
      ]);
      expect(await listedPairs(data)).toEqual([
        ['Cake', true],
        [`DE ${WINE}`, false],
        ['DE Tea', false],
      ]);
      expect(await strikeRows(data)).toEqual([]);
    });

    it('a probe cut at its normal cap is no evidence and is not retried at 8 000: the next canary is asked', async () => {
      const data = await setup(named(['Cake', 'Tea', WINE]));
      await translatedBefore(data, [WINE]);
      const provider = translator((asked, request) => {
        const values = Object.values(asked);
        if (values.includes(WINE) && request.maxTokens < 8_000) {
          return { stopReason: 'max_tokens' };
        }
        return values.includes('Cake') ? { stopReason: 'refusal' } : {};
      });
      expect(await runOn(data, provider, 0, { pickCanary: pickFirst(['Tea']) })).toBe('done');
      expect(provider.asked).toEqual([['Cake', 'Tea'], [WINE], ['Tea'], ['Cake'], ['Tea']]);
      expect(await listedPairs(data)).toEqual([
        [`DE ${WINE}`, false],
        ['DE Tea', false],
      ]);
      expect(await strikeRows(data)).toEqual(struck(['Cake'], 0));
    });

    it('a fresh canary cut is no evidence, not retried and not struck: the next canary is asked, and a later batch asks it with its retry', async () => {
      const data = await setup(named(['Cake', 'Soup', 'Tea']));
      const requests: [string[], number][] = [];
      const provider = translator((asked, request) => {
        const values = Object.values(asked);
        requests.push([values, request.maxTokens]);
        if (values.includes('Cake')) {
          return { stopReason: 'refusal' };
        }
        return values.includes('Soup') && request.maxTokens < 8_000
          ? { stopReason: 'max_tokens' }
          : {};
      });
      expect(await runOn(data, provider, 0, { pickCanary: pickFirst(['Soup', 'Tea']) })).toBe(
        'done',
      );
      expect(provider.asked).toEqual([
        ['Cake', 'Soup', 'Tea'],
        ['Soup'],
        ['Tea'],
        ['Cake'],
        ['Tea'],
        ['Soup'],
        ['Soup'],
      ]);
      expect(requests.map(([, maxTokens]) => maxTokens === 8_000)).toEqual([
        false,
        false,
        false,
        false,
        false,
        false,
        true,
      ]);
      expect(await listedPairs(data)).toEqual([
        ['DE Soup', false],
        ['DE Tea', false],
      ]);
      expect(await strikeRows(data)).toEqual(struck(['Cake'], 0));
    });

    it('a single bad Cake beside a long probe in a tight cap: struck by the progress rule, its strike renewed every 20 hours, never kept, never sent, and spend stays flat (F3)', async () => {
      const data = await setup(named(['Cake', WINE]));
      await translatedBefore(data, [WINE]);
      // Cake alone fits the cap, and so does Wine alone, but not the two together.
      const cap = aloneEstimate('Cake').plus(aloneEstimate(WINE)).minus('0.00001');
      expect(aloneEstimate(WINE).lessThan(cap)).toBe(true);
      const provider = failing(['Cake']);
      const logs: string[] = [];
      const options = { maxUsd: cap.toString(), log: (line: string) => logs.push(line) };
      const totals: string[] = [];
      const strikes: [string, number][][] = [];
      for (const day of [0, 1, 2]) {
        expect(await runOn(data, provider, day, options)).toBe('done');
        totals.push(await spentTotal(data));
        strikes.push(await strikeRows(data));
      }
      // Day 0 strikes Cake; days 1 and 2 ask it alone, struck 20 hours ago or more, and it still
      // cannot fit beside the cheapest canary's room: its strike moves on, unsent.
      expect(provider.asked).toEqual([]);
      expect(totals).toEqual(['0', '0', '0']);
      expect(strikes).toEqual([struck(['Cake'], 0), struck(['Cake'], 1), struck(['Cake'], 2)]);
      expect(await listedPairs(data)).toEqual([[`DE ${WINE}`, false]]);
      expect(logs.filter((line) => line.includes('kept in its source language'))).toEqual([]);
      expect(logs.filter((line) => line.includes(STALL_STRUCK_LOG))).toHaveLength(1);
      expect(logs.filter((line) => line.includes(STALL_RENEWED_LOG))).toHaveLength(2);
    });

    it('the room kept beside a single is the cheapest canary: Cake is struck unasked only when even that one cannot fit', async () => {
      const cap = aloneEstimate('Cake').plus(aloneEstimate(WINE)).minus('0.00001');
      // Only the long probe: even the cheapest canary (Wine) does not fit beside Cake.
      const alone = await setup(named(['Cake', WINE]));
      await translatedBefore(alone, [WINE]);
      const unasked = failing(['Cake']);
      expect(await runOn(alone, unasked, 0, { maxUsd: cap.toString() })).toBe('done');
      expect(unasked.asked).toEqual([]);
      expect(await listedPairs(alone)).toEqual([[`DE ${WINE}`, false]]);
      expect(await strikeRows(alone)).toEqual(struck(['Cake'], 0));
      // A short probe beside it: its room fits, so Cake is asked; after Cake's call the longest
      // probe that fits what is left (Wine) is the canary, and Cake is struck, not kept.
      const both = await setup(named(['Cake', WINE, 'Tea']));
      await translatedBefore(both, [WINE, 'Tea']);
      const asked = translator((values) =>
        Object.values(values).includes('Cake') ? { stopReason: 'refusal', usage: tiny } : {},
      );
      expect(await runOn(both, asked, 0, { maxUsd: cap.toString() })).toBe('done');
      expect(asked.asked).toEqual([['Cake'], [WINE]]);
      expect(await strikeRows(both)).toEqual(struck(['Cake'], 0));
    });

    it('at the default 0.2 cap and a production price, a long good single beside a long and a short probe is asked and translated; its canary is the longest probe that fits what is left', async () => {
      /** About a large model's price: 3 USD a million input tokens, 15 output. */
      const PRODUCTION_PRICE = { input: '3', cachedInput: '0.3', cacheWrite: '3.75', output: '15' };
      const longSingle = 'Cream '.repeat(680).trim();
      const longProbe = 'Grape '.repeat(680).trim();
      const estimateOf = (text: string) =>
        buildTranslationCall({
          price: PRODUCTION_PRICE,
          sources: [{ id: contentHash(text), text }],
          from: CONFIG_FOR_TESTS.language,
          to: 'de',
        }).estimate;
      // Each long one alone costs about 0.12 at most: the two together do not fit 0.2.
      expect(estimateOf(longSingle).plus(estimateOf(longProbe)).greaterThan('0.2')).toBe(true);
      const store = async () => {
        const data = await setup([
          itemFor('a', 'Cake', longSingle),
          itemFor('b', 'Wine', longProbe),
        ]);
        await translatedBefore(data, ['Cake', 'Wine', longProbe]);
        return data;
      };
      const options = (provider: LlmProvider) => ({
        model: { provider, price: PRODUCTION_PRICE, maxUsd: '0.2' },
      });
      // A good single: asked, translated, no canary needed.
      const good = await store();
      const answering = translator();
      expect(await runOn(good, answering, 0, options(answering))).toBe('done');
      expect(answering.asked).toEqual([[longSingle]]);
      expect(await good.translations.lookup(good.owner, 'de', [contentHash(longSingle)])).toEqual(
        new Map([[contentHash(longSingle), `DE ${longSingle}`]]),
      );
      // Refused cheaply, the long probe still fits what is left, so it is the canary; refused at its
      // whole answer cap (about 0.12), only a short probe fits what is left.
      for (const [outputTokens, canary] of [
        [100, longProbe],
        [8_000, 'Cake'],
      ] as const) {
        const data = await store();
        const provider = translator((asked) =>
          Object.values(asked).includes(longSingle)
            ? {
                stopReason: 'refusal',
                usage: {
                  inputTokens: 1_000,
                  cachedInputTokens: 0,
                  cacheWriteTokens: 0,
                  outputTokens,
                },
              }
            : {},
        );
        expect(await runOn(data, provider, 0, options(provider)), `${outputTokens}`).toBe('done');
        expect(provider.asked, `${outputTokens}`).toEqual([[longSingle], [canary]]);
        expect(await strikeRows(data), `${outputTokens}`).toEqual(struck([longSingle], 0));
      }
    });

    it('a canary whose estimate is exactly what is left of the cap fits: the longest such probe is picked over a cheaper one', async () => {
      const data = await setup(named(['Cake', WINE, 'Tea']));
      await translatedBefore(data, [WINE, 'Tea']);
      // Cake is billed exactly its estimate, so what is left is exactly Wine's.
      const billed = tokensOf(aloneEstimate('Cake'));
      const provider = translator((asked) =>
        Object.values(asked).includes('Cake')
          ? {
              stopReason: 'refusal',
              usage: {
                inputTokens: billed,
                cachedInputTokens: 0,
                cacheWriteTokens: 0,
                outputTokens: 0,
              },
            }
          : {},
      );
      const cap = aloneEstimate('Cake').plus(aloneEstimate(WINE)).toString();
      expect(await runOn(data, provider, 0, { maxUsd: cap })).toBe('done');
      expect(provider.asked).toEqual([['Cake'], [WINE]]);
      expect(await strikeRows(data)).toEqual(struck(['Cake'], 0));
    });

    it('a single whose only canary is above the whole cap keeps no room for it: it is asked and translated', async () => {
      const huge = 'Huge '.repeat(600).trim();
      const data = await setup([itemFor('a', 'Cake', ''), itemFor('b', 'Wine', huge)]);
      await translatedBefore(data, [huge]);
      await data.translations.override(data.owner, 'de', contentHash('Wine'), 'Wein', NOW);
      const provider = translator();
      expect(await runOn(data, provider, 0, { maxUsd: '0.005' })).toBe('done');
      expect(provider.asked).toEqual([['Cake']]);
      expect(await data.translations.lookup(data.owner, 'de', [contentHash('Cake')])).toEqual(
        new Map([[contentHash('Cake'), 'DE Cake']]),
      );
    });

    it('a canary above the whole cap is never the one whose room a single keeps: the next longest probe is', async () => {
      const huge = 'Huge '.repeat(600).trim();
      const data = await setup([itemFor('a', 'Cake', ''), itemFor('b', 'Wine', huge)]);
      await translatedBefore(data, ['Wine', huge]);
      // Cake beside Wine fits; beside the huge probe (about 0.01, above the cap) it never would.
      const provider = failing(['Cake']);
      expect(await runOn(data, provider, 0, { maxUsd: '0.005' })).toBe('done');
      expect(provider.asked).toEqual([['Cake'], ['Wine']]);
      expect(await strikeRows(data)).toEqual(struck(['Cake'], 0));
    });

    it('a canary whose estimate is exactly the whole cap may be asked: room is kept for it', async () => {
      const data = await setup(named(['Cake', WINE]));
      await translatedBefore(data, [WINE]);
      const provider = failing(['Cake']);
      const logs: string[] = [];
      // Cake beside Wine never fits a cap of Wine alone: Cake is struck by the progress rule.
      const cap = aloneEstimate(WINE).toString();
      expect(await runOn(data, provider, 0, { maxUsd: cap, log: (line) => logs.push(line) })).toBe(
        'done',
      );
      expect(provider.asked).toEqual([]);
      expect(logs.filter((line) => line.includes(STALL_STRUCK_LOG))).toHaveLength(1);
      expect(await strikeRows(data)).toEqual(struck(['Cake'], 0));
    });

    it('a canary struck earlier that comes back unusable is not judged on the second canary: it waits for its own ask', async () => {
      const data = await setup(named(['Cake', ...SOUP_TEA]));
      for (const text of SOUP_TEA) {
        await strikeAgo(data, text, DAY_SECS);
      }
      const provider = failing(['Cake', 'Soup']);
      const logs: string[] = [];
      expect(
        await runOn(data, provider, 0, {
          pickCanary: pickFirst(['Soup']),
          log: (line) => logs.push(line),
        }),
      ).toBe('done');
      // Cake (fresh) refused alone, its canary Soup (struck) refused, Tea (struck) answers: Cake
      // is struck, and Soup is not kept then, but asked alone in the next batch of the run, with
      // Tea (now translated) as its probe, and kept.
      expect(provider.asked).toEqual([['Cake'], ['Soup'], ['Tea'], ['Soup'], ['Tea']]);
      expect(await listedPairs(data)).toEqual([
        ['DE Tea', false],
        ['Soup', true],
      ]);
      expect(await strikeRows(data)).toEqual(struck(['Cake'], 0));
      expect(logs.filter((line) => line.includes(UNUSABLE_KEPT_LOG))).toHaveLength(1);
    });

    it('a canary keeps no room for another: one that fits alone is asked, though no second would fit beside it', async () => {
      const data = await setup(named(['Cake', WINE]));
      await translatedBefore(data, [WINE]);
      // Cake and Wine fit; Wine and another Wine would not, after Cake's call.
      const cap = aloneEstimate('Cake').plus(aloneEstimate(WINE)).plus('0.00001');
      expect(aloneEstimate(WINE).times(2).greaterThan(cap)).toBe(true);
      const provider = translator((asked) =>
        Object.values(asked).includes('Cake') ? { stopReason: 'refusal', usage: tiny } : {},
      );
      expect(await runOn(data, provider, 0, { maxUsd: cap.toString() })).toBe('done');
      expect(provider.asked).toEqual([['Cake'], [WINE]]);
      expect(await strikeRows(data)).toEqual(struck(['Cake'], 0));
    });

    it('a fresh canary struck in one half is not asked again in a later half of the same batch (Gamma)', async () => {
      const texts = ['Alpha', 'Beta', 'Gamma', 'Delta'];
      const data = await setup(named(texts));
      const provider = translator((asked) =>
        Object.values(asked).some((value) => value === 'Beta' || value === 'Gamma')
          ? { stopReason: 'refusal', usage: tiny }
          : { usage: tiny },
      );
      // 0.0041 holds a pair beside its canary (about 0.004043), not the four (about 0.00419).
      expect(
        await runOn(data, provider, 0, {
          maxUsd: '0.0041',
          pickCanary: pickFirst(['Gamma', 'Delta']),
        }),
      ).toBe('done');
      expect(provider.asked).toEqual([
        ['Alpha', 'Beta'],
        ['Gamma'],
        ['Delta'],
        ['Alpha'],
        ['Beta'],
        ['Delta'],
      ]);
      expect(singles(provider, 'Gamma')).toBe(1);
      expect(await strikeRows(data)).toEqual(struck(['Beta', 'Gamma'], 0));
    });

    it('a failure that only long inputs meet, with a long probe: the probe fails, a short fresh canary answers, and the language is not blocked', async () => {
      const data = await setup(named([LONG_CAKE, 'Tea', WINE]));
      await translatedBefore(data, [WINE]);
      const provider = answering((values) => values.join(' ').length > 40);
      expect(await runOn(data, provider, 0, { pickCanary: pickFirst(['Tea']) })).toBe('done');
      expect(provider.asked).toEqual([[LONG_CAKE, 'Tea'], [WINE], ['Tea'], [LONG_CAKE], ['Tea']]);
      expect(await listedPairs(data)).toEqual([
        [`DE ${WINE}`, false],
        ['DE Tea', false],
      ]);
      // The provider's limit on long inputs looks like a bad string: it is struck (5.8).
      expect(await strikeRows(data)).toEqual(struck([LONG_CAKE], 0));
    });

    it('a systemic failure starting mid-run, after a half split before any evidence answered: 3 calls once it shows, never a resolved string as the canary', async () => {
      const texts = ['Alpha', 'Beta', 'Gamma', 'Delta'];
      const data = await setup(named(texts));
      let calls = 0;
      const provider = translator(() => {
        calls += 1;
        return calls > 1 ? { stopReason: 'refusal', usage: tiny } : { usage: tiny };
      });
      const logs: string[] = [];
      expect(
        await runOn(data, provider, 0, {
          maxUsd: '0.0041',
          pickCanary: pickFirst(['Alpha', 'Beta', 'Gamma']),
          log: (line) => logs.push(line),
        }),
      ).toBe('failed');
      // Alpha and Beta answer; the failure shows at Gamma and Delta, then the witness (Alpha) and
      // one fresh canary (Gamma, never Beta, resolved) fail the run.
      expect(provider.asked).toEqual([['Alpha', 'Beta'], ['Gamma', 'Delta'], ['Alpha'], ['Gamma']]);
      expect(await listedPairs(data)).toEqual([
        ['DE Alpha', false],
        ['DE Beta', false],
      ]);
      // No canary answered after the half: Gamma is held back (F2).
      expect(await strikeFlags(data)).toEqual([[contentHash('Gamma'), false]]);
      expect(logs.filter((line) => line.includes(NO_USABLE))).toHaveLength(1);
    });

    it('a language with a probe that no longer fits what is left of the cap: two fresh canaries fail the run and the first string is held back (F2)', async () => {
      const long = 'Long '.repeat(450).trim();
      const data = await setup([...named(['Cake', 'Soup', 'Tea']), itemFor('l', 'Wine', long)]);
      await translatedBefore(data, [long]);
      // The batch is refused and billed 0.005 of a 0.01 cap: the probe (about 0.0075 alone) fits
      // the whole cap but not what is left; the fresh canaries (about 0.002) do.
      let calls = 0;
      const provider = translator(() => {
        calls += 1;
        const usage =
          calls === 1
            ? { inputTokens: 5_000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }
            : tiny;
        return { stopReason: 'refusal', usage };
      });
      const logs: string[] = [];
      expect(
        await runOn(data, provider, 0, {
          maxUsd: '0.01',
          pickCanary: pickFirst(['Soup', 'Tea']),
          log: (line) => logs.push(line),
        }),
      ).toBe('failed');
      expect(provider.asked).toEqual([['Cake', 'Soup', 'Tea', 'Wine'], ['Soup'], ['Tea']]);
      expect(await strikeFlags(data)).toEqual([[contentHash('Cake'), false]]);
      expect(logs.filter((line) => line.includes(NO_USABLE))).toHaveLength(1);
    });

    it('the strike is written at the clock of its write, not of the run or the batch start', async () => {
      const data = await setup(named(['Soup', 'Tea']));
      await translatedBefore(data, ['Tea']);
      let clock = NOW;
      const provider = translator((asked) => {
        clock += 100;
        return Object.values(asked).includes('Soup') ? { stopReason: 'refusal' } : {};
      });
      await data.seeded.state.acquireLeases(HOLDER, clock, 3_600);
      await data.runner(provider, { now: () => clock }).enqueueFor(data.owner);
      await data.runner(provider, { now: () => clock }).tick();
      expect(provider.asked).toEqual([['Soup'], ['Tea']]);
      expect(await data.translations.strikes(data.owner, 'de')).toEqual(
        new Map([[contentHash('Soup'), { at: NOW + 200, failedAlone: true }]]),
      );
    });

    it('the machine translations are read once a run, and again after the run wrote: a probe from an earlier batch of the run', async () => {
      const reads = (data: Setup) => {
        const counted = { count: 0 };
        const read = data.translations.machineTranslated.bind(data.translations);
        data.translations.machineTranslated = async (...args) => {
          counted.count += 1;
          return read(...args);
        };
        return counted;
      };
      // One batch, two canaries picked: one read.
      const once = await setup(dishes());
      const onceReads = reads(once);
      const refusing = translator(() => ({ stopReason: 'refusal' }));
      expect(await runOn(once, refusing, 0)).toBe('failed');
      expect(refusing.asked).toHaveLength(3);
      expect(onceReads.count).toBe(1);
      // 40 good strings, then a bad one alone in the next batch: its probe is one just written.
      const texts = names(41);
      const data = await setup(named(texts));
      const dataReads = reads(data);
      const bad = texts[40] ?? '';
      const provider = failing([bad]);
      expect(await runOn(data, provider, 0)).toBe('done');
      expect(provider.asked.slice(1)).toEqual([[bad], ['Item AA']]);
      expect(await strikeRows(data)).toEqual(struck([bad], 0));
      expect(dataReads.count).toBe(2);
    });

    it('the seed is the job id and the run start time, so each run picks its fresh canary anew', async () => {
      const data = await setup(dishes().slice(0, 2));
      const provider = translator(() => ({ stopReason: 'refusal' }));
      const seeds: string[] = [];
      const ids: string[] = [];
      for (const day of [0, 1]) {
        const now = () => NOW + day * DAY_SECS;
        await data.seeded.state.acquireLeases(HOLDER, now(), 3_600);
        await data.runner(provider, { now }).enqueueFor(data.owner);
        const [row] = await data.seeded.db.query<{ id: string }>('select id from translation_jobs');
        ids.push(row?.id ?? '');
        const pickCanary = (seed: string, pool: readonly string[]) => {
          seeds.push(seed);
          return pickFirst([])(seed, pool);
        };
        await data.runner(provider, { now, pickCanary }).tick();
        expect((await data.job())?.status).toBe('failed');
        await data.seeded.db.query('delete from translation_jobs');
      }
      expect(new Set(seeds)).toEqual(new Set([`${ids[0]}:${NOW}`, `${ids[1]}:${NOW + DAY_SECS}`]));
      expect(ids[0]).not.toBe(ids[1]);
    });
  });

  describe('a canary the cap refuses stops the run at the call that needed it (confirming review 2026-11-26, round 9)', () => {
    const LONG_A = 'Roasted vegetables with herbs, garlic, olive oil and a little lemon zest';
    const LONG_B = 'Grilled fish with fennel, capers, parsley, white wine and butter sauce';
    /** What `texts` asked in one call can cost at most. */
    const batchEstimate = (texts: readonly string[]) =>
      buildTranslationCall({
        price: PRICE,
        sources: texts.map((text) => ({ id: contentHash(text), text })),
        from: CONFIG_FOR_TESTS.language,
        to: 'de',
      }).estimate;
    /** Usage billed exactly `amount`, all of it input. */
    const billed = (amount: Decimal) => ({ ...zero, inputTokens: tokensOf(amount) });
    const progressLogs = (logs: readonly string[]) =>
      logs.filter((line) => line.includes(PROGRESS_LOG));
    const stallStrikes = (logs: readonly string[]) =>
      logs.filter((line) => line.includes(STALL_STRUCK_LOG));
    const stallRenewals = (logs: readonly string[]) =>
      logs.filter((line) => line.includes(STALL_RENEWED_LOG));
    const p1Texts = ['Cake', LONG_A, LONG_B];
    const p1Whole = () => batchEstimate(p1Texts);
    /** The batch and its canary room (Cake, the cheapest) fit; nothing more after it is billed. */
    const p1Cap = () => p1Whole().plus(aloneEstimate('Cake')).plus('0.000001');
    /** Cake refused, the batch holding it billed in full: the second canary no longer fits. */
    const p1Provider = () =>
      translator((asked) => {
        const values = Object.values(asked);
        if (!values.includes('Cake')) {
          return { usage: tiny };
        }
        return { stopReason: 'refusal', usage: values.length > 1 ? billed(p1Whole()) : tiny };
      });

    it("the second canary refused by the cap, in a language with no machine translation: day 1 strikes the call's first string (Cake, its first canary too) and keeps nothing; day 2 translates the rest first, then asks Cake alone: on the evidence after it, its progress-rule strike becomes its own failure, not a keep (F2); day 3 keeps it; then spend stays flat (P1)", async () => {
      const data = await setup(named(p1Texts));
      const provider = p1Provider();
      const logs: string[] = [];
      const options = { maxUsd: p1Cap().toString(), log: (line: string) => logs.push(line) };
      const statuses: (string | undefined)[] = [];
      const totals: string[] = [];
      const strikesAfter: [string, number][][] = [];
      for (const day of [0, 1, 2, 3]) {
        statuses.push(await runOn(data, provider, day, options));
        totals.push(await spentTotal(data));
        strikesAfter.push(await strikeRows(data));
      }
      expect(statuses).toEqual(['done', 'done', 'done', undefined]);
      expect(provider.asked).toEqual([
        p1Texts,
        ['Cake'],
        [LONG_A, LONG_B],
        ['Cake'],
        [LONG_A],
        ['Cake'],
        [LONG_A],
      ]);
      expect(strikesAfter).toEqual([struck(['Cake'], 0), struck(['Cake'], 1), [], []]);
      expect(totals[3]).toBe(totals[2]);
      expect(await listedPairs(data)).toEqual(
        [
          ['Cake', true],
          [`DE ${LONG_B}`, false],
          [`DE ${LONG_A}`, false],
        ].sort(),
      );
      expect(stallStrikes(logs)).toEqual([expect.stringContaining(contentHash('Cake'))]);
      expect(stallRenewals(logs)).toEqual([]);
      // Kept on evidence (LONG_A, translated before it, answered after it), not by the cap, and
      // only after a failed answer of its own 20 hours before.
      expect(progressLogs(logs)).toEqual([]);
      expect(logs.filter((line) => line.includes(STRUCK_LOG))).toHaveLength(1);
      expect(logs.filter((line) => line.includes(UNUSABLE_KEPT_LOG))).toHaveLength(1);
    });

    it('P1 with a second run the same day: the struck string waits, the others are translated at once, and the struck one is judged with a probe 20 hours on, kept 20 hours after that (P1, F2)', async () => {
      const data = await setup(named(p1Texts));
      const provider = p1Provider();
      const logs: string[] = [];
      const options = { maxUsd: p1Cap().toString(), log: (line: string) => logs.push(line) };
      const totals: string[] = [];
      for (const day of [0, 1 / 24, 1, 2, 3]) {
        await runAt(data, provider, NOW + day * DAY_SECS, options);
        totals.push(await spentTotal(data));
      }
      expect(provider.asked).toEqual([
        p1Texts,
        ['Cake'],
        [LONG_A, LONG_B],
        ['Cake'],
        [LONG_A],
        ['Cake'],
        [LONG_A],
      ]);
      expect(totals[4]).toBe(totals[3]);
      expect(await listedPairs(data)).toEqual(
        [
          ['Cake', true],
          [`DE ${LONG_B}`, false],
          [`DE ${LONG_A}`, false],
        ].sort(),
      );
      expect(stallStrikes(logs)).toHaveLength(1);
      // Asked alone with a probe answering after it, Cake is kept by its old strike.
      expect(logs.filter((line) => line.includes(UNUSABLE_KEPT_LOG))).toHaveLength(1);
      expect(progressLogs(logs)).toEqual([]);
      expect(await strikeRows(data)).toEqual([]);
    });

    it('an outage that reaches this on day 1 and a working provider on day 2: nothing is kept, and the strike goes', async () => {
      const data = await setup(named(p1Texts));
      const options = { maxUsd: p1Cap().toString() };
      const down = translator((asked) => ({
        stopReason: 'refusal',
        usage: Object.values(asked).length > 1 ? billed(p1Whole()) : tiny,
      }));
      expect(await runOn(data, down, 0, options)).toBe('done');
      expect(down.asked).toEqual([p1Texts, ['Cake']]);
      expect(await strikeRows(data)).toEqual(struck(['Cake'], 0));
      expect(await listedPairs(data)).toEqual([]);
      const up = translator(() => ({ usage: tiny }));
      expect(await runOn(data, up, 1, options)).toBe('done');
      // The strings with no strike first, then Cake, struck, alone.
      expect(up.asked).toEqual([[LONG_A, LONG_B], ['Cake']]);
      expect(await listedPairs(data)).toEqual(
        p1Texts.map((text): [string, boolean] => [`DE ${text}`, false]).sort(),
      );
      expect(await strikeRows(data)).toEqual([]);
    });

    it('evidence from a probe, lost in a half whose witness canary the cap refuses: the half strikes its first string, the rest is translated by the next run, and the struck one later (P2)', async () => {
      const texts = ['Cake', 'Soup', 'Tea', 'Bread'];
      const data = await setup(named([...texts, LONG_A]));
      await translatedBefore(data, [LONG_A]);
      const all = batchEstimate(texts);
      const half = batchEstimate(['Cake', 'Soup']);
      const cap = all.plus(aloneEstimate(LONG_A)).plus(half).plus('0.000001');
      const provider = translator((asked) => {
        const values = Object.values(asked);
        if (values.length === 4) {
          return { stopReason: 'refusal', usage: billed(all) };
        }
        if (values.length === 2 && values.includes('Cake')) {
          return { stopReason: 'refusal', usage: billed(half) };
        }
        return { usage: values.includes(LONG_A) ? billed(aloneEstimate(LONG_A)) : tiny };
      });
      const logs: string[] = [];
      const options = { maxUsd: cap.toString(), log: (line: string) => logs.push(line) };
      const totals: string[] = [];
      const strikesAfter: [string, number][][] = [];
      for (const at of [NOW, NOW + HOUR_SECS, NOW + DAY_SECS, NOW + 2 * DAY_SECS]) {
        await runAt(data, provider, at, options);
        totals.push(await spentTotal(data));
        strikesAfter.push(await strikeRows(data));
      }
      expect(provider.asked).toEqual([
        texts,
        [LONG_A],
        ['Cake', 'Soup'],
        ['Soup', 'Tea', 'Bread'],
        ['Cake'],
      ]);
      expect(strikesAfter).toEqual([struck(['Cake'], 0), struck(['Cake'], 0), [], []]);
      expect(totals[3]).toBe(totals[2]);
      expect(await listedPairs(data)).toEqual(
        [`DE ${LONG_A}`, 'DE Bread', 'DE Cake', 'DE Soup', 'DE Tea']
          .map((text): [string, boolean] => [text, false])
          .sort(),
      );
      expect(stallStrikes(logs)).toEqual([expect.stringContaining(contentHash('Cake'))]);
      expect(progressLogs(logs)).toEqual([]);
    });

    it('P2 with daily runs: day 2 asks the strings with no strike first and the struck one alone after them, so the cascade is not repeated and nothing is kept (P2)', async () => {
      const texts = ['Cake', 'Soup', 'Tea', 'Bread'];
      const data = await setup(named([...texts, LONG_A]));
      await translatedBefore(data, [LONG_A]);
      const all = batchEstimate(texts);
      const half = batchEstimate(['Cake', 'Soup']);
      const cap = all.plus(aloneEstimate(LONG_A)).plus(half).plus('0.000001');
      const provider = translator((asked) => {
        const values = Object.values(asked);
        if (values.length === 4) {
          return { stopReason: 'refusal', usage: billed(all) };
        }
        if (values.length === 2 && values.includes('Cake')) {
          return { stopReason: 'refusal', usage: billed(half) };
        }
        return { usage: values.includes(LONG_A) ? billed(aloneEstimate(LONG_A)) : tiny };
      });
      const logs: string[] = [];
      const options = { maxUsd: cap.toString(), log: (line: string) => logs.push(line) };
      const totals: string[] = [];
      for (const day of [0, 1, 2, 3]) {
        await runOn(data, provider, day, options);
        totals.push(await spentTotal(data));
      }
      expect(provider.asked).toEqual([
        texts,
        [LONG_A],
        ['Cake', 'Soup'],
        ['Soup', 'Tea', 'Bread'],
        ['Cake'],
      ]);
      expect(totals[2]).toBe(totals[1]);
      expect(totals[3]).toBe(totals[1]);
      expect(await listedPairs(data)).toEqual(
        [`DE ${LONG_A}`, 'DE Bread', 'DE Cake', 'DE Soup', 'DE Tea']
          .map((text): [string, boolean] => [text, false])
          .sort(),
      );
      expect(stallStrikes(logs)).toHaveLength(1);
      expect(stallRenewals(logs)).toEqual([]);
      expect(progressLogs(logs)).toEqual([]);
      expect(await strikeRows(data)).toEqual([]);
    });

    it("the first canary refused by the cap after a call billed above its estimate: the call's string is struck, its strike renewed on each later day it is asked, never kept, and a same-day run asks nothing", async () => {
      const data = await setup(named(['Cake', 'Tea']));
      await translatedBefore(data, ['Tea']);
      // Cake's room is the probe Tea's; Cake billed the whole cap, past its estimate, eats it.
      const cap = aloneEstimate('Cake').plus(aloneEstimate('Tea'));
      const provider = translator((asked) =>
        Object.values(asked).includes('Cake')
          ? { stopReason: 'refusal', usage: billed(cap) }
          : { usage: tiny },
      );
      const logs: string[] = [];
      const options = { maxUsd: cap.toString(), log: (line: string) => logs.push(line) };
      expect(await runOn(data, provider, 0, options)).toBe('done');
      expect(provider.asked).toEqual([['Cake']]);
      expect(await strikeRows(data)).toEqual(struck(['Cake'], 0));
      expect(await listedPairs(data)).toEqual([['DE Tea', false]]);
      expect(stallStrikes(logs)).toEqual([expect.stringContaining(contentHash('Cake'))]);
      expect(progressLogs(logs)).toEqual([]);
      // A strike-only run, then a run the same day: nothing is open, so nothing is asked or spent.
      const spentDayOne = await spentTotal(data);
      expect(await runAt(data, provider, NOW + HOUR_SECS, options)).toBe('done');
      expect(provider.asked).toEqual([['Cake']]);
      expect(await spentTotal(data)).toBe(spentDayOne);
      expect(await strikeRows(data)).toEqual(struck(['Cake'], 0));
      // Each later day Cake is asked alone and cannot be checked: its strike moves on, one run's
      // cap a day, and it is never kept.
      for (const day of [1, 2]) {
        expect(await runOn(data, provider, day, options)).toBe('done');
        expect(await strikeRows(data)).toEqual(struck(['Cake'], day));
      }
      expect(provider.asked).toEqual([['Cake'], ['Cake'], ['Cake']]);
      expect(stallStrikes(logs)).toHaveLength(1);
      expect(stallRenewals(logs)).toEqual([
        expect.stringContaining(contentHash('Cake')),
        expect.stringContaining(contentHash('Cake')),
      ]);
      expect(progressLogs(logs)).toEqual([]);
      expect(logs.filter((line) => line.includes(UNUSABLE_KEPT_LOG))).toEqual([]);
      expect(await listedPairs(data)).toEqual([['DE Tea', false]]);
      // The provider answers again: Cake is translated and its strike goes.
      expect(
        await runOn(
          data,
          translator(() => ({ usage: tiny })),
          3,
          options,
        ),
      ).toBe('done');
      expect(await listedPairs(data)).toEqual([
        ['DE Cake', false],
        ['DE Tea', false],
      ]);
      expect(await strikeRows(data)).toEqual([]);
    });

    /** Cake beside the probe Tea, at a cap that holds Cake and Tea's room: Cake billed all of it. */
    const overrunSetup = async () => {
      const data = await setup(named(['Cake', 'Tea']));
      await translatedBefore(data, ['Tea']);
      const cap = aloneEstimate('Cake').plus(aloneEstimate('Tea'));
      return { data, cap };
    };

    it('an outage on day 1 and day 2 keeps nothing, whatever it meets: the strike moves on, and on day 3 the provider is back and everything is translated, its strikes gone (F1)', async () => {
      const { data, cap } = await overrunSetup();
      const logs: string[] = [];
      const options = { maxUsd: cap.toString(), log: (line: string) => logs.push(line) };
      const down = translator(() => ({ stopReason: 'refusal', usage: billed(cap) }));
      expect(await runOn(data, down, 0, options)).toBe('done');
      expect(await strikeRows(data)).toEqual(struck(['Cake'], 0));
      expect(await runOn(data, down, 1, options)).toBe('done');
      expect(await strikeRows(data)).toEqual(struck(['Cake'], 1));
      expect(down.asked).toEqual([['Cake'], ['Cake']]);
      expect(await listedPairs(data)).toEqual([['DE Tea', false]]);
      expect(progressLogs(logs)).toEqual([]);
      expect(logs.filter((line) => line.includes(UNUSABLE_KEPT_LOG))).toEqual([]);
      expect(stallStrikes(logs)).toHaveLength(1);
      expect(stallRenewals(logs)).toHaveLength(1);
      const up = translator(() => ({ usage: tiny }));
      expect(await runOn(data, up, 2, options)).toBe('done');
      expect(up.asked).toEqual([['Cake']]);
      expect(await listedPairs(data)).toEqual([
        ['DE Cake', false],
        ['DE Tea', false],
      ]);
      expect(await strikeRows(data)).toEqual([]);
    });

    it('an outage on day 1 and day 2 in a language with no machine translation keeps nothing either: each day strikes one string, and day 3 translates them all (F1)', async () => {
      const data = await setup(named(p1Texts));
      const logs: string[] = [];
      const options = { maxUsd: p1Cap().toString(), log: (line: string) => logs.push(line) };
      const down = translator((asked) => ({
        stopReason: 'refusal',
        usage: Object.values(asked).length > 1 ? billed(p1Whole()) : tiny,
      }));
      const strikesAfter: [string, number][][] = [];
      for (const day of [0, 1]) {
        expect(await runOn(data, down, day, options)).toBe('done');
        strikesAfter.push(await strikeRows(data));
      }
      expect(down.asked).toEqual([p1Texts, ['Cake'], [LONG_A, LONG_B], ['Cake']]);
      expect(strikesAfter).toEqual([
        struck(['Cake'], 0),
        struckAt([
          ['Cake', 0],
          [LONG_A, DAY_SECS],
        ]),
      ]);
      expect(await listedPairs(data)).toEqual([]);
      expect(progressLogs(logs)).toEqual([]);
      expect(logs.filter((line) => line.includes(UNUSABLE_KEPT_LOG))).toEqual([]);
      const up = translator(() => ({ usage: tiny }));
      expect(await runOn(data, up, 2, options)).toBe('done');
      expect(up.asked).toEqual([[LONG_B], ['Cake'], [LONG_A]]);
      expect(await listedPairs(data)).toEqual(
        p1Texts.map((text): [string, boolean] => [`DE ${text}`, false]).sort(),
      );
      expect(await strikeRows(data)).toEqual([]);
    });

    it('Soup bad and Cake, before it, innocent, at a cap with no room to check a half: Cake is struck on day 1 and translated on day 3, Soup struck on day 2, its strike made its own failure on day 3 and kept on day 4 on evidence, Tea and Bread translated on day 3, then nothing (F2)', async () => {
      const texts = ['Cake', 'Soup', 'Tea', 'Bread'];
      const data = await setup(named([...texts, LONG_A]));
      await translatedBefore(data, [LONG_A]);
      const all = batchEstimate(texts);
      const half = batchEstimate(['Cake', 'Soup']);
      const cap = all.plus(aloneEstimate(LONG_A)).plus(half).plus('0.000001');
      const provider = translator((asked) => {
        const values = Object.values(asked);
        if (values.includes('Soup')) {
          return { stopReason: 'refusal', usage: billed(batchEstimate(values)) };
        }
        return { usage: values.includes(LONG_A) ? billed(aloneEstimate(LONG_A)) : tiny };
      });
      const logs: string[] = [];
      const options = { maxUsd: cap.toString(), log: (line: string) => logs.push(line) };
      const askedOn: string[][][] = [];
      const strikesAfter: [string, number][][] = [];
      for (const day of [0, 1, 2, 3, 4]) {
        const before = provider.asked.length;
        await runOn(data, provider, day, options);
        askedOn.push(provider.asked.slice(before));
        strikesAfter.push(await strikeRows(data));
      }
      expect(askedOn).toEqual([
        [texts, [LONG_A], ['Cake', 'Soup']],
        [['Soup', 'Tea', 'Bread'], [LONG_A], ['Soup', 'Tea']],
        [['Tea', 'Bread'], ['Cake'], ['Soup'], [LONG_A]],
        [['Soup'], [LONG_A]],
        [],
      ]);
      expect(strikesAfter).toEqual([
        struck(['Cake'], 0),
        struckAt([
          ['Cake', 0],
          ['Soup', DAY_SECS],
        ]),
        struck(['Soup'], 2),
        [],
        [],
      ]);
      expect(await listedPairs(data)).toEqual(
        [
          ['Soup', true],
          [`DE ${LONG_A}`, false],
          ['DE Bread', false],
          ['DE Cake', false],
          ['DE Tea', false],
        ].sort(),
      );
      // Cake is never kept; Soup is kept only on the evidence of the probe that answered after it,
      // 20 hours after its own answer first failed (its progress-rule strike counts for nothing).
      expect(progressLogs(logs)).toEqual([]);
      expect(logs.filter((line) => line.includes(STRUCK_LOG))).toHaveLength(1);
      expect(logs.filter((line) => line.includes(UNUSABLE_KEPT_LOG))).toHaveLength(1);
      expect(stallStrikes(logs)).toEqual([
        expect.stringContaining(contentHash('Cake')),
        expect.stringContaining(contentHash('Soup')),
      ]);
      expect(stallRenewals(logs)).toEqual([]);
    });

    it('the strings with no strike are asked first, together; each string struck at least 20 hours ago after them, alone', async () => {
      const data = await setup(named(['Soup', 'Tea', 'Cake', 'Bread']));
      for (const text of ['Soup', 'Cake']) {
        await strikeAgo(data, text, DAY_SECS);
      }
      const provider = translator();
      expect(await runOn(data, provider, 0)).toBe('done');
      expect(provider.asked).toEqual([['Tea', 'Bread'], ['Soup'], ['Cake']]);
      expect(await listedPairs(data)).toEqual(expected(['Soup', 'Tea', 'Cake', 'Bread'], []));
      expect(await strikeRows(data)).toEqual([]);
    });

    it('a strike is renewed only once it is 20 hours old: at 19 hours Cake is not asked and its strike stays, at 20 it is asked and its strike moves to now', async () => {
      const { data, cap } = await overrunSetup();
      const logs: string[] = [];
      const options = { maxUsd: cap.toString(), log: (line: string) => logs.push(line) };
      const provider = translator(() => ({ stopReason: 'refusal', usage: billed(cap) }));
      await strikeAgo(data, 'Cake', 19 * HOUR_SECS);
      expect(await runOn(data, provider, 0, options)).toBe('done');
      expect(provider.asked).toEqual([]);
      expect(await strikeRows(data)).toEqual([[contentHash('Cake'), -19 * HOUR_SECS]]);
      expect(await runAt(data, provider, NOW + HOUR_SECS, options)).toBe('done');
      expect(provider.asked).toEqual([['Cake']]);
      expect(await strikeRows(data)).toEqual([[contentHash('Cake'), HOUR_SECS]]);
      expect(stallRenewals(logs)).toEqual([expect.stringContaining(contentHash('Cake'))]);
      expect(stallStrikes(logs)).toEqual([]);
      expect(await listedPairs(data)).toEqual([['DE Tea', false]]);
    });

    it('a lease lost as the stalled string is struck or its strike renewed: nothing is written or logged, and the job is not finished', async () => {
      for (const old of [false, true]) {
        const { data, cap } = await overrunSetup();
        if (old) {
          await strikeAgo(data, 'Cake', DAY_SECS);
        }
        const logs: string[] = [];
        const provider = translator(() => ({ stopReason: 'refusal', usage: billed(cap) }));
        const steal = () =>
          data.seeded.db.query("update translation_jobs set lease_holder = 'another'");
        const strike = data.translations.strike.bind(data.translations);
        const refreshStrike = data.translations.refreshStrike.bind(data.translations);
        data.translations.strike = async (...args) => {
          await steal();
          return strike(...args);
        };
        data.translations.refreshStrike = async (...args) => {
          await steal();
          return refreshStrike(...args);
        };
        await data.runner(provider).enqueueFor(data.owner);
        await data
          .runner(provider, { maxUsd: cap.toString(), log: (line) => logs.push(line) })
          .tick();
        expect(provider.asked, String(old)).toEqual([['Cake']]);
        expect(stallStrikes(logs), String(old)).toEqual([]);
        expect(stallRenewals(logs), String(old)).toEqual([]);
        expect(await strikeRows(data), String(old)).toEqual(old ? struck(['Cake'], -1) : []);
        expect(await data.job(), String(old)).toEqual(
          expect.objectContaining({ status: 'running', lease_holder: 'another' }),
        );
      }
    });

    // Was "keeps nothing" with no strike asserted (F1, 2026-11-26): the canary the budget refuses
    // now holds Cake, the refused call's string, back for 20 hours, never kept.
    it('a canary the store budget refuses keeps nothing and holds the refused string back for 20 hours', async () => {
      const data = await setup(named(['Cake', 'Tea']));
      await translatedBefore(data, ['Tea']);
      const provider = failing(['Cake']);
      const logs: string[] = [];
      let reservations = 0;
      const reserve = data.jobs.reserve.bind(data.jobs);
      data.jobs.reserve = async (...args) => {
        reservations += 1;
        return reservations > 1 ? false : reserve(...args);
      };
      expect(await runOn(data, provider, 0, { log: (line) => logs.push(line) })).toBe('done');
      expect(provider.asked).toEqual([['Cake']]);
      expect(progressLogs(logs)).toEqual([]);
      expect(stallStrikes(logs)).toEqual([]);
      expect(await listedPairs(data)).toEqual([['DE Tea', false]]);
      expect(await strikeRows(data)).toEqual(struck(['Cake'], 0));
      expect(await strikeFlags(data)).toEqual([[contentHash('Cake'), false]]);
    });

    it('a missing string always refused whose probe the budget refuses every second reservation: runs at +0h to +3h pay for it once, then nothing until 20 hours on (F1)', async () => {
      const data = await setup(named(['Cake', 'Tea']));
      await translatedBefore(data, ['Tea']);
      const provider = failing(['Cake']);
      let reservations = 0;
      const reserve = data.jobs.reserve.bind(data.jobs);
      data.jobs.reserve = async (...args) => {
        reservations += 1;
        return reservations % 2 === 0 ? false : reserve(...args);
      };
      const asked: number[] = [];
      for (const at of [0, HOUR_SECS, 2 * HOUR_SECS, 3 * HOUR_SECS, 20 * HOUR_SECS - 1]) {
        expect(await runAt(data, provider, NOW + at), `${at}`).toBe('done');
        asked.push(provider.asked.length);
      }
      expect(asked).toEqual([1, 1, 1, 1, 1]);
      expect(provider.asked).toEqual([['Cake']]);
      expect(await listedPairs(data)).toEqual([['DE Tea', false]]);
      expect(await strikeRows(data)).toEqual(struck(['Cake'], 0));
      expect(await strikeFlags(data)).toEqual([[contentHash('Cake'), false]]);
      // 20 hours on, Cake is asked alone again (reservation 3), and its probe refused again
      // (reservation 4): the strike is renewed, never kept.
      expect(await runAt(data, provider, NOW + 20 * HOUR_SECS)).toBe('done');
      expect(provider.asked).toEqual([['Cake'], ['Cake']]);
      expect(await strikeRows(data)).toEqual([[contentHash('Cake'), 20 * HOUR_SECS]]);
      expect(await strikeFlags(data)).toEqual([[contentHash('Cake'), false]]);
      expect(await listedPairs(data)).toEqual([['DE Tea', false]]);
    });

    it('the probes are sorted anew when the catalog changes during a run, with nothing written', async () => {
      const data = await setup(named(['Cake', 'Tea']));
      await translatedBefore(data, ['Tea', 'Wine']);
      let current = data.catalog;
      const changed = catalogOf(named(['Bread', 'Wine']));
      const provider = translator((asked) => {
        const values = Object.values(asked);
        if (values.includes('Cake')) {
          // The catalog changes while its first batch runs: the next batch is the new catalog's.
          current = changed;
        }
        return values.includes('Cake') || values.includes('Bread') ? { stopReason: 'refusal' } : {};
      });
      expect(await runOn(data, provider, 0, { catalogFor: () => current })).toBe('done');
      expect(provider.asked).toEqual([['Cake'], ['Tea'], ['Bread'], ['Wine']]);
      expect(await strikeRows(data)).toEqual(struck(['Bread', 'Cake'], 0));
    });

    it('a dropped first canary is no paid progress and no keep: the second refused by the cap strikes the first string of the call, never keeps it', async () => {
      const texts = ['Cake', 'Tea', LONG_A];
      const data = await setup(named(texts));
      const whole = batchEstimate(texts);
      const cap = whole.plus(aloneEstimate('Tea')).plus('0.000001');
      const provider = translator((asked) => {
        const values = Object.values(asked);
        if (values.length > 1) {
          return { stopReason: 'refusal', usage: billed(whole) };
        }
        // Tea, the first canary, comes back with nothing translated: no evidence, nothing kept.
        return { text: JSON.stringify({ translations: {} }), usage: tiny };
      });
      const logs: string[] = [];
      expect(
        await runOn(data, provider, 0, {
          maxUsd: cap.toString(),
          pickCanary: pickFirst(['Tea']),
          log: (line) => logs.push(line),
        }),
      ).toBe('done');
      expect(provider.asked).toEqual([texts, ['Tea']]);
      expect(await listedPairs(data)).toEqual([]);
      expect(progressLogs(logs)).toEqual([]);
      expect(stallStrikes(logs)).toEqual([expect.stringContaining(contentHash('Cake'))]);
      expect(await strikeRows(data)).toEqual(struck(['Cake'], 0));
    });

    it('a fresh string above the whole cap is no canary: it is skipped, so no room is kept for it beside a single', async () => {
      const huge = 'Huge '.repeat(600).trim();
      const data = await setup([itemFor('a', 'Cake', ''), itemFor('b', 'Wine', huge)]);
      // The merchant's own text for Wine: Cake and the huge description are all that is missing.
      await data.translations.override(data.owner, 'de', contentHash('Wine'), 'Wein', NOW);
      expect(aloneEstimate(huge).greaterThan('0.005')).toBe(true);
      const provider = translator(() => ({ usage: tiny }));
      expect(await runOn(data, provider, 0, { maxUsd: '0.005' })).toBe('done');
      expect(provider.asked).toEqual([['Cake']]);
      expect(
        await data.translations.lookup(data.owner, 'de', [contentHash('Cake'), contentHash(huge)]),
      ).toEqual(new Map([[contentHash('Cake'), 'DE Cake']]));
    });

    it('the probes are ordered by their length as sent, numbers masked, not as written', async () => {
      const numbered = 'Gift box 1 with 2 teas';
      const worded = 'Tomato and basil soups!';
      expect(tooNumberHeavy(numbered)).toBe(false);
      expect(numbered.length).toBeLessThan(worded.length);
      expect(maskNumbers(numbered, 0).text.length).toBeGreaterThan(worded.length);
      const data = await setup(named(['Cake', numbered, worded]));
      await translatedBefore(data, [numbered, worded]);
      const provider = failing(['Cake']);
      expect(await runOn(data, provider, 0)).toBe('done');
      // The probe is sent masked, as every string is.
      expect(provider.asked).toEqual([['Cake'], [maskNumbers(numbered, 0).text]]);
    });

    it('fresh canaries are picked among those that fit what is left: the seed pointing at one above it picks another (M23)', async () => {
      const texts = ['Cake', 'Tea', LONG_A];
      const data = await setup(named(texts));
      const whole = batchEstimate(texts);
      // Billed in full, the batch leaves Tea's room (the cheapest canary), not LONG_A's.
      const cap = whole.plus(aloneEstimate('Tea')).plus('0.000001');
      expect(aloneEstimate(LONG_A).greaterThan(aloneEstimate('Tea').plus('0.000001'))).toBe(true);
      const provider = translator((asked) =>
        Object.values(asked).includes('Cake')
          ? { stopReason: 'refusal', usage: billed(whole) }
          : { usage: tiny },
      );
      expect(
        await runOn(data, provider, 0, {
          maxUsd: cap.toString(),
          pickCanary: pickFirst([LONG_A, 'Tea']),
        }),
      ).toBe('done');
      expect(provider.asked.slice(0, 2)).toEqual([texts, ['Tea']]);
      expect(await data.translations.lookup(data.owner, 'de', [contentHash('Tea')])).toEqual(
        new Map([[contentHash('Tea'), 'DE Tea']]),
      );
    });

    it('a witness above what is left of the cap is passed over for a shorter probe that fits (M24)', async () => {
      const data = await setup(named(['Cake', 'Soup', LONG_A, 'Tea']));
      await translatedBefore(data, [LONG_A, 'Tea']);
      const pair = batchEstimate(['Cake', 'Soup']);
      // The pair billed in full leaves LONG_A's room exactly: the probe LONG_A answers (the
      // witness), and after Cake's refusal it no longer fits, while Tea does.
      const cap = pair.plus(aloneEstimate(LONG_A));
      const provider = translator((asked) => {
        const values = Object.values(asked);
        if (!values.includes('Cake')) {
          return { usage: tiny };
        }
        return { stopReason: 'refusal', usage: values.length > 1 ? billed(pair) : tiny };
      });
      expect(await runOn(data, provider, 0, { maxUsd: cap.toString() })).toBe('done');
      expect(provider.asked).toEqual([['Cake', 'Soup'], [LONG_A], ['Cake'], ['Tea'], ['Soup']]);
      expect(await strikeRows(data)).toEqual(struck(['Cake'], 0));
      expect(await listedPairs(data)).toEqual(
        [
          [`DE ${LONG_A}`, false],
          ['DE Soup', false],
          ['DE Tea', false],
        ].sort(),
      );
    });
  });
});

describe('translation strikes are cleaned up with what they belong to (5.8)', () => {
  async function struckStore() {
    const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
    await data.translations.enqueue(data.owner, 'de', NOW);
    const job = await data.translations.claim(HOLDER, NOW);
    if (job === undefined) {
      throw new Error('no job');
    }
    await data.translations.strike(job, HOLDER, ['a', 'b'], NOW);
    await data.seeded.db.query(
      `insert into translation_strikes (owner, lang, content_hash, last_strike_at)
       values ($1, 'fr', 'a', 0)`,
      [data.owner],
    );
    const hashes = async () =>
      (
        await data.seeded.db.query<{ lang: string; content_hash: string; owner: string }>(
          'select owner, lang, content_hash from translation_strikes order by lang, content_hash',
        )
      ).map((row) => `${row.owner === data.owner ? '' : 'moved:'}${row.lang}:${row.content_hash}`);
    return { ...data, job, hashes };
  }

  it('a stored translation or kept source text drops its strike, only in its language', async () => {
    const data = await struckStore();
    await data.translations.put(data.job, HOLDER, new Map([['a', 'Suppe']]), NOW);
    expect(await data.hashes()).toEqual(['de:b', 'fr:a']);
    await data.translations.put(data.job, HOLDER, new Map([['b', 'Tea']]), NOW, new Set(['b']));
    expect(await data.hashes()).toEqual(['fr:a']);
  });

  it("the merchant's own text, set or cleared, drops the strike, only in its language (F5)", async () => {
    const data = await struckStore();
    await data.translations.override(data.owner, 'de', 'a', 'Suppe', NOW);
    expect(await data.hashes()).toEqual(['de:b', 'fr:a']);
    await data.translations.override(data.owner, 'de', 'b', null, NOW);
    expect(await data.hashes()).toEqual(['fr:a']);
    expect(await data.translations.lookup(data.owner, 'de', ['a', 'b'])).toEqual(
      new Map([['a', 'Suppe']]),
    );
  });

  it('a changed source text (its hash no longer referenced) or a dropped language prunes its strikes', async () => {
    const data = await struckStore();
    await data.translations.prune(data.owner, ['de', 'fr'], ['a']);
    expect(await data.hashes()).toEqual(['de:a', 'fr:a']);
    await data.translations.prune(data.owner, ['de'], ['a']);
    expect(await data.hashes()).toEqual(['de:a']);
  });

  it('a deleted store takes its strikes along; a moved one carries them', async () => {
    const moving = await struckStore();
    const moved = syntheticStore().owner;
    expect(await moving.seeded.directory.moveStore(moving.owner, moved, NOW, undefined)).toEqual({
      ok: true,
    });
    expect(await moving.hashes()).toEqual(['moved:de:a', 'moved:de:b', 'moved:fr:a']);
    const deleted = await struckStore();
    await deleted.seeded.db.transaction((tx) => deleteStoreRows(tx, deleted.owner));
    expect(await deleted.hashes()).toEqual([]);
  });

  it('migration 0018 adds the strikes table right after 0017, last', () => {
    const ids = MIGRATIONS.map((entry) => entry.id);
    expect(ids[ids.indexOf('0017_translation_kept_source') + 1]).toBe('0018_translation_strikes');
    expect(ids.at(-1)).toBe('0018_translation_strikes');
  });

  it('a strike row is its time in unix seconds, no counter (F3, F6)', async () => {
    const data = await struckStore();
    const columns = await data.seeded.db.query<{ column_name: string; data_type: string }>(
      `select column_name, data_type from information_schema.columns
       where table_name = 'translation_strikes' order by ordinal_position`,
    );
    expect(columns).toEqual([
      { column_name: 'owner', data_type: 'text' },
      { column_name: 'lang', data_type: 'text' },
      { column_name: 'content_hash', data_type: 'text' },
      { column_name: 'last_strike_at', data_type: 'bigint' },
      { column_name: 'failed_alone', data_type: 'boolean' },
    ]);
  });
});

describe('one gate for every keep that depends on the model (5.8, confirming review F1-F6)', () => {
  /** Every answer cut at its token cap, as an outage answering `length` would. */
  const cutOutage = () => ({ stopReason: 'length' as const });

  it('an outage that cuts every answer keeps nothing over several runs, whatever the cap, and the strings are translated once the provider is back (F1)', async () => {
    for (const maxUsd of ['0.5', '0.005']) {
      const data = await setup([
        itemFor('a', 'Soup', ''),
        itemFor('b', 'Tea', ''),
        itemFor('c', 'Cake', ''),
      ]);
      let down = true;
      const provider = translator(() => (down ? cutOutage() : {}));
      const logs: string[] = [];
      const log = (line: string) => logs.push(line);
      for (const day of [0, 1, 2, 3]) {
        await runOn(data, provider, day, { maxUsd, log });
        expect(await data.translations.listing(data.owner, 'de'), `${maxUsd} day ${day}`).toEqual(
          [],
        );
      }
      expect(provider.asked.length, maxUsd).toBeGreaterThan(0);
      expect(
        logs.filter((line) => line.includes('kept in its source language')),
        maxUsd,
      ).toEqual([]);
      down = false;
      // A tight cap translates one string a run beside its canary's room: three runs at most.
      for (const day of [4, 5, 6]) {
        await runOn(data, provider, day, { maxUsd });
      }
      expect(await listedPairs(data), maxUsd).toEqual([
        ['DE Cake', false],
        ['DE Soup', false],
        ['DE Tea', false],
      ]);
      expect(await strikeRows(data), maxUsd).toEqual([]);
    }
  });

  it('the keeps that need no canary: a never-sent string at once, an answer that changed a number only 20 hours on (beside another numbered string intact, F1), a string above the whole cap never (N2), and under a cut outage only the never-sent one', async () => {
    const huge = `${'Long '.repeat(203)}Pie`;
    const neverSent = 'Box ⟦7⟧';
    // The string above the cap first, so a run that fails after it has asked it.
    const items = [
      itemFor('h', huge, ''),
      itemFor('a', 'Soup 5', ''),
      itemFor('b', 'Tea', ''),
      itemFor('c', neverSent, ''),
      itemFor('e', '2 eggs', ''),
    ];
    expect(aloneEstimate(huge).greaterThan('0.005')).toBe(true);
    // A working model that changes Soup's number.
    const working = await setup(items);
    const changing = translator((asked) => ({
      text: JSON.stringify({
        translations: Object.fromEntries(
          Object.entries(asked).map(([id, value]) => [
            id,
            value.startsWith('Soup') ? 'Suppe 6' : `DE ${value}`,
          ]),
        ),
      }),
    }));
    const logs: string[] = [];
    expect(
      await runOn(working, changing, 0, { maxUsd: '0.005', log: (line) => logs.push(line) }),
    ).toBe('done');
    expect(await listedPairs(working)).toEqual([
      [neverSent, true],
      ['DE 2 eggs', false],
      ['DE Tea', false],
    ]);
    expect(await strikeRows(working)).toEqual([[contentHash('Soup 5'), 0]]);
    expect(logs.filter((line) => line.includes("above the run's cap"))).toHaveLength(1);
    expect(
      await runOn(working, changing, 1, { maxUsd: '0.005', log: (line) => logs.push(line) }),
    ).toBe('done');
    expect(await listedPairs(working)).toEqual([
      [neverSent, true],
      ['DE 2 eggs', false],
      ['DE Tea', false],
      ['Soup 5', true],
    ]);
    expect(await strikeRows(working)).toEqual([]);
    // A cut outage: only the never-sent one is kept, nothing the model was asked.
    const outage = await setup(items);
    const cutting = translator(cutOutage);
    await runOn(outage, cutting, 0, { maxUsd: '0.005' });
    expect(await listedPairs(outage)).toEqual([[neverSent, true]]);
  });

  it('a strike renewal that moves no row is not logged (F6)', async () => {
    const WINE = 'Red wine from the hills, aged in oak barrels for two full years before bottling';
    const data = await setup([itemFor('a', 'Cake', ''), itemFor('b', 'Wine', WINE)]);
    await data.seeded.db.query(
      `insert into translations (owner, lang, content_hash, text, created_at)
       values ($1, 'de', $2, $3, $4)`,
      [data.owner, contentHash(WINE), `DE ${WINE}`, NOW],
    );
    await data.translations.override(data.owner, 'de', contentHash('Wine'), 'Wein', NOW);
    await strikeAgo(data, 'Cake', DAY_SECS);
    // Cake alone never fits the cap beside Wine's room: the progress rule renews its strike.
    const cap = aloneEstimate('Cake').plus(aloneEstimate(WINE)).minus('0.00001').toString();
    const provider = translator();
    for (const gone of [false, true]) {
      // With `gone`, the strike row is deleted after the run read it, before the renewal.
      const strikes = data.translations.strikes.bind(data.translations);
      data.translations.strikes = async (owner, lang) => {
        const read = await strikes(owner, lang);
        if (gone) {
          await data.seeded.db.query('delete from translation_strikes');
        }
        return read;
      };
      const logs: string[] = [];
      const day = gone ? 2 : 1;
      expect(
        await runOn(data, provider, day, { maxUsd: cap, log: (line) => logs.push(line) }),
      ).toBe('done');
      data.translations.strikes = strikes;
      expect(provider.asked, `${gone}`).toEqual([]);
      expect(
        logs.filter((line) => line.includes(STALL_RENEWED_LOG)),
        `${gone}`,
      ).toHaveLength(gone ? 0 : 1);
      expect(await strikeRows(data), `${gone}`).toEqual(
        gone ? [] : [[contentHash('Cake'), DAY_SECS]],
      );
    }
  });
});

describe('strikes that show no failure, a lone string with no canary, and a failed top-level call (confirming review F1-F3, N1)', () => {
  const HOUR = 3_600;
  /** A machine translation of `text` stored before the run: a probe. */
  const probeOf = async (data: Setup, text: string) =>
    data.seeded.db.query(
      `insert into translations (owner, lang, content_hash, text, created_at)
       values ($1, 'de', $2, $3, $4)`,
      [data.owner, contentHash(text), `DE ${text}`, NOW],
    );
  const refusing = (bad: string) =>
    translator((asked) => (Object.values(asked).includes(bad) ? { stopReason: 'refusal' } : {}));

  it('a progress-rule strike followed by one blip is not kept: the strike becomes its own failure, moved to now, and a working model translates it 20 hours on (F2)', async () => {
    const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
    await probeOf(data, 'Tea');
    await strikeAgo(data, 'Soup', DAY_SECS, 'de', false);
    const logs: string[] = [];
    expect(await runOn(data, refusing('Soup'), 0, { log: (line) => logs.push(line) })).toBe('done');
    expect(await listedPairs(data)).toEqual([['DE Tea', false]]);
    expect(await strikeRows(data)).toEqual([[contentHash('Soup'), 0]]);
    expect(await strikeFlags(data)).toEqual([[contentHash('Soup'), true]]);
    expect(logs.filter((line) => line.includes(STRUCK_LOG))).toHaveLength(1);
    expect(logs.filter((line) => line.includes('kept in its source language'))).toEqual([]);
    const working = translator();
    expect(await runAt(data, working, NOW + 20 * HOUR)).toBe('done');
    expect(working.asked).toEqual([['Soup']]);
    expect(await listedPairs(data)).toEqual([
      ['DE Soup', false],
      ['DE Tea', false],
    ]);
  });

  it('a lease stolen while the canary after a failed answer runs: the canary answers, yet the string struck by its own failure a day ago is not kept, and its strike stays as it was (F3)', async () => {
    const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
    await probeOf(data, 'Tea');
    await strikeAgo(data, 'Soup', DAY_SECS);
    const provider = translator(async (asked) => {
      if (Object.values(asked).includes('Soup')) {
        return { stopReason: 'refusal' };
      }
      await data.seeded.db.query("update translation_jobs set lease_holder = 'thief'");
      await new Promise((resolve) => setTimeout(resolve, 60));
      return {};
    });
    const logs: string[] = [];
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider, { renewMs: 10, log: (line) => logs.push(line) }).tick();
    expect(provider.asked).toEqual([['Soup'], ['Tea']]);
    expect(await listedPairs(data)).toEqual([['DE Tea', false]]);
    expect(await strikeRows(data)).toEqual([[contentHash('Soup'), -DAY_SECS]]);
    expect(await strikeFlags(data)).toEqual([[contentHash('Soup'), true]]);
    expect(logs.filter((line) => line.includes('kept in its source language'))).toEqual([]);
    expect(logs.filter((line) => line.includes(STRUCK_LOG))).toEqual([]);
    expect(await data.job()).toMatchObject({ status: 'running', lease_holder: 'thief' });
  });

  it('the upgraded strike is kept on a second failed answer 20 hours after the first, not before (F2)', async () => {
    const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
    await probeOf(data, 'Tea');
    await strikeAgo(data, 'Soup', DAY_SECS, 'de', false);
    const provider = refusing('Soup');
    expect(await runOn(data, provider, 0)).toBe('done');
    expect(await runAt(data, provider, NOW + 19 * HOUR)).toBe('done');
    expect(provider.asked).toEqual([['Soup'], ['Tea']]);
    expect(await runAt(data, provider, NOW + 20 * HOUR)).toBe('done');
    expect(provider.asked).toEqual([['Soup'], ['Tea'], ['Soup'], ['Tea']]);
    expect(await listedPairs(data)).toEqual([
      ['DE Tea', false],
      ['Soup', true],
    ]);
  });

  it('a changed number on a progress-rule strike is not kept: the strike becomes its own failure, moved to now (F1, F2)', async () => {
    const data = await setup([itemFor('a', '5 oz tea', ''), itemFor('e', '2 eggs', '')]);
    await strikeAgo(data, '5 oz tea', DAY_SECS, 'de', false);
    // The model changes the number of 5 oz tea only; 2 eggs comes back intact.
    const provider = translator((asked) => ({
      text: JSON.stringify({
        translations: Object.fromEntries(
          Object.entries(asked).map(([id, value]) => [
            id,
            value.includes('tea') ? '6 oz Tee' : `DE ${value}`,
          ]),
        ),
      }),
    }));
    expect(await runOn(data, provider, 0)).toBe('done');
    expect(await listedPairs(data)).toEqual([['DE 2 eggs', false]]);
    expect(await strikeRows(data)).toEqual([[contentHash('5 oz tea'), 0]]);
    expect(await strikeFlags(data)).toEqual([[contentHash('5 oz tea'), true]]);
    expect(await runOn(data, provider, 1)).toBe('done');
    expect(await listedPairs(data)).toEqual([
      ['5 oz tea', true],
      ['DE 2 eggs', false],
    ]);
  });

  it('a clock that steps back during the call never keeps a string whose own failure is less than 20 hours before the judgement (F2)', async () => {
    for (const kind of ['refused', 'changed'] as const) {
      const text = kind === 'refused' ? 'Soup' : '5 oz tea';
      const data = await setup([itemFor('a', text, ''), itemFor('b', 'Tea', '')]);
      await probeOf(data, 'Tea');
      await strikeAgo(data, text, 20 * HOUR);
      let clock = NOW;
      const provider = translator((asked) => {
        const values = Object.values(asked);
        if (values.includes('Tea')) {
          return {};
        }
        clock = NOW - HOUR;
        return kind === 'refused'
          ? { stopReason: 'refusal' }
          : {
              text: JSON.stringify({
                translations: Object.fromEntries(Object.keys(asked).map((id) => [id, '6 oz'])),
              }),
            };
      });
      await data.runner(provider, { now: () => clock }).enqueueFor(data.owner);
      await data.runner(provider, { now: () => clock }).tick();
      expect(await listedPairs(data), kind).toEqual([['DE Tea', false]]);
      expect(await strikeRows(data), kind).toEqual([[contentHash(text), -20 * HOUR]]);
    }
  });

  it('a lone always-cut string with no canary costs about 2 calls once every 20 hours, not every run (F3)', async () => {
    const data = await setup([itemFor('a', 'Soup', '')]);
    const provider = translator(() => ({ stopReason: 'length' }));
    const logs: string[] = [];
    const callsAt: number[] = [];
    for (const hours of [0, 1, 19, 20, 21, 39, 40]) {
      const before = provider.asked.length;
      await runAt(data, provider, NOW + hours * HOUR, { log: (line) => logs.push(line) });
      callsAt.push(provider.asked.length - before);
    }
    expect(callsAt).toEqual([2, 0, 0, 2, 0, 0, 2]);
    expect(await listedPairs(data)).toEqual([]);
    expect(await strikeRows(data)).toEqual([[contentHash('Soup'), 40 * HOUR]]);
    expect(await strikeFlags(data)).toEqual([[contentHash('Soup'), false]]);
    const unchecked = 'nothing could check its answer, asked again in 20 hours';
    expect(logs.filter((line) => line.includes(`struck: ${unchecked}`))).toEqual([
      expect.stringContaining(contentHash('Soup')),
    ]);
    expect(logs.filter((line) => line.includes(`strike renewed: ${unchecked}`))).toHaveLength(2);
    // A canary once there is one: the string is judged on the evidence after it.
    const data2 = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
    await probeOf(data2, 'Tea');
    const cutting = translator((asked) =>
      Object.values(asked).includes('Soup') ? { stopReason: 'length' } : {},
    );
    expect(await runOn(data2, cutting, 0)).toBe('done');
    expect(await strikeFlags(data2)).toEqual([[contentHash('Soup'), true]]);
  });

  describe('a call that comes back after the lease was found lost judges nothing (F3)', () => {
    // The renewals during the call find the lease gone while the row still names this holder, so
    // a strike would not be fenced out by the store: only the runner's own checks stop it.
    const NO_USABLE = 'no usable answer this run: the provider or model looks unavailable';
    const loseLeaseAfter = (data: Setup, lost: () => boolean) => {
      const original = data.translations.renew.bind(data.translations);
      data.translations.renew = async (job, holder, now, onHeld) =>
        onHeld !== undefined && lost() ? false : original(job, holder, now, onHeld);
      return () => {
        data.translations.renew = original;
      };
    };

    it('a lone string with no canary, refused: no strike and no outage logged', async () => {
      const data = await setup([itemFor('a', 'Soup', '')]);
      let calls = 0;
      const provider = translator(async () => {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 60));
        return { stopReason: 'refusal' };
      });
      const logs: string[] = [];
      await data.runner(provider).enqueueFor(data.owner);
      const restore = loseLeaseAfter(data, () => calls > 0);
      await data.runner(provider, { renewMs: 10, log: (line) => logs.push(line) }).tick();
      restore();
      expect(provider.asked).toEqual([['Soup']]);
      expect(await strikeRows(data)).toEqual([]);
      expect(logs.filter((line) => line.includes(NO_USABLE))).toEqual([]);
      expect(logs.filter((line) => line.includes(UNCHECKED_LOG))).toEqual([]);
      expect(await data.job()).toMatchObject({ status: 'running', lease_holder: HOLDER });
    });

    it('a lone string with no canary, cut, whose retry comes back cut after the loss: no strike and no outage logged', async () => {
      const data = await setup([itemFor('a', 'Soup', '')]);
      let calls = 0;
      const provider = translator(async () => {
        calls += 1;
        if (calls > 1) {
          await new Promise((resolve) => setTimeout(resolve, 60));
        }
        return { stopReason: 'max_tokens' };
      });
      const logs: string[] = [];
      await data.runner(provider).enqueueFor(data.owner);
      const restore = loseLeaseAfter(data, () => calls > 1);
      await data.runner(provider, { renewMs: 10, log: (line) => logs.push(line) }).tick();
      restore();
      expect(provider.asked).toEqual([['Soup'], ['Soup']]);
      expect(await strikeRows(data)).toEqual([]);
      expect(logs.filter((line) => line.includes(NO_USABLE))).toEqual([]);
      expect(logs.filter((line) => line.includes(UNCHECKED_LOG))).toEqual([]);
      expect(await data.job()).toMatchObject({ status: 'running', lease_holder: HOLDER });
    });

    it('a canary that comes back unusable after the loss, with no second canary: no strike, no renewal and no outage logged', async () => {
      // Soup was struck by its own failure a day ago; Tea is fresh. Whichever is asked first is
      // refused, the other is its only canary, and it comes back refused after the loss.
      const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
      await strikeAgo(data, 'Soup', DAY_SECS);
      let calls = 0;
      const provider = translator(async () => {
        calls += 1;
        if (calls > 1) {
          await new Promise((resolve) => setTimeout(resolve, 60));
        }
        return { stopReason: 'refusal' };
      });
      const logs: string[] = [];
      await data.runner(provider).enqueueFor(data.owner);
      const restore = loseLeaseAfter(data, () => calls > 1);
      await data.runner(provider, { renewMs: 10, log: (line) => logs.push(line) }).tick();
      restore();
      expect([...provider.asked].sort()).toEqual([['Soup'], ['Tea']]);
      expect(await strikeRows(data)).toEqual([[contentHash('Soup'), -DAY_SECS]]);
      expect(await strikeFlags(data)).toEqual([[contentHash('Soup'), true]]);
      expect(logs.filter((line) => line.includes(NO_USABLE))).toEqual([]);
      expect(logs.filter((line) => line.includes(UNCHECKED_LOG))).toEqual([]);
      expect(logs.filter((line) => line.includes('asked again in 20 hours'))).toEqual([]);
      expect(await data.job()).toMatchObject({ status: 'running', lease_holder: HOLDER });
    });

    it('a cut retry the budget refuses while the lease is found lost holds nothing back', async () => {
      // The cut call is paid; the reservation of its retry is refused while the renewals find the
      // lease gone, so the run stalls at the retry with a lost lease.
      const data = await setup([itemFor('a', 'Soup', '')]);
      const provider = translator(() => ({ stopReason: 'max_tokens' }));
      let reserves = 0;
      const original = data.jobs.reserve.bind(data.jobs);
      data.jobs.reserve = async (attempt, amount, leaseUntil, now) => {
        reserves += 1;
        if (reserves < 2) {
          return original(attempt, amount, leaseUntil, now);
        }
        await new Promise((resolve) => setTimeout(resolve, 60));
        return false;
      };
      const logs: string[] = [];
      await data.runner(provider).enqueueFor(data.owner);
      const restore = loseLeaseAfter(data, () => reserves > 1);
      await data.runner(provider, { renewMs: 10, log: (line) => logs.push(line) }).tick();
      restore();
      data.jobs.reserve = original;
      expect(provider.asked).toEqual([['Soup']]);
      expect(reserves).toBe(2);
      expect(await strikeRows(data)).toEqual([]);
      expect(logs.filter((line) => line.includes(UNCHECKED_LOG))).toEqual([]);
      expect(await data.job()).toMatchObject({ status: 'running', lease_holder: HOLDER });
    });

    // The second direct renew (the retry's, after the paid cut call) finds the lease gone: the
    // timer renews then return false while it waits, and it then still returns true.
    const loseLeaseOnRetryRenew = (data: Setup) => {
      const original = data.translations.renew.bind(data.translations);
      const seen = { direct: 0 };
      let lostNow = false;
      data.translations.renew = async (job, holder, now, onHeld) => {
        if (onHeld !== undefined) {
          return lostNow ? false : original(job, holder, now, onHeld);
        }
        seen.direct += 1;
        if (seen.direct === 2) {
          lostNow = true;
          await new Promise((resolve) => setTimeout(resolve, 60));
        }
        return original(job, holder, now, onHeld);
      };
      return {
        seen,
        restore: () => {
          data.translations.renew = original;
        },
      };
    };

    it('a full-answer retry above the whole cap, the lease found lost while it renews: never sent, no strike and no outage logged', async () => {
      // Soup's first call is cut for almost nothing; its retry is above the 0.005 cap, so it is
      // never sent and no post-call check runs: the lease is found lost during its renew.
      const tiny = { inputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1 };
      const data = await setup([itemFor('a', 'Soup', '')]);
      const provider = translator(() => ({ stopReason: 'max_tokens', usage: tiny }));
      const logs: string[] = [];
      await data.runner(provider).enqueueFor(data.owner);
      const { seen, restore } = loseLeaseOnRetryRenew(data);
      await data
        .runner(provider, { maxUsd: '0.005', renewMs: 10, log: (line) => logs.push(line) })
        .tick();
      restore();
      expect(seen.direct).toBe(2);
      expect(provider.asked).toEqual([['Soup']]);
      expect(await strikeRows(data)).toEqual([]);
      expect(logs.filter((line) => line.includes(UNCHECKED_LOG))).toEqual([]);
      expect(logs.filter((line) => line.includes(NO_USABLE))).toEqual([]);
      expect(await data.job()).toMatchObject({ status: 'running', lease_holder: HOLDER });
    });

    it('a cut call billed past the whole cap, the lease found lost while its retry renews: the stall holds nothing back', async () => {
      // Soup's cut call is billed 0.01, past the 0.005 cap: its retry stalls at the cap with no
      // call, after the renew that finds the lease gone.
      const over = {
        inputTokens: 10_000,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
      };
      const data = await setup([itemFor('a', 'Soup', '')]);
      const provider = translator(() => ({ stopReason: 'max_tokens', usage: over }));
      const logs: string[] = [];
      await data.runner(provider).enqueueFor(data.owner);
      const { seen, restore } = loseLeaseOnRetryRenew(data);
      await data
        .runner(provider, { maxUsd: '0.005', renewMs: 10, log: (line) => logs.push(line) })
        .tick();
      restore();
      expect(seen.direct).toBe(2);
      expect(provider.asked).toEqual([['Soup']]);
      expect(await strikeRows(data)).toEqual([]);
      expect(logs.filter((line) => line.includes('struck'))).toEqual([]);
      expect(await data.job()).toMatchObject({ status: 'running', lease_holder: HOLDER });
    });

    it('a call that fits, the lease found lost while its reservation is granted: never sent, the reservation released at no cost', async () => {
      // The reservation is granted, but the renewals find the lease gone while it is made: the
      // call is never sent and its reservation is settled to nothing, not left for the sweep.
      const data = await setup([itemFor('a', 'Soup', '')]);
      const provider = translator();
      const logs: string[] = [];
      await data.runner(provider).enqueueFor(data.owner);
      let reserving = false;
      const original = data.jobs.reserve.bind(data.jobs);
      data.jobs.reserve = async (attempt, amount, leaseUntil, now) => {
        reserving = true;
        await new Promise((resolve) => setTimeout(resolve, 60));
        return original(attempt, amount, leaseUntil, now);
      };
      const restore = loseLeaseAfter(data, () => reserving);
      await data.runner(provider, { renewMs: 10, log: (line) => logs.push(line) }).tick();
      restore();
      data.jobs.reserve = original;
      expect(reserving).toBe(true);
      expect(provider.asked).toEqual([]);
      expect(await data.seeded.db.query('select job_id from job_reservations')).toEqual([]);
      expect(await data.jobs.used(data.owner, NOW)).toEqual({ spent: '0', reserved: '0' });
      expect(await strikeRows(data)).toEqual([]);
      expect(logs).toEqual([]);
      expect(await data.job()).toMatchObject({ status: 'running', lease_holder: HOLDER });
    });

    it('a stall at the cap, the lease found lost while the never-sent strings are stored: the stall holds nothing back', async () => {
      // The cut call is billed 0.0035 of a 0.005 cap, so neither half fits and the run stalls at
      // the cap with no paid progress; the never-sent Box is stored first, and the renewals find
      // the lease gone while it is. Only the hold-back's own lease check stops the strike.
      const usage = {
        inputTokens: 3_500,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
      };
      const data = await setup([
        itemFor('n', 'Box \u27e67\u27e7', ''),
        itemFor('a', 'Soup', ''),
        itemFor('b', 'Tea', ''),
      ]);
      const provider = translator(() => ({ stopReason: 'max_tokens', usage }));
      const logs: string[] = [];
      await data.runner(provider).enqueueFor(data.owner);
      let storing = false;
      const original = data.translations.put.bind(data.translations);
      data.translations.put = async (...args) => {
        storing = true;
        await new Promise((resolve) => setTimeout(resolve, 60));
        return original(...args);
      };
      const restore = loseLeaseAfter(data, () => storing);
      await data
        .runner(provider, { maxUsd: '0.005', renewMs: 10, log: (line) => logs.push(line) })
        .tick();
      restore();
      data.translations.put = original;
      expect(storing).toBe(true);
      expect(provider.asked).toEqual([SOUP_TEA]);
      expect(await strikeRows(data)).toEqual([]);
      expect(logs.filter((line) => line.includes('struck'))).toEqual([]);
      expect(await data.job()).toMatchObject({ status: 'running', lease_holder: HOLDER });
    });
  });

  it('a lease lost before a lone string with no canary is held back writes no strike (F3)', async () => {
    const data = await setup([itemFor('a', 'Soup', '')]);
    const provider = translator(async () => {
      await data.seeded.db.query("update translation_jobs set lease_holder = 'another'");
      return { stopReason: 'refusal' };
    });
    const logs: string[] = [];
    await runOn(data, provider, 0, { log: (line) => logs.push(line) });
    expect(await strikeRows(data)).toEqual([]);
    expect(logs.filter((line) => line.includes('nothing could check its answer'))).toEqual([]);
  });

  it('a string whose estimate alone is exactly the whole cap is asked, not skipped (N2)', async () => {
    const data = await setup([itemFor('a', 'Cake', '')]);
    const provider = translator();
    const maxUsd = aloneEstimate('Cake').toString();
    expect(await runOn(data, provider, 0, { maxUsd })).toBe('done');
    expect(provider.asked).toEqual([['Cake']]);
    expect(await listedPairs(data)).toEqual([['DE Cake', false]]);
  });

  it('a string whose number changed is not asked again in the same batch as a canary (F1)', async () => {
    const tiny = { inputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1 };
    const data = await setup([itemFor('a', '5 oz tea', ''), itemFor('b', 'Soup', '')]);
    // The pair beside its canary's room does not fit: it is halved before any call. 5 oz tea
    // (beside Soup's room) changes its number; Soup alone is refused, and nothing is left to
    // check it against.
    const maxUsd = aloneEstimate('5 oz tea').plus(aloneEstimate('Soup')).plus('0.0000001');
    const provider = translator((asked) => {
      const values = Object.values(asked);
      if (values.includes('Soup')) {
        return { stopReason: 'refusal', usage: tiny };
      }
      return {
        usage: tiny,
        text: JSON.stringify({
          translations: Object.fromEntries(Object.keys(asked).map((id) => [id, '6 oz Tee'])),
        }),
      };
    });
    expect(
      await runOn(data, provider, 0, {
        maxUsd: maxUsd.toString(),
        pickCanary: pickFirst(['5 oz tea']),
      }),
    ).toBe('failed');
    expect(provider.asked).toEqual([['\u27e61:5\u27e7 oz tea'], ['Soup']]);
    expect(await strikeFlags(data)).toEqual(
      [
        [contentHash('5 oz tea'), true],
        [contentHash('Soup'), false],
      ].sort(),
    );
  });

  it('a changed number struck in one half is no paid progress: with a never-sent string recorded, the half after it stalled at the cap is struck (F1)', async () => {
    const heavy = '1 2 3 4 5 6 7 8 9 10 11 12';
    expect(tooNumberHeavy(heavy)).toBe(true);
    const data = await setup([
      itemFor('h', heavy, ''),
      itemFor('a', '5 oz tea', ''),
      itemFor('b', 'Soup', ''),
    ]);
    const soup = aloneEstimate('Soup');
    const maxUsd = aloneEstimate('5 oz tea').plus(soup).plus('0.0000001');
    // 5 oz tea, asked beside Soup's room, changes its number and is billed so that Soup no longer
    // fits what is left.
    const billedTokens = tokensOf(aloneEstimate('5 oz tea').plus(soup.div(2)));
    const provider = translator((asked) => ({
      usage: {
        inputTokens: billedTokens,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
      },
      text: JSON.stringify({
        translations: Object.fromEntries(Object.keys(asked).map((id) => [id, '6 oz Tee'])),
      }),
    }));
    const logs: string[] = [];
    expect(
      await runOn(data, provider, 0, { maxUsd: maxUsd.toString(), log: (line) => logs.push(line) }),
    ).toBe('done');
    expect(provider.asked).toEqual([['\u27e61:5\u27e7 oz tea']]);
    expect(await listedPairs(data)).toEqual([[heavy, true]]);
    expect(await strikeFlags(data)).toEqual(
      [
        [contentHash('5 oz tea'), true],
        [contentHash('Soup'), false],
      ].sort(),
    );
    expect(logs.filter((line) => line.includes(STALL_STRUCK_LOG))).toEqual([
      expect.stringContaining(contentHash('Soup')),
    ]);
  });

  it('an HTTP or provider error thrown by the top-level call still stores its never-sent strings, then fails the job (N1)', async () => {
    const neverSent = 'Box ⟦7⟧';
    const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', neverSent, '')]);
    const provider = translator(() => {
      throw new LlmError('LLM request failed with status 529', 529);
    });
    expect(await runOn(data, provider, 0)).toBe('failed');
    expect(provider.asked).toEqual([['Soup']]);
    expect(await listedPairs(data)).toEqual([[neverSent, true]]);
    expect(await strikeRows(data)).toEqual([]);
    // With the lease lost during the call, nothing is written.
    const lost = await setup([itemFor('a', 'Soup', ''), itemFor('b', neverSent, '')]);
    const stealing = translator(async () => {
      await lost.seeded.db.query("update translation_jobs set lease_holder = 'another'");
      throw new LlmError('LLM request failed with status 529', 529);
    });
    await runOn(lost, stealing, 0, { renewMs: 1 });
    expect(await listedPairs(lost)).toEqual([]);
  });
});

describe('failures with nothing to check against, and records kept past a throw (5.8, F2, F3, F5)', () => {
  it('two bad strings in a language with nothing translated: each run holds one back, so a string costs about 3 calls every 20 hours at most, not 3 calls a run (F2)', async () => {
    const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
    const provider = translator(() => ({ stopReason: 'refusal' }));
    const callsAt: number[] = [];
    const statuses: (string | undefined)[] = [];
    for (const hours of [0, 1, 2, 3, 21, 22]) {
      const before = provider.asked.length;
      statuses.push(await runAt(data, provider, NOW + hours * 3_600));
      callsAt.push(provider.asked.length - before);
    }
    // Hour 0: both, a canary each, Soup held back; hour 1: Tea alone, no canary left, held back;
    // then nothing to ask; at hour 21 Soup is due, Tea (struck at hour 1) its canary, Soup renewed;
    // at hour 22 Tea alone, Soup struck too recently to be its canary, Tea renewed.
    expect(callsAt).toEqual([3, 1, 0, 0, 2, 1]);
    expect(statuses).toEqual(['failed', 'failed', 'done', 'done', 'failed', 'failed']);
    expect(await listedPairs(data)).toEqual([]);
    expect(await strikeFlags(data)).toEqual(
      [
        [contentHash('Soup'), false],
        [contentHash('Tea'), false],
      ].sort(),
    );
  });

  it('a second canary that throws after the first canary changed its number still stores that strike, then fails the run (F3)', async () => {
    const data = await setup([
      itemFor('a', 'Soup', ''),
      itemFor('b', 'Tea', ''),
      itemFor('c', '5 oz tea', ''),
    ]);
    const provider = translator((asked) => {
      const values = Object.values(asked);
      if (values.length > 1) {
        return { stopReason: 'refusal' };
      }
      if (values[0] === 'Soup') {
        throw new LlmError('LLM request failed with status 529', 529);
      }
      return {
        text: JSON.stringify({
          translations: Object.fromEntries(Object.keys(asked).map((id) => [id, '6 oz Tee'])),
        }),
      };
    });
    expect(await runOn(data, provider, 0, { pickCanary: pickFirst(['5 oz tea', 'Soup']) })).toBe(
      'failed',
    );
    expect(provider.asked).toEqual([
      ['Soup', 'Tea', '\u27e61:5\u27e7 oz tea'],
      ['\u27e61:5\u27e7 oz tea'],
      ['Soup'],
    ]);
    expect(await strikeFlags(data)).toEqual([[contentHash('5 oz tea'), true]]);
  });

  it("a failure to store the never-sent strings after a throw is logged, and the job fails with the call's own error (F5)", async () => {
    const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Box \u27e67\u27e7', '')]);
    data.translations.put = async () => {
      throw new Error('database gone');
    };
    const provider = translator(() => {
      throw new LlmError('LLM request failed with status 529', 529);
    });
    const logs: string[] = [];
    expect(await runOn(data, provider, 0, { log: (line) => logs.push(line) })).toBe('failed');
    expect(
      logs.filter((line) => line.includes('storing never-sent strings failed: database gone')),
    ).toHaveLength(1);
    expect(
      logs.filter((line) => line.includes('failed: LLM request failed with status 529')),
    ).toHaveLength(1);
  });
});
