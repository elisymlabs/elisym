import type { CatalogItem } from '@elisym/askr';
import {
  LlmError,
  type LlmProvider,
  StoreCatalog,
  maskNumbers,
  tooNumberHeavy,
  type TurnRequest,
  type TurnResponse,
} from '@elisym/askr-agent';
import Decimal from 'decimal.js-light';
import { describe, expect, it, vi } from 'vitest';
import { JobBudget } from '../src/state/job-budget';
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
/** What the progress rule logs for the string it keeps (5.8). */
const PROGRESS_LOG = 'a fresh run could not translate it within its cap';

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
/** What the runner logs for a string kept after it came back unusable alone twice (5.8). */
const UNUSABLE_KEPT_LOG =
  'a string whose answer was not in the form asked for, asked alone twice, is kept in its source language';

/**
 * A canary picker that asks, in turn, each of `texts` alone (the last one from then on): the
 * index of that text in the unusable batch just asked, plus `size` times `wrap` (the runner takes
 * it modulo the batch's size).
 */
function canaryOf(
  provider: { asked: string[][] },
  texts: readonly string[],
  wrap = 0,
): (seed: string, size: number) => number {
  let picks = 0;
  return (_seed, size) => {
    const text = texts[Math.min(picks, texts.length - 1)] ?? '';
    picks += 1;
    return (provider.asked.at(-1) ?? []).indexOf(text) + size * wrap;
  };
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

  it('a string the model declined or did not answer as JSON, beside one it answered, is charged its price, asked alone twice, kept, the rest translated, and spend stops growing (F3)', async () => {
    const zero = { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
    for (const [name, answer, spent] of [
      ['declined', { stopReason: 'refusal' }, '0.0044'],
      ['filtered', { stopReason: 'content_filter' }, '0.0044'],
      ['not JSON', { text: 'Sorry, here you go: Suppe' }, '0.0044'],
      ['declined with no output tokens', { stopReason: 'refusal', usage: zero }, '0.0011'],
      ['empty with no usage at all', { text: '', usage: zero }, '0.0011'],
      [
        'not JSON with no output tokens',
        { text: 'Sorry', usage: { ...zero, inputTokens: 1_000 } },
        '0.0041',
      ],
    ] as const) {
      for (const bad of ['Soup', 'Tea']) {
        const label = `${name}, ${bad}`;
        const good = bad === 'Soup' ? 'Tea' : 'Soup';
        const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
        const provider = translator((asked) => (Object.values(asked).includes(bad) ? answer : {}));
        const logs: string[] = [];
        const spentAfter: string[] = [];
        for (let run = 0; run < 3; run += 1) {
          await data.runner(provider).enqueueFor(data.owner);
          await data
            .runner(provider, {
              log: (line) => logs.push(line),
              canaryIndex: canaryOf(provider, [good]),
            })
            .tick();
          spentAfter.push((await data.jobs.used(data.owner, NOW)).spent);
        }
        expect(provider.asked, label).toEqual([[...SOUP_TEA], [good], [bad], [bad]]);
        expect(spentAfter, label).toEqual([spent, spent, spent]);
        const listing = await data.translations.listing(data.owner, 'de');
        expect(
          listing.map((entry) => [entry.machine, entry.keptSource === true]).sort(),
          label,
        ).toEqual(
          [
            [bad, true],
            [`DE ${good}`, false],
          ].sort(),
        );
        const [row] = await data.seeded.db.query<{ id: string }>('select id from translation_jobs');
        expect(logs, label).toEqual([`translation ${row?.id}: ${UNUSABLE_KEPT_LOG}`]);
        const job = await data.job();
        expect([job?.status, Number(job?.cost)], label).toEqual(['done', Number(spent)]);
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
      await data.runner(provider, { maxUsd: where === 'cap' ? limit.toString() : '0.5' }).tick();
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

describe("a string above the run's whole cap keeps its source text (5.8, G4)", () => {
  const tiny = { inputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1 };

  it('is recorded as kept, logged, and the strings after it are still translated', async () => {
    const long = 'Long '.repeat(600).trim();
    const data = await setup([itemFor('a', 'Soup', long), itemFor('b', 'Tea', '')]);
    const provider = translator(() => ({ usage: tiny }));
    const logs: string[] = [];
    await data.runner(provider).enqueueFor(data.owner);
    // About 0.01 for the long one alone (3 000 characters sent, 6 064 answer tokens): above a
    // 0.005 cap however much is left; the short ones (about 0.002) fit.
    await data.runner(provider, { maxUsd: '0.005', log: (message) => logs.push(message) }).tick();
    expect(provider.asked).toEqual([['Soup'], ['Tea']]);
    expect(
      await data.translations.lookup(data.owner, 'de', [
        contentHash('Soup'),
        contentHash(long),
        contentHash('Tea'),
      ]),
    ).toEqual(
      new Map([
        [contentHash('Soup'), 'DE Soup'],
        [contentHash(long), long],
        [contentHash('Tea'), 'DE Tea'],
      ]),
    );
    expect(
      (await data.translations.listing(data.owner, 'de')).find(
        (entry) => entry.hash === contentHash(long),
      )?.keptSource,
    ).toBe(true);
    const [row] = await data.seeded.db.query<{ id: string }>('select id from translation_jobs');
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(
      new RegExp(
        `^translation ${row?.id}: a string estimated at [\\d.]+ is above the run's cap 0\\.005, kept in its source language$`,
      ),
    );
    expect((await data.job())?.status).toBe('done');
    expect(await data.runner(provider).enqueueFor(data.owner)).toEqual([]);
  });

  it('a string that fits the whole cap but not what is left of a run that stored nothing keeps its source (the progress rule); the next one waits', async () => {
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
    // kept in its source language; Tea, never reached, waits.
    expect(await data.translations.translated(data.owner, 'de')).toEqual(
      new Set([contentHash('Soup')]),
    );
    expect((await data.translations.listing(data.owner, 'de'))[0]?.keptSource).toBe(true);
    const [row] = await data.seeded.db.query<{ id: string }>('select id from translation_jobs');
    expect(logs.filter((line) => line.includes(PROGRESS_LOG))).toEqual([
      `translation ${row?.id}: ${contentHash('Soup')} kept in its source language: ${PROGRESS_LOG}`,
    ]);
    // The next run, its cap whole again, asks only Tea.
    const next = translator();
    await data.runner(next).enqueueFor(data.owner);
    await data.runner(next, { maxUsd: '0.005' }).tick();
    expect(next.asked).toEqual([['Tea']]);
    expect(await data.translations.lookup(data.owner, 'de', [contentHash('Tea')])).toEqual(
      new Map([[contentHash('Tea'), 'DE Tea']]),
    );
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

  it('a single string still cut after its retry at 8 000 keeps its source text, logged, and is never asked again', async () => {
    const data = await setup([itemFor('a', 'Soup', 'Endless'), itemFor('b', 'Tea', '')]);
    const caps: number[] = [];
    const provider = translator((asked, request) => {
      caps.push(request.maxTokens);
      return Object.values(asked).includes('Endless') ? { stopReason: 'max_tokens' } : {};
    });
    const logs: string[] = [];
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider, { log: (message) => logs.push(message) }).tick();
    expect(provider.asked).toEqual([
      ['Soup', 'Endless', 'Tea'],
      ['Soup', 'Endless'],
      ['Soup'],
      ['Endless'],
      ['Endless'],
      ['Tea'],
    ]);
    // "Endless" alone is asked once more with its answer cap at 8 000.
    expect(caps[4]).toBe(8_000);
    expect(caps[3]).toBeLessThan(8_000);
    expect(logs).toEqual([
      expect.stringMatching(
        /^translation .*: a string cut at its 8000-token answer cap is kept in its source language$/u,
      ),
    ]);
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
    expect((await data.job())?.status).toBe('done');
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
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider).tick();
    // "Endless" alone was cut, so it is not asked again as a half: only once more at 8 000.
    expect(provider.asked).toEqual([['Endless'], ['Endless']]);
    const hashes = [contentHash('Endless'), contentHash(heavy), contentHash('Box \u27e67\u27e7')];
    expect(await data.translations.lookup(data.owner, 'de', hashes)).toEqual(
      new Map([
        [contentHash('Endless'), 'Endless'],
        [contentHash(heavy), heavy],
        [contentHash('Box \u27e67\u27e7'), 'Box \u27e67\u27e7'],
      ]),
    );
    const listing = await data.translations.listing(data.owner, 'de');
    expect(listing).toHaveLength(3);
    expect(listing.every((entry) => entry.keptSource === true)).toBe(true);
    const twoCalls = new Decimal(CALL_COST).times(2).toString();
    expect((await data.jobs.used(data.owner, NOW)).spent).toBe(twoCalls);
    expect((await data.job())?.status).toBe('done');
    expect(await data.runner(provider).enqueueFor(data.owner)).toEqual([]);
  });

  it('a single string cut alone keeps its source text too, after its retry at 8 000', async () => {
    const data = await setup([itemFor('a', 'Soup', '')]);
    const provider = translator(() => ({ stopReason: 'length' }));
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider).tick();
    expect(provider.asked).toEqual([['Soup'], ['Soup']]);
    expect(await data.translations.lookup(data.owner, 'de', [contentHash('Soup')])).toEqual(
      new Map([[contentHash('Soup'), 'Soup']]),
    );
    expect((await data.jobs.used(data.owner, NOW)).spent).toBe(
      new Decimal(CALL_COST).times(2).toString(),
    );
    expect((await data.job())?.status).toBe('done');
  });

  it('a single string cut at a cap already 8 000 is not asked again: it keeps its source text', async () => {
    const long = 'word '.repeat(500).trim();
    const data = await setup([itemFor('a', 'Soup', long)]);
    const caps: number[] = [];
    const provider = translator((asked, request) => {
      caps.push(request.maxTokens);
      return Object.values(asked).includes(long) ? { stopReason: 'max_tokens' } : {};
    });
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider).tick();
    expect(provider.asked).toEqual([['Soup', long], ['Soup'], [long]]);
    expect(caps).toEqual([8_000, 512, 8_000]);
    expect(await data.translations.lookup(data.owner, 'de', [contentHash(long)])).toEqual(
      new Map([[contentHash(long), long]]),
    );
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

  it('a single string cut whose retry does not fit what is left of a run that stored nothing keeps its source (the progress rule), never paid for again', async () => {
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
    expect(await data.translations.lookup(data.owner, 'de', [contentHash('Soup')])).toEqual(
      new Map([[contentHash('Soup'), 'Soup']]),
    );
    expect(logs).toEqual([
      expect.stringContaining(
        `${contentHash('Soup')} kept in its source language: ${PROGRESS_LOG}`,
      ),
    ]);
    // Never asked again.
    await data.runner(provider, { maxUsd: cap }).enqueueFor(data.owner);
    await data.runner(provider, { maxUsd: cap }).tick();
    expect(provider.asked).toEqual([['Soup']]);
  });

  it("a single string cut whose retry the store's budget refuses keeps nothing: it waits, and the next run translates it", async () => {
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
    // The next run asks it again and its retry answers.
    await data.runner(provider, { maxUsd: cap }).enqueueFor(data.owner);
    await data.runner(provider, { maxUsd: cap }).tick();
    expect(provider.asked).toEqual([['Soup'], ['Soup'], ['Soup']]);
    expect(await data.translations.lookup(data.owner, 'de', [contentHash('Soup')])).toEqual(
      new Map([[contentHash('Soup'), 'DE Soup']]),
    );
    expect((await data.translations.listing(data.owner, 'de'))[0]?.keptSource).toBeUndefined();
  });

  it('a string whose retry never fits after its cut cascade is kept by the first run that stores nothing: the strings after it are translated and spend stops growing', async () => {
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
        [contentHash('Endless'), 'Endless'],
        [contentHash('Tea'), 'DE Tea'],
      ]),
    );
    expect(spentAfter[3]).toBe(spentAfter[2]);
    expect(logs).toEqual([
      expect.stringContaining(
        `${contentHash('Endless')} kept in its source language: ${PROGRESS_LOG}`,
      ),
    ]);
    // The first run stores Soup, so Endless (its retry unfit) is not kept and waits; the second
    // run stores nothing and stops at the same retry, so Endless keeps its source; the third asks
    // only Tea, the fourth nothing.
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
    const cut = (asked: Record<string, string>) =>
      Object.keys(asked).length > 2 ? { stopReason: 'max_tokens' } : {};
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
    // The cap holds the cut call and the first half; after their 0.0022, not even one string.
    const data = await setup(titles(4));
    const provider = translator(cut);
    await data.runner(provider).enqueueFor(data.owner);
    await data
      .runner(provider, { maxUsd: new Decimal(firstHalf).plus(CALL_COST).toString() })
      .tick();
    expect(provider.asked.map((batch) => batch.length)).toEqual([4, 2]);
    expect(await data.translations.lookup(data.owner, 'de', [contentHash('Dish 0')])).toEqual(
      new Map([[contentHash('Dish 0'), 'DE Dish 0']]),
    );
    expect((await data.translations.translated(data.owner, 'de')).size).toBe(2);
    expect((await data.jobs.used(data.owner, NOW)).spent).toBe('0.0022');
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

describe('the progress rule: a run that stores nothing at its cap keeps one string (5.8)', () => {
  /** A cut answer billed its whole answer cap. */
  const billedCap = (request: TurnRequest) => ({
    stopReason: 'max_tokens' as const,
    usage: {
      inputTokens: 1_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: request.maxTokens,
    },
  });

  it('a cap holding one two-string call that is always cut: a string is resolved in each of the first two runs, then spend stops growing (F1)', async () => {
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
    const cap = new Decimal(pair).plus('0.0001').toString();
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
    // string of the call it stopped at, keeps its source. Run 2: Tea alone answers.
    expect(provider.asked).toEqual([['Soup', 'Tea'], ['Tea']]);
    expect(resolvedAfter).toEqual([1, 2, 2, 2]);
    expect(spentAfter[3]).toBe(spentAfter[1]);
    expect(
      await data.translations.lookup(data.owner, 'de', [contentHash('Soup'), contentHash('Tea')]),
    ).toEqual(
      new Map([
        [contentHash('Soup'), 'Soup'],
        [contentHash('Tea'), 'DE Tea'],
      ]),
    );
    expect(logs.filter((line) => line.includes(PROGRESS_LOG))).toEqual([
      expect.stringContaining(`${contentHash('Soup')} kept in its source language`),
    ]);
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
    // A fresh run holds Soup's cut call and its retry; after the cut pair and Tea, it does not.
    const cap = new Decimal(CALL_COST).plus(retryEstimate).plus('0.0005').toString();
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
    const cut = (asked: Record<string, string>, request: TurnRequest) =>
      Object.values(asked).includes('Soup') && request.maxTokens < 8_000
        ? { stopReason: 'max_tokens' as const }
        : {};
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
    const cap = new Decimal(CALL_COST).plus(retryEstimate).plus('0.0005').toString();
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

  it('a retry that finds no cap left stops the run at its cap: a run that stored nothing keeps the string (M1)', async () => {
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
    expect((await data.translations.listing(data.owner, 'de'))[0]).toEqual({
      hash: contentHash('Soup'),
      machine: 'Soup',
      keptSource: true,
    });
    expect(logs.filter((line) => line.includes('kept in its source language'))).toEqual([
      expect.stringContaining(PROGRESS_LOG),
    ]);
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
      // The first half answers (and is charged); another holder takes the lease before the second.
      await data.seeded.db.query("update translation_jobs set lease_holder = 'thief'");
      return {};
    });
    await data.runner(provider).enqueueFor(data.owner);
    const logs: string[] = [];
    // A cap that the second half would not fit: a stop at the cap, were the lease checked later.
    await data.runner(provider, { maxUsd: '0.0035', log: (line) => logs.push(line) }).tick();
    expect(provider.asked.map((batch) => batch.length)).toEqual([4, 2]);
    expect((await data.jobs.used(data.owner, NOW)).spent).toBe('0.0022');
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

describe('a string whose answer changed a number keeps its source text (7, round 3 F1)', () => {
  it('is recorded once, never asked or queued again', async () => {
    const data = await setup([itemFor('w', '5 oz tea', '')]);
    const provider = translator((asked) => ({
      text: JSON.stringify({
        translations: Object.fromEntries(
          Object.entries(asked).map(([id, value]) => [
            id,
            value === '⟦1:5⟧ oz tea' ? '6 oz Tee' : 'x',
          ]),
        ),
      }),
    }));
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider).tick();
    // The model is sent the number as a placeholder and dropped it.
    expect(provider.asked).toEqual([['⟦1:5⟧ oz tea']]);
    expect(await data.translations.lookup(data.owner, 'de', [contentHash('5 oz tea')])).toEqual(
      new Map([[contentHash('5 oz tea'), '5 oz tea']]),
    );
    expect((await data.job())?.status).toBe('done');
    // The next catalog load queues nothing, and a run asks nothing: it is not paid for again.
    expect(await data.runner(provider).enqueueFor(data.owner)).toEqual([]);
    await data.seeded.db.query('delete from translation_jobs');
    await data.translations.enqueue(data.owner, 'de', NOW);
    await data.runner(provider).tick();
    expect(provider.asked).toHaveLength(1);
  });
});

describe('the admin sees which machine row is a kept source text (7, round 4)', () => {
  it('marks only the kept string of a batch, the kept one second', async () => {
    const data = await setup([itemFor('w', 'Green tea', '5 oz tea')]);
    const provider = translator((asked) => ({
      text: JSON.stringify({
        translations: Object.fromEntries(
          Object.entries(asked).map(([id, value]) => [
            id,
            value === '⟦1:5⟧ oz tea' ? '6 oz Tee' : `DE ${value}`,
          ]),
        ),
      }),
    }));
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider).tick();
    expect(provider.asked).toEqual([['Green tea', '⟦1:5⟧ oz tea']]);
    const listing = await data.translations.listing(data.owner, 'de');
    expect(
      listing.sort((left, right) => (left.machine ?? '').localeCompare(right.machine ?? '')),
    ).toEqual([
      { hash: contentHash('5 oz tea'), machine: '5 oz tea', keptSource: true },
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

  it('never-sent strings recorded for free do not put the rule off: the stalled string is kept in the same run', async () => {
    const billedCap = (request: TurnRequest) => ({
      stopReason: 'max_tokens' as const,
      usage: {
        inputTokens: 1_000,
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
      const cap = new Decimal(pair).plus('0.0001').toString();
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
      // Soup is kept.
      const free = neverSent.length;
      expect(provider.asked).toEqual([['Soup', 'Tea'], ['Tea']]);
      expect(resolvedAfter).toEqual([free + 1, free + 2, free + 2]);
      expect(spentAfter[2]).toBe(spentAfter[1]);
      expect(logs.filter((line) => line.includes(PROGRESS_LOG))).toEqual([
        expect.stringContaining(`${contentHash('Soup')} kept in its source language`),
      ]);
    }
  });

  it('a cut call billed past the whole cap leaves no cap for its halves: with only a never-sent string recorded, the first half is kept', async () => {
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
      new Set([contentHash('Box \u27e67\u27e7'), contentHash('Soup')]),
    );
    expect(logs.filter((line) => line.includes(PROGRESS_LOG))).toEqual([
      expect.stringContaining(`${contentHash('Soup')} kept in its source language`),
    ]);
  });

  it('a string kept because its retry is above the whole cap, after its paid cut call, is paid progress: the string the second half stalled at waits (F2)', async () => {
    const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
    // The pair is cut for almost nothing; Soup alone is cut and billed 0.0035; its retry at 8 000
    // (about 0.0095) is above the 0.005 cap, so Soup keeps its source after a paid call; Tea
    // (about 0.002) no longer fits what is left.
    const provider = translator((asked) => ({
      stopReason: 'max_tokens',
      usage: Object.keys(asked).length > 1 ? tiny : drained,
    }));
    const logs: string[] = [];
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider, { maxUsd: '0.005', log: (line) => logs.push(line) }).tick();
    expect(provider.asked).toEqual([['Soup', 'Tea'], ['Soup']]);
    expect(
      await data.translations.lookup(data.owner, 'de', [contentHash('Soup'), contentHash('Tea')]),
    ).toEqual(new Map([[contentHash('Soup'), 'Soup']]));
    expect(logs.filter((line) => line.includes(PROGRESS_LOG))).toEqual([]);
  });

  it('a string kept for free (its first call above the whole cap) does not put the rule off: the string a later batch stalled at is kept (F6a)', async () => {
    // Eleven titles of 1 020 characters fill one batch (11 x 1 090 of its 12 000) and are each
    // above the 0.005 cap at once (about 0.0066): kept for free, no call made. The next batch,
    // Soup and Tea, is cut and billed 0.0035: neither half (about 0.002) fits what is left.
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
    expect(translated.size).toBe(12);
    expect(translated.has(contentHash('Soup'))).toBe(true);
    expect(translated.has(contentHash('Tea'))).toBe(false);
    expect(logs.filter((line) => line.includes(PROGRESS_LOG))).toEqual([
      expect.stringContaining(`${contentHash('Soup')} kept in its source language`),
    ]);
  });

  it('paid progress before a stall at the cap puts the rule off: the stalled string waits', async () => {
    const soupFive = 'Soup 5';
    /** The single-string calls the G1 case was asked. */
    const singles = new Set<TurnRequest>();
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
        name: 'a string kept because its answer changed a number (Tea dropped beside it)',
        items: [itemFor('a', soupFive, ''), itemFor('b', 'Tea', '')],
        answer: (asked) => {
          const [first] = Object.keys(asked);
          return {
            usage: drained,
            text: JSON.stringify({
              translations: first === undefined ? {} : { [first]: 'Suppe 6' },
            }),
          };
        },
        cap: '0.005',
        resolved: [soupFive],
        kept: true,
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
      {
        name: 'a single string kept because the model did not answer it as JSON when asked alone twice, paid (after the pair was dropped, G1)',
        items: [itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')],
        answer: (asked, request) => {
          if (Object.keys(asked).length > 1) {
            return { ...dropAll(), usage: tiny };
          }
          singles.add(request);
          return { text: 'Sorry', usage: singles.size > 1 ? drained : tiny };
        },
        cap: '0.005',
        resolved: ['Soup'],
        kept: true,
      },
      {
        name: 'a single string kept because its answer dropped it (after the pair was dropped)',
        items: [itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')],
        answer: (asked) => ({
          ...dropAll(),
          usage: Object.keys(asked).length > 1 ? tiny : drained,
        }),
        cap: '0.005',
        resolved: ['Soup'],
        kept: true,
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

  it('a string still cut at 8 000 is paid progress: the string after it waits', async () => {
    const usageOf = (request: TurnRequest) => ({
      inputTokens: 1_000,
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
    // Room for the retry; after it is billed about 0.009, none for Tea (about 0.002).
    const cap = retryEstimate.plus('0.0005').toString();
    const data = await setup(items);
    const provider = translator(cut);
    const logs: string[] = [];
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider, { maxUsd: cap, log: (line) => logs.push(line) }).tick();
    expect(provider.asked).toEqual([['Soup', 'Tea'], ['Soup'], ['Soup']]);
    expect(await data.translations.translated(data.owner, 'de')).toEqual(
      new Set([contentHash('Soup')]),
    );
    expect(logs.filter((line) => line.includes(PROGRESS_LOG))).toEqual([]);
  });
});

describe('a string an answer dropped is not paid for on every run (5.8, second confirming review F2)', () => {
  const DROP_LOG = 'a string the answer dropped is kept in its source language';

  it('a single string whose answer left it out, left it empty or made it implausibly long keeps its source text, logged, and spend stops growing', async () => {
    const answers: { name: string; translation: (id: string) => Record<string, string> }[] = [
      { name: 'id missing', translation: () => ({ other: 'Suppe' }) },
      { name: 'empty', translation: (id) => ({ [id]: '   ' }) },
      { name: 'too long', translation: (id) => ({ [id]: 'x'.repeat(4 * 4 + 41) }) },
    ];
    for (const entry of answers) {
      const data = await setup([itemFor('a', 'Soup', '')]);
      const provider = translator((asked) => ({
        text: JSON.stringify({ translations: entry.translation(Object.keys(asked)[0] ?? '') }),
      }));
      const logs: string[] = [];
      const spentAfter: string[] = [];
      for (let run = 0; run < 3; run += 1) {
        await data.runner(provider).enqueueFor(data.owner);
        await data.runner(provider, { log: (line) => logs.push(line) }).tick();
        spentAfter.push((await data.jobs.used(data.owner, NOW)).spent);
      }
      expect(provider.asked, entry.name).toEqual([['Soup']]);
      expect(spentAfter, entry.name).toEqual([CALL_COST, CALL_COST, CALL_COST]);
      expect(
        await data.translations.lookup(data.owner, 'de', [contentHash('Soup')]),
        entry.name,
      ).toEqual(new Map([[contentHash('Soup'), 'Soup']]));
      expect((await data.translations.listing(data.owner, 'de'))[0]?.keptSource, entry.name).toBe(
        true,
      );
      const [row] = await data.seeded.db.query<{ id: string }>('select id from translation_jobs');
      expect(logs, entry.name).toEqual([`translation ${row?.id}: ${DROP_LOG}`]);
    }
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

  it('a batch whose every string was dropped is asked in halves down to single strings, each kept, and spend stops growing', async () => {
    const data = await setup(titles(4));
    const provider = translator(() => ({ text: JSON.stringify({ translations: {} }) }));
    const spentAfter: string[] = [];
    for (let run = 0; run < 3; run += 1) {
      await data.runner(provider).enqueueFor(data.owner);
      await data.runner(provider).tick();
      spentAfter.push((await data.jobs.used(data.owner, NOW)).spent);
    }
    expect(provider.asked.map((batch) => batch.length)).toEqual([4, 2, 1, 1, 2, 1, 1]);
    expect(spentAfter[2]).toBe(spentAfter[0]);
    const listing = await data.translations.listing(data.owner, 'de');
    expect(listing).toHaveLength(4);
    expect(listing.every((entry) => entry.keptSource === true)).toBe(true);
    expect((await data.job())?.status).toBe('done');
  });

  it('a string dropped beside answered ones is asked again in a later batch, not in halves, and kept once alone', async () => {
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
    expect(provider.asked).toEqual([['Soup', 'Tea'], ['Tea']]);
    expect(
      await data.translations.lookup(data.owner, 'de', [contentHash('Soup'), contentHash('Tea')]),
    ).toEqual(
      new Map([
        [contentHash('Soup'), 'DE Soup'],
        [contentHash('Tea'), 'Tea'],
      ]),
    );
  });
});

describe('unusable answers: the canary and the second ask (5.8, F1)', () => {
  const NO_USABLE = 'no usable answer this run: the provider or model looks unavailable';
  const DISHES = ['Soup', 'Tea', 'Cake', 'Bread'];
  const dishes = () => DISHES.map((dish, index) => itemFor(`w${index}`, dish, ''));
  const zero = { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
  /** Forty titles with no digit, so the strings asked are the titles themselves. */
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

  /** Enqueue and run once; a failed job's row is cleared so the next run can be queued. */
  async function runOnce(
    data: Awaited<ReturnType<typeof setup>>,
    provider: LlmProvider,
    overrides: Partial<TranslationRunnerDeps> & { maxUsd?: string } = {},
  ): Promise<string | undefined> {
    await data.runner(provider).enqueueFor(data.owner);
    await data.runner(provider, overrides).tick();
    const status = (await data.job())?.status;
    await data.seeded.db.query("delete from translation_jobs where status = 'failed'");
    return status;
  }

  /** The listing as [machine text, kept] pairs, sorted. */
  async function listed(data: Awaited<ReturnType<typeof setup>>): Promise<[string, boolean][]> {
    const listing = await data.translations.listing(data.owner, 'de');
    return listing
      .map((entry): [string, boolean] => [entry.machine, entry.keptSource === true])
      .sort();
  }

  const expected = (texts: readonly string[], bad: readonly string[]) =>
    texts
      .map((text): [string, boolean] => (bad.includes(text) ? [text, true] : [`DE ${text}`, false]))
      .sort();

  it('two bad strings in one 40-string batch, at positions 1 and 10, over 5 runs: a canary on a bad one fails the run, the next run translates the rest and keeps both, then spend stays flat', async () => {
    const texts = names(40);
    const bad = [texts[1] ?? '', texts[10] ?? ''];
    const data = await setup(named(texts));
    const provider = failing(bad);
    // The first canary index wraps past the batch's size: the runner takes it modulo the size.
    const pick = canaryOf(provider, [texts[1] ?? '', texts[5] ?? ''], 1);
    const statuses: (string | undefined)[] = [];
    const spentAfter: string[] = [];
    const callsAfter: number[] = [];
    for (let run = 0; run < 5; run += 1) {
      statuses.push(await runOnce(data, provider, { canaryIndex: pick }));
      spentAfter.push((await data.jobs.used(data.owner, NOW)).spent);
      callsAfter.push(provider.asked.length);
    }
    expect(provider.asked[0]).toEqual(texts);
    expect(provider.asked[1]).toEqual([texts[1]]);
    expect(statuses.slice(0, 2)).toEqual(['failed', 'done']);
    expect(await listed(data)).toEqual(expected(texts, bad));
    expect(new Set(spentAfter.slice(1)).size).toBe(1);
    expect(new Set(callsAfter.slice(1)).size).toBe(1);
    // Each bad string is asked alone exactly twice, in the run that kept it.
    for (const text of bad) {
      expect(
        provider.asked.filter((batch) => batch.length === 1 && batch[0] === text),
      ).toHaveLength(text === texts[1] ? 3 : 2);
    }
    expect(callsAfter[1]).toBeGreaterThanOrEqual(11);
  });

  it('three bad strings spread out, the first canary bad: the same result', async () => {
    const texts = names(40);
    const bad = [texts[3] ?? '', texts[17] ?? '', texts[33] ?? ''];
    const data = await setup(named(texts));
    const provider = failing(bad, { text: 'Sorry, no JSON' });
    const pick = canaryOf(provider, [texts[17] ?? '', texts[0] ?? '']);
    const spentAfter: string[] = [];
    for (let run = 0; run < 5; run += 1) {
      await runOnce(data, provider, { canaryIndex: pick });
      spentAfter.push((await data.jobs.used(data.owner, NOW)).spent);
    }
    expect(await listed(data)).toEqual(expected(texts, bad));
    expect(new Set(spentAfter.slice(1)).size).toBe(1);
  });

  it('a systemic refusal or bad JSON on 40 strings: 2 calls a run, nothing kept, over 3 runs', async () => {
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
      for (let run = 0; run < 3; run += 1) {
        // The production canary picker, seeded from the job id and the run's start time.
        statuses.push(await runOnce(data, provider, { log: (line) => logs.push(line) }));
      }
      expect(
        provider.asked.map((batch) => batch.length),
        name,
      ).toEqual([40, 1, 40, 1, 40, 1]);
      expect(statuses, name).toEqual(['failed', 'failed', 'failed']);
      expect(await data.translations.listing(data.owner, 'de'), name).toEqual([]);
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

  it('a lone string under a systemic failure is never kept: one call a run', async () => {
    for (const answer of [{ stopReason: 'refusal' }, { text: 'Sorry' }] as const) {
      const data = await setup([itemFor('a', 'Soup', '')]);
      const provider = translator(() => answer);
      const logs: string[] = [];
      for (let run = 0; run < 3; run += 1) {
        expect(await runOnce(data, provider, { log: (line) => logs.push(line) })).toBe('failed');
      }
      expect(provider.asked).toEqual([['Soup'], ['Soup'], ['Soup']]);
      expect(await data.translations.listing(data.owner, 'de')).toEqual([]);
      expect(logs.filter((line) => line.includes(NO_USABLE))).toHaveLength(3);
    }
  });

  it('a lone bad string beside others that answer is asked alone twice and kept, wherever it sits', async () => {
    for (const bad of DISHES) {
      const data = await setup(dishes());
      const provider = failing([bad]);
      const good = DISHES.find((dish) => dish !== bad) ?? '';
      const logs: string[] = [];
      expect(
        await runOnce(data, provider, {
          log: (line) => logs.push(line),
          canaryIndex: canaryOf(provider, [good]),
        }),
        bad,
      ).toBe('done');
      expect(await listed(data), bad).toEqual(expected(DISHES, [bad]));
      expect(
        provider.asked.filter((batch) => batch.length === 1 && batch[0] === bad),
        bad,
      ).toHaveLength(2);
      expect(provider.asked[1], bad).toEqual([good]);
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

  it('a transient one-off bad answer on a single string is not kept: the second ask translates it', async () => {
    for (const answer of [{ text: 'Sorry, no JSON' }, { stopReason: 'refusal' }] as const) {
      const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
      let teaAlone = 0;
      const provider = translator((asked) => {
        const values = Object.values(asked);
        if (values.length > 1) {
          // Tea left out: the call parsed, so the model works in this run.
          const soup = Object.keys(asked).find((id) => asked[id] === 'Soup') ?? '';
          return { text: JSON.stringify({ translations: { [soup]: 'DE Soup' } }) };
        }
        teaAlone += 1;
        return teaAlone === 1 ? answer : {};
      });
      expect(await runOnce(data, provider)).toBe('done');
      expect(provider.asked).toEqual([SOUP_TEA, ['Tea'], ['Tea']]);
      expect(await listed(data)).toEqual(expected(SOUP_TEA, []));
    }
  });

  it('a canary that is a bad string fails the run with nothing kept; a later run with another canary progresses', async () => {
    const data = await setup(dishes());
    const provider = failing(['Cake']);
    const seeds: string[] = [];
    const pick = canaryOf(provider, ['Cake', 'Soup']);
    const logs: string[] = [];
    const ids: string[] = [];
    const canaryIndex = (seed: string, size: number) => {
      seeds.push(seed);
      return pick(seed, size);
    };
    for (let run = 0; run < 2; run += 1) {
      await data.runner(provider).enqueueFor(data.owner);
      const [row] = await data.seeded.db.query<{ id: string }>('select id from translation_jobs');
      ids.push(row?.id ?? '');
      await data.runner(provider, { canaryIndex, log: (line) => logs.push(line) }).tick();
      if (run === 0) {
        expect((await data.job())?.status).toBe('failed');
        expect(provider.asked).toEqual([DISHES, ['Cake']]);
        expect(await data.translations.listing(data.owner, 'de')).toEqual([]);
        expect(logs.filter((line) => line.includes(NO_USABLE))).toHaveLength(1);
        await data.seeded.db.query('delete from translation_jobs');
      }
    }
    expect((await data.job())?.status).toBe('done');
    expect(await listed(data)).toEqual(expected(DISHES, ['Cake']));
    // The seed is the job id and the run's start time, so each run picks anew.
    expect(seeds).toEqual([`${ids[0]}:${NOW}`, `${ids[1]}:${NOW}`]);
  });

  it('the production canary picker stays within the batch and moves with the seed', () => {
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

  it('a canary the answer drops is kept, marked as kept, and the rest is translated in halves: the call parsed', async () => {
    const data = await setup(dishes());
    const provider = translator((asked) => {
      const values = Object.values(asked);
      if (values.length > 2) {
        return { stopReason: 'refusal' };
      }
      return values.includes('Tea') ? { text: JSON.stringify({ translations: {} }) } : {};
    });
    expect(await runOnce(data, provider, { canaryIndex: canaryOf(provider, ['Tea']) })).toBe(
      'done',
    );
    expect(provider.asked).toEqual([DISHES, ['Tea'], ['Soup', 'Cake'], ['Bread']]);
    expect(await listed(data)).toEqual(expected(DISHES, ['Tea']));
  });

  it('a refusal with no output tokens on one string among good ones is kept: no livelock', async () => {
    const data = await setup(dishes());
    const provider = failing(['Tea'], { stopReason: 'refusal', usage: zero });
    const spentAfter: string[] = [];
    for (let run = 0; run < 3; run += 1) {
      await runOnce(data, provider, { canaryIndex: canaryOf(provider, ['Soup']) });
      spentAfter.push((await data.jobs.used(data.owner, NOW)).spent);
    }
    expect(await listed(data)).toEqual(expected(DISHES, ['Tea']));
    expect(new Set(spentAfter).size).toBe(1);
  });

  it('a cut single whose retry is unusable follows the same rule: asked once more at 8 000 and kept once the run had a usable answer, failing the run otherwise (M15)', async () => {
    const answers = (
      asked: Record<string, string>,
      request: TurnRequest,
    ): Partial<TurnResponse> => {
      const values = Object.values(asked);
      if (values.length > 1) {
        const tea = Object.keys(asked).find((id) => asked[id] === 'Tea') ?? '';
        return { text: JSON.stringify({ translations: { [tea]: 'DE Tea' } }) };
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
    expect(await runOnce(data, provider, { log: (line) => logs.push(line) })).toBe('done');
    expect(provider.asked).toEqual([SOUP_TEA, ['Soup'], ['Soup'], ['Soup']]);
    expect(caps.slice(2)).toEqual([8_000, 8_000]);
    expect(await listed(data)).toEqual(expected(SOUP_TEA, ['Soup']));
    expect(logs.filter((line) => line.includes(UNUSABLE_KEPT_LOG))).toHaveLength(1);

    // Alone in its run, with no usable answer yet: the run fails, nothing kept.
    const lone = await setup([itemFor('a', 'Soup', '')]);
    const loneProvider = translator(answers);
    expect(await runOnce(lone, loneProvider)).toBe('failed');
    expect(loneProvider.asked).toEqual([['Soup'], ['Soup']]);
    expect(await lone.translations.listing(lone.owner, 'de')).toEqual([]);
  });

  it('an unusable single whose second ask is cut starts a new count: its retry at 8 000 unusable is asked once more before it is kept', async () => {
    const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
    let soupAlone = 0;
    const provider = translator((asked) => {
      if (Object.values(asked).length > 1) {
        const tea = Object.keys(asked).find((id) => asked[id] === 'Tea') ?? '';
        return { text: JSON.stringify({ translations: { [tea]: 'DE Tea' } }) };
      }
      soupAlone += 1;
      return soupAlone === 2 ? { stopReason: 'max_tokens' } : { stopReason: 'refusal' };
    });
    expect(await runOnce(data, provider)).toBe('done');
    expect(provider.asked).toEqual([SOUP_TEA, ['Soup'], ['Soup'], ['Soup'], ['Soup']]);
    expect(await listed(data)).toEqual(expected(SOUP_TEA, ['Soup']));
  });

  it('a budget refusal during the canary or the second ask keeps nothing of that string', async () => {
    for (const refusedAt of [2, 3]) {
      const data = await setup([itemFor('a', 'Soup', ''), itemFor('b', 'Tea', '')]);
      const provider = translator((asked) => {
        if (refusedAt === 2) {
          return { stopReason: 'refusal' };
        }
        if (Object.values(asked).length > 1) {
          const tea = Object.keys(asked).find((id) => asked[id] === 'Tea') ?? '';
          return { text: JSON.stringify({ translations: { [tea]: 'DE Tea' } }) };
        }
        return { stopReason: 'refusal' };
      });
      const reserve = data.jobs.reserve.bind(data.jobs);
      let reservations = 0;
      data.jobs.reserve = async (...args) => {
        reservations += 1;
        return reservations === refusedAt ? false : reserve(...args);
      };
      const logs: string[] = [];
      expect(
        await runOnce(data, provider, {
          log: (line) => logs.push(line),
          canaryIndex: canaryOf(provider, ['Soup']),
        }),
        `${refusedAt}`,
      ).toBe('done');
      expect(provider.asked, `${refusedAt}`).toHaveLength(refusedAt - 1);
      expect(await listed(data), `${refusedAt}`).toEqual(
        refusedAt === 2 ? [] : [['DE Tea', false]],
      );
      expect(
        logs.filter((line) => line.includes('kept in its source language')),
        `${refusedAt}`,
      ).toEqual([]);
    }
  });

  it('a lease lost during the canary or the second ask keeps nothing', async () => {
    for (const [name, lostAt] of [
      ['canary answered', 2],
      ['canary unusable', 2],
      ['second ask', 3],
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
        if (name === 'second ask') {
          if (values.length > 1) {
            const tea = Object.keys(asked).find((id) => asked[id] === 'Tea') ?? '';
            return { text: JSON.stringify({ translations: { [tea]: 'DE Tea' } }) };
          }
          return { stopReason: 'refusal' };
        }
        if (values.length > 1 || name === 'canary unusable') {
          return { stopReason: 'refusal' };
        }
        return {};
      });
      await data.runner(provider).enqueueFor(data.owner);
      await data
        .runner(provider, { renewMs: 10, canaryIndex: canaryOf(provider, ['Soup']) })
        .tick();
      expect(calls, name).toBe(lostAt);
      // Tea came back in a batch of its own before the second ask, and was stored then.
      expect(await listed(data), name).toEqual(name === 'second ask' ? [['DE Tea', false]] : []);
      expect(await data.job(), name).toMatchObject({ status: 'running', lease_holder: 'thief' });
    }
  });

  it('an odd batch: the canary, then the rest in halves of 3 and 2', async () => {
    const texts = names(6);
    const bad = texts[4] ?? '';
    const data = await setup(named(texts));
    const provider = failing([bad]);
    expect(
      await runOnce(data, provider, { canaryIndex: canaryOf(provider, [texts[0] ?? '']) }),
    ).toBe('done');
    expect(provider.asked).toEqual([
      texts,
      [texts[0]],
      texts.slice(1, 4),
      texts.slice(4),
      [bad],
      [bad],
      [texts[5]],
    ]);
    expect(await listed(data)).toEqual(expected(texts, [bad]));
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

  it('an unusable batch is no paid progress: a canary that does not fit the cap left is kept by the progress rule', async () => {
    // A never-sent string is recorded for free beside them, so the run writes something either way.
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
        canaryIndex: canaryOf(provider, ['Tea']),
      })
      .tick();
    expect(provider.asked).toEqual([SOUP_TEA]);
    expect(
      await data.translations.lookup(data.owner, 'de', [
        contentHash('Soup'),
        contentHash('Tea'),
        contentHash(heavy),
      ]),
    ).toEqual(
      new Map([
        [contentHash(heavy), heavy],
        [contentHash('Tea'), 'Tea'],
      ]),
    );
    expect(logs.filter((line) => line.includes(PROGRESS_LOG))).toEqual([
      expect.stringContaining(`${contentHash('Tea')} kept in its source language`),
    ]);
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
        canaryIndex: canaryOf(provider, ['Cake']),
      })
      .tick();
    expect(provider.asked).toEqual([DISHES, ['Cake']]);
    expect(await data.translations.translated(data.owner, 'de')).toEqual(
      new Set([contentHash('Cake')]),
    );
    expect(logs.filter((line) => line.includes(PROGRESS_LOG))).toEqual([]);
    expect((await data.job())?.status).toBe('done');
  });
});
