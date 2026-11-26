import { FieldSchemaInputSchema, effectiveFieldSchema } from '@elisym/askr';
import {
  type LlmProvider,
  StoreCatalog,
  type TurnRequest,
  buildTranslationCall,
} from '@elisym/askr-agent';
import Decimal from 'decimal.js-light';
import { describe, expect, it } from 'vitest';
import { createStorefrontApi } from '../src/gateway/storefront';
import { JobBudget } from '../src/state/job-budget';
import { StorefrontDirectory } from '../src/state/storefront';
import { TranslationDirectory } from '../src/state/translations';
import { TranslationRunner, translatedLanguages } from '../src/translations/runner';
import { catalogStrings, contentHash } from '../src/translations/strings';
import { HOLDER, NOW, stateWith, storeRecord, syntheticStore } from './fixtures';
import { CONFIG_FOR_TESTS, itemFor } from './translation-fixtures';

const PRICE = { input: '1', cachedInput: '0.1', cacheWrite: '1', output: '1' };
const SCHEMA = effectiveFieldSchema(
  FieldSchemaInputSchema.parse({
    fields: [
      {
        name: 'allergens',
        label: 'Allergens',
        type: 'multi-enum',
        strict: true,
        values: [{ id: 'milk', label: 'Milk' }],
      },
    ],
  }),
);

/** A model that "translates" by putting the language in front. */
function fakeTranslator(onCall?: () => void): LlmProvider & { calls: number } {
  const provider = {
    model: 'stub',
    calls: 0,
    async turn(request: TurnRequest) {
      provider.calls += 1;
      onCall?.();
      const block = request.messages[0]?.content[0];
      const text = block?.type === 'text' ? block.text : '';
      const asked = JSON.parse(text.slice(text.indexOf('{'))) as Record<string, string>;
      return {
        text: JSON.stringify({
          translations: Object.fromEntries(
            Object.entries(asked).map(([id, value]) => [id, `DE ${value}`]),
          ),
        }),
        toolCalls: [],
        usage: { inputTokens: 1_000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 100 },
        stopReason: 'end_turn',
      };
    },
  };
  return provider;
}

async function setup() {
  const store = syntheticStore();
  const seeded = await stateWith([storeRecord(store)]);
  await seeded.db.query('update tiers set job_budget_usd = 1, storefront_languages = 1');
  // This instance holds the store: only then are its translation jobs claimed (R6).
  await seeded.state.acquireLeases(HOLDER, NOW, 3_600);
  let catalog = new StoreCatalog(
    { ...CONFIG_FOR_TESTS, owner: store.owner },
    undefined,
    [itemFor('soup', 'Soup', 'Hot soup.'), itemFor('tea', 'Tea', '')],
    [],
    { schema: SCHEMA },
  );
  return {
    store,
    seeded,
    translations: new TranslationDirectory(seeded.db),
    jobs: new JobBudget(seeded.db),
    catalog: () => catalog,
    setCatalog: (next: StoreCatalog) => {
      catalog = next;
    },
  };
}

describe('translation jobs and texts (7)', () => {
  it('one pending job per store and language, claimed only by the holder of its lease', async () => {
    const { translations, store } = await setup();
    expect(await translations.enqueue(store.owner, 'de', NOW)).toBe(true);
    expect(await translations.enqueue(store.owner, 'de', NOW)).toBe(false);
    expect(await translations.claim('someone-else', NOW)).toBeUndefined();
    const job = await translations.claim(HOLDER, NOW);
    expect(job).toMatchObject({ owner: store.owner, lang: 'de', attempt: 1 });
    if (job === undefined) {
      throw new Error('no job');
    }
    // Still pending while it runs: no second job.
    expect(await translations.enqueue(store.owner, 'de', NOW)).toBe(false);
    expect(await translations.put(job, 'someone-else', new Map([['h', 't']]), NOW)).toBe(false);
    expect(await translations.finish(job, HOLDER, 'done', '0.01')).toBe(true);
    expect(await translations.enqueue(store.owner, 'de', NOW)).toBe(true);
  });

  it('the merchant translation wins; pruning keeps it and drops unused machine ones', async () => {
    const { translations, store } = await setup();
    await translations.enqueue(store.owner, 'de', NOW);
    const job = await translations.claim(HOLDER, NOW);
    if (job === undefined) {
      throw new Error('no job');
    }
    await translations.put(
      job,
      HOLDER,
      new Map([
        ['a', 'Maschine'],
        ['b', 'Alt'],
      ]),
      NOW,
    );
    await translations.override(store.owner, 'de', 'a', 'Händler', NOW);
    expect(await translations.lookup(store.owner, 'de', ['a', 'b', 'c'])).toEqual(
      new Map([
        ['a', 'Händler'],
        ['b', 'Alt'],
      ]),
    );
    await translations.prune(store.owner, ['de'], ['a']);
    expect(await translations.lookup(store.owner, 'de', ['a', 'b'])).toEqual(
      new Map([['a', 'Händler']]),
    );
    await translations.prune(store.owner, [], []);
    expect(await translations.translated(store.owner, 'de')).toEqual(new Set(['a']));
    await translations.override(store.owner, 'de', 'a', null, NOW);
    expect(await translations.translated(store.owner, 'de')).toEqual(new Set());
  });

  it('languages: the config ones past the catalog language, capped by the plan', () => {
    const catalog = {
      config: { language: 'en', storefront: { languages: ['en', 'de', 'fr', 'de'] } },
    } as unknown as StoreCatalog;
    expect(translatedLanguages(catalog, 1)).toEqual(['de']);
    expect(translatedLanguages(catalog, 8)).toEqual(['de', 'fr']);
    expect(translatedLanguages(catalog, 0)).toEqual([]);
  });
});

describe('the translation runner (7, N21)', () => {
  function runner(data: Awaited<ReturnType<typeof setup>>, model: LlmProvider, maxUsd = '0.2') {
    return new TranslationRunner({
      translations: data.translations,
      jobs: data.jobs,
      model: { provider: model, price: PRICE, maxUsd },
      catalogFor: () => data.catalog(),
      languagesFor: async () => ['de'],
      holder: HOLDER,
      now: () => NOW,
    });
  }

  it('translates every missing string, picks up one that changed while it ran, then queues nothing', async () => {
    const data = await setup();
    let first = true;
    const model = fakeTranslator(() => {
      if (first) {
        first = false;
        data.setCatalog(
          new StoreCatalog(
            data.catalog().config,
            undefined,
            [...data.catalog().items.values(), itemFor('bun', 'Bun', '')],
            [],
            { schema: SCHEMA },
          ),
        );
      }
    });
    const run = runner(data, model);
    expect(await run.enqueueFor(data.store.owner)).toEqual(['de']);
    expect(await run.tick()).toBe(true);
    expect(model.calls).toBe(2);
    const all = catalogStrings(data.catalog());
    const have = await data.translations.lookup(data.store.owner, 'de', [...all.keys()]);
    expect(have.get(contentHash('Bun'))).toBe('DE Bun');
    expect(have.get(contentHash('Allergens'))).toBe('DE Allergens');
    expect(have.size).toBe(all.size);
    expect(await run.enqueueFor(data.store.owner)).toEqual([]);
    expect((await data.jobs.used(data.store.owner, NOW)).spent).toBe('0.0022');
  });

  it('stops at its cap and leaves the rest for the next run', async () => {
    const data = await setup();
    const model = fakeTranslator(() => {
      data.setCatalog(
        new StoreCatalog(
          data.catalog().config,
          undefined,
          [
            ...data.catalog().items.values(),
            itemFor(`x${model.calls}`, `Extra ${model.calls}`, ''),
          ],
          [],
          { schema: SCHEMA },
        ),
      );
    });
    // The cap fits the first call's full estimate (reserved, never clamped) beside the room kept
    // for its canary (the cheapest one it could pick, before any evidence, 5.8 F3) but, once that
    // call is charged, not another one: learned from what an uncapped run reserves for its first
    // call.
    const probe = await setup();
    const reserved: string[] = [];
    const reserve = probe.jobs.reserve.bind(probe.jobs);
    probe.jobs.reserve = async (attempt, amount, ...rest) => {
      reserved.push(amount);
      return reserve(attempt, amount, ...rest);
    };
    const probeRun = runner(probe, fakeTranslator(), '1');
    await probeRun.enqueueFor(probe.store.owner);
    await probeRun.tick();
    const [firstEstimate] = reserved;
    if (firstEstimate === undefined) {
      throw new Error('the uncapped run reserved nothing');
    }
    const canaryRoom = [...catalogStrings(data.catalog())]
      .map(
        ([hash, text]) =>
          buildTranslationCall({
            price: PRICE,
            sources: [{ id: hash, text }],
            from: CONFIG_FOR_TESTS.language,
            to: 'de',
          }).estimate,
      )
      .reduce((cheapest, estimate) => (estimate.lessThan(cheapest) ? estimate : cheapest));
    const cap = new Decimal(firstEstimate).plus(canaryRoom).plus('0.0001').toString();
    const run = runner(data, model, cap);
    await run.enqueueFor(data.store.owner);
    await run.tick();
    expect(model.calls).toBe(1);
    expect(await run.enqueueFor(data.store.owner)).toEqual(['de']);
  });
});

describe('the storefront in another language (7)', () => {
  it('serves cards, fields and the header in an allowed language, as written otherwise', async () => {
    const data = await setup();
    const storefront = new StorefrontDirectory(data.seeded.db);
    await storefront.setSlug(data.store.owner, 'cafe', NOW, { limited: false });
    const catalog = new StoreCatalog(
      {
        ...data.catalog().config,
        storefront: { handoff: 'link', languages: ['de'], listTotal: true },
      },
      undefined,
      [...data.catalog().items.values()],
      [],
      { schema: SCHEMA },
    );
    await data.translations.override(data.store.owner, 'de', contentHash('Soup'), 'Suppe', NOW);
    await data.translations.override(
      data.store.owner,
      'de',
      contentHash('Allergens'),
      'Allergene',
      NOW,
    );
    await data.translations.override(data.store.owner, 'de', contentHash('Milk'), 'Milch', NOW);
    const api = createStorefrontApi({
      lookupSlug: (slug, now) => storefront.lookupSlug(slug, now),
      store: (owner) => data.seeded.state.store(owner),
      catalogFor: () => catalog,
      sideFor: () => ({ schema: { schema: SCHEMA, hash: '', newStrictNames: [] }, productKey: '' }),
      isUnservable: () => false,
      report: async () => undefined,
      languagesFor: async () => ['de'],
      lookup: (owner, lang, hashes) => data.translations.lookup(owner, lang, hashes),
      secretKey: new Uint8Array(32),
      now: () => NOW,
    });
    const get = async (path: string) =>
      (await (
        await api({ request: new Request(`http://internal${path}`), clientAddress: '203.0.113.9' })
      )?.json()) as {
        store: { lang: string; languages: string[] };
        schema: { fields: { label: string; values: { label: string }[] }[] };
        items: { d: string; title: string; summary: string }[];
      };
    const german = await get('/v1/storefront/cafe?lang=de');
    expect(german.store).toMatchObject({ lang: 'de', languages: ['en', 'de'] });
    expect(german.schema.fields[0]).toMatchObject({
      label: 'Allergene',
      values: [{ label: 'Milch' }],
    });
    expect(german.items.find((item) => item.d === 'soup')?.title).toBe('Suppe');
    // A string with no translation stays as written.
    expect(german.items.find((item) => item.d === 'tea')?.title).toBe('Tea');
    const french = await get('/v1/storefront/cafe?lang=fr');
    expect(french.store.lang).toBe('en');
    expect(french.items.find((item) => item.d === 'soup')?.title).toBe('Soup');
  });
});

describe('translation admin routes (7, m7)', () => {
  it('lists every string with its machine and merchant translation, and sets the merchant one', async () => {
    const data = await setup();
    data.setCatalog(
      new StoreCatalog(
        {
          ...data.catalog().config,
          storefront: { handoff: 'link', languages: ['en', 'de'], listTotal: true },
        },
        undefined,
        [...data.catalog().items.values()],
        [],
        { schema: SCHEMA },
      ),
    );
    const { createAdminApi } = await import('../src/admin/api');
    const { KIND_HTTP_AUTH, sha256Hex } = await import('../src/admin/nip98');
    const { ConnectorService } = await import('../src/connectors/service');
    const { ShopRateLimiter } = await import('../src/connectors/http');
    const { finalizeEvent, generateSecretKey } = await import('nostr-tools/pure');
    const client = { query: async () => [], publish: async () => undefined };
    const api = createAdminApi({
      directory: data.seeded.directory,
      publicBase: 'https://api.askr.test',
      syncClient: client,
      storeEventsChanged: () => undefined,
      connectors: new ConnectorService({
        directory: data.seeded.directory,
        holder: HOLDER,
        client,
        configFor: () => undefined,
        limiter: new ShopRateLimiter(0),
      }),
      storefront: {
        directory: new StorefrontDirectory(data.seeded.db),
        sideFor: () => undefined,
        reloadStore: () => undefined,
        catalogFor: () => data.catalog(),
        translations: data.translations,
      } as never,
      now: () => NOW,
    });
    const call = async (method: string, path: string, body?: unknown) => {
      const text = body === undefined ? '' : JSON.stringify(body);
      const event = finalizeEvent(
        {
          kind: KIND_HTTP_AUTH,
          created_at: NOW,
          tags: [
            ['u', `https://api.askr.test${path}`],
            ['method', method],
            ...(text ? [['payload', sha256Hex(text)]] : []),
            ['nonce', Buffer.from(generateSecretKey()).toString('hex')],
          ],
          content: '',
        },
        data.store.ownerSecret,
      );
      const response = await api({
        request: new Request(`http://internal${path}`, {
          method,
          headers: {
            authorization: `Nostr ${Buffer.from(JSON.stringify(event)).toString('base64')}`,
          },
          ...(text ? { body: text } : {}),
        }),
        clientAddress: '203.0.113.9',
      });
      return {
        status: response?.status,
        body: (await response?.json()) as Record<string, unknown>,
      };
    };
    const soup = contentHash('Soup');
    // Only a language the storefront shows, past the catalog's own.
    for (const lang of ['fr', 'en']) {
      expect(
        await call('PUT', `/v1/admin/translations/${lang}`, { hash: soup, text: 'Suppe' }),
      ).toEqual({ status: 404, body: { error: 'language_not_shown' } });
    }
    expect(await data.translations.listing(data.store.owner, 'fr')).toEqual([]);
    expect(
      (await call('PUT', '/v1/admin/translations/de', { hash: soup, text: 'Suppe' })).status,
    ).toBe(200);
    const listed = await call('GET', '/v1/admin/translations/de');
    const strings = listed.body.strings as { hash: string; text: string; override?: string }[];
    expect(strings.find((entry) => entry.hash === soup)).toEqual({
      hash: soup,
      text: 'Soup',
      override: 'Suppe',
    });
    expect(strings.map((entry) => entry.text)).toContain('Milk');
    // A machine row that kept its source text for a changed number is marked for the admin.
    const milk = contentHash('Milk');
    await data.seeded.db.query(
      `insert into translations (owner, lang, content_hash, text, created_at, kept_source)
       values ($1, 'de', $2, 'Milk', $3, true)`,
      [data.store.owner, milk, NOW],
    );
    const relisted = (await call('GET', '/v1/admin/translations/de')).body.strings as {
      hash: string;
    }[];
    expect(relisted.find((entry) => entry.hash === milk)).toEqual({
      hash: milk,
      text: 'Milk',
      machine: 'Milk',
      keptSource: true,
    });
    expect(
      (await call('PUT', '/v1/admin/translations/de', { hash: 'a'.repeat(64), text: 'X' })).status,
    ).toBe(404);
    expect((await call('PUT', '/v1/admin/translations/de', { hash: soup })).status).toBe(400);
    expect(
      (await call('PUT', '/v1/admin/translations/de', { hash: soup, text: null })).status,
    ).toBe(200);
    expect(await data.translations.lookup(data.store.owner, 'de', [soup])).toEqual(new Map());
  });
});
