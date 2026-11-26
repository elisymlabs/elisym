import type * as AskrAgent from '@elisym/askr-agent';
import { type LlmProvider, StoreCatalog, maskNumbers } from '@elisym/askr-agent';
import { describe, expect, it, vi } from 'vitest';
import { JobBudget } from '../src/state/job-budget';
import { TranslationDirectory } from '../src/state/translations';
import { TranslationRunner } from '../src/translations/runner';
import { contentHash } from '../src/translations/strings';
import { HOLDER, NOW, stateWith, storeRecord, syntheticStore } from './fixtures';
import { CONFIG_FOR_TESTS, itemFor } from './translation-fixtures';

vi.mock('@elisym/askr-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof AskrAgent>();
  return { ...actual, maskNumbers: vi.fn(actual.maskNumbers) };
});

const PRICE = { input: '1', cachedInput: '0.1', cacheWrite: '1', output: '1' };
const PROBES = 300;
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** A title with no digit, a different length for many of them. */
function probeTitle(index: number): string {
  const first = LETTERS[index % LETTERS.length] ?? 'A';
  const second = LETTERS[Math.floor(index / LETTERS.length) % LETTERS.length] ?? 'A';
  return `Dish ${first}${second} ${'with herbs '.repeat(index % 7)}`.trim();
}

/** A model that "translates" by putting DE in front, refusing every call holding one of `bad`. */
function refusing(
  bad: (values: readonly string[]) => boolean,
): LlmProvider & { asked: string[][] } {
  const asked: string[][] = [];
  return {
    model: 'stub',
    asked,
    async turn(request) {
      const block = request.messages[0]?.content[0];
      const text = block?.type === 'text' ? block.text : '';
      const sources = JSON.parse(text.slice(text.indexOf('{'))) as Record<string, string>;
      const values = Object.values(sources);
      asked.push(values);
      return {
        text: JSON.stringify({
          translations: Object.fromEntries(
            Object.entries(sources).map(([id, value]) => [id, `DE ${value}`]),
          ),
        }),
        toolCalls: [],
        usage: { inputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1 },
        stopReason: bad(values) ? 'refusal' : 'end_turn',
      };
    },
  };
}

/** A store whose catalog holds `titles`, `translated` of them machine translated in German. */
async function setup(titles: readonly string[], translated: readonly string[]) {
  const store = syntheticStore();
  const seeded = await stateWith([storeRecord(store)]);
  await seeded.db.query('update tiers set job_budget_usd = $1', ['1']);
  await seeded.state.acquireLeases(HOLDER, NOW, 3_600);
  const translations = new TranslationDirectory(seeded.db);
  const items = titles.map((title, index) => itemFor(`p${index}`, title, ''));
  const catalog = new StoreCatalog(CONFIG_FOR_TESTS, undefined, items, [], {});
  for (const title of new Set(translated)) {
    await seeded.db.query(
      `insert into translations (owner, lang, content_hash, text, created_at)
       values ($1, $2, $3, $4, $5)`,
      [store.owner, 'de', contentHash(title), `DE ${title}`, NOW],
    );
  }
  const runner = (provider: LlmProvider) =>
    new TranslationRunner({
      translations,
      jobs: new JobBudget(seeded.db),
      model: { provider, price: PRICE, maxUsd: '0.5' },
      catalogFor: () => catalog,
      languagesFor: async () => ['de'],
      holder: HOLDER,
      now: () => NOW,
    });
  return { owner: store.owner, translations, runner };
}

describe('the canary candidates of a large catalog (5.8, confirming review round 9)', () => {
  it('works out each probe length once a run, however many canaries a batch asks: no length in a sort comparator', async () => {
    const titles = Array.from({ length: PROBES }, (_unused, index) => probeTitle(index));
    const data = await setup([...titles, 'Cake'], titles);
    const longestProbe = titles.reduce((longest, title) =>
      title.length > longest.length ? title : longest,
    );
    // Cake and the longest probe are refused: the room, the first canary and the second each look
    // at every probe.
    const provider = refusing((values) => values.includes('Cake') || values.includes(longestProbe));
    const runner = data.runner(provider);
    await runner.enqueueFor(data.owner);
    vi.mocked(maskNumbers).mockClear();
    expect(await runner.tick()).toBe(true);
    expect(provider.asked).toHaveLength(3);
    expect(provider.asked[0]).toEqual(['Cake']);
    expect(provider.asked[1]).toEqual([longestProbe]);
    // One masking per probe, a handful for the batch and the witness: a sort comparator masking
    // both sides would mask thousands of times.
    expect(vi.mocked(maskNumbers).mock.calls.length).toBeLessThanOrEqual(new Set(titles).size + 5);
  });

  it('sorts the probes once a run across top-level batches that write nothing', async () => {
    const titles = Array.from({ length: PROBES }, (_unused, index) => probeTitle(index));
    const probes = new Set(titles).size;
    const bad = Array.from({ length: 41 }, (_unused, index) => `Bad ${probeTitle(index)}`);
    const data = await setup([...titles, ...bad], titles);
    // Every bad string is struck (no write): 40 in the first top-level batch, one in the second.
    const provider = refusing((values) => values.some((value) => value.startsWith('Bad ')));
    const runner = data.runner(provider);
    await runner.enqueueFor(data.owner);
    vi.mocked(maskNumbers).mockClear();
    expect(await runner.tick()).toBe(true);
    expect(await data.translations.strikes(data.owner, 'de')).toHaveProperty('size', bad.length);
    // One masking per probe, plus the batches' strings and the witnesses (about 200): sorting the
    // probes again for the second top-level batch would add one per probe.
    expect(vi.mocked(maskNumbers).mock.calls.length).toBeLessThan(2 * probes);
  });
});
