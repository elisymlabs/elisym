import {
  smallestExtractionEstimate,
  smallestFullAnswerExtractionEstimate,
  smallestImageExtractionEstimate,
  smallestTranslationEstimate,
} from '@elisym/askr-agent';
import Decimal from 'decimal.js-light';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_IMPORT_MAX_USD,
  DEFAULT_TRANSLATION_MAX_USD,
  jobModelFromEnv,
} from '../src/config';

const PRICES = {
  ASKR_IMPORT_PRICE_INPUT: '3',
  ASKR_IMPORT_PRICE_CACHED_INPUT: '0.3',
  ASKR_IMPORT_PRICE_CACHE_WRITE: '3.75',
  ASKR_IMPORT_PRICE_OUTPUT: '15',
};
const ANTHROPIC = { ASKR_IMPORT_MODEL: 'claude-test', ANTHROPIC_API_KEY: 'sk-test', ...PRICES };

describe('the job model from the environment (5.3, 5.8)', () => {
  it('none set: no job model; an empty value counts as unset', () => {
    expect(jobModelFromEnv({})).toBeUndefined();
    expect(jobModelFromEnv({ ASKR_IMPORT_MODEL: '', ASKR_IMPORT_OPENROUTER_MODEL: '' })).toBe(
      undefined,
    );
  });

  it('refuses both models at once', () => {
    expect(() =>
      jobModelFromEnv({ ...ANTHROPIC, ASKR_IMPORT_OPENROUTER_MODEL: 'some/model' }),
    ).toThrow(/not both/);
  });

  it('refuses a model without its key', () => {
    const { ANTHROPIC_API_KEY: _key, ...keyless } = ANTHROPIC;
    expect(() => jobModelFromEnv(keyless)).toThrow(/ANTHROPIC_API_KEY is required/);
    expect(() =>
      jobModelFromEnv({
        ...PRICES,
        ASKR_IMPORT_OPENROUTER_MODEL: 'some/model',
        ASKR_IMPORT_OPENROUTER_PROVIDERS: 'together',
      }),
    ).toThrow(/OPENROUTER_API_KEY is required/);
  });

  it('refuses a missing or a zero price', () => {
    for (const name of Object.keys(PRICES)) {
      const env: Record<string, string | undefined> = { ...ANTHROPIC };
      delete env[name];
      expect(() => jobModelFromEnv(env)).toThrow(new RegExp(`${name} is required`));
    }
    expect(() => jobModelFromEnv({ ...ANTHROPIC, ASKR_IMPORT_PRICE_OUTPUT: '0' })).toThrow(
      /above zero/,
    );
  });

  it('takes the default caps, or the ones set', () => {
    expect(jobModelFromEnv(ANTHROPIC)).toEqual({
      model: { kind: 'anthropic', apiKey: 'sk-test', model: 'claude-test' },
      price: { input: '3', cachedInput: '0.3', cacheWrite: '3.75', output: '15' },
      importMaxUsd: DEFAULT_IMPORT_MAX_USD,
      translationMaxUsd: DEFAULT_TRANSLATION_MAX_USD,
    });
    expect([DEFAULT_IMPORT_MAX_USD, DEFAULT_TRANSLATION_MAX_USD]).toEqual(['0.5', '0.2']);
    const set = jobModelFromEnv({
      ...ANTHROPIC,
      ASKR_IMPORT_MAX_USD: '2',
      ASKR_TRANSLATION_MAX_USD: '1.5',
    });
    expect([set?.importMaxUsd, set?.translationMaxUsd]).toEqual(['2', '1.5']);
    expect(() => jobModelFromEnv({ ...ANTHROPIC, ASKR_TRANSLATION_MAX_USD: '0' })).toThrow(
      /ASKR_TRANSLATION_MAX_USD/,
    );
  });

  it('refuses a cap below the call it must hold at the configured prices (5.8)', () => {
    const price = { input: '5', cachedInput: '0.5', cacheWrite: '6.25', output: '25' };
    const env = {
      ...ANTHROPIC,
      ASKR_IMPORT_PRICE_INPUT: '5',
      ASKR_IMPORT_PRICE_CACHED_INPUT: '0.5',
      ASKR_IMPORT_PRICE_CACHE_WRITE: '6.25',
      ASKR_IMPORT_PRICE_OUTPUT: '25',
    };
    // An import's floor is a photo read again at the full answer cap (6 000 image tokens, a
    // 16 000 answer cap), above its first call and any text call: a cut photo or page can always
    // be read again within the cap.
    const extraction = smallestFullAnswerExtractionEstimate(price);
    const translation = smallestTranslationEstimate(price);
    expect(extraction.greaterThan(smallestImageExtractionEstimate(price))).toBe(true);
    expect(extraction.greaterThan(smallestExtractionEstimate(price))).toBe(true);
    // At least the answer caps at the output price: 16 000 and 512 tokens at 25 a million.
    expect(extraction.greaterThan('0.4')).toBe(true);
    expect(translation.greaterThan('0.0128')).toBe(true);
    // The defaults hold one call at these prices.
    expect(jobModelFromEnv(env)).toMatchObject({ importMaxUsd: '0.5', translationMaxUsd: '0.2' });
    // A cap exactly at the smallest estimate is taken; one a nanodollar below is refused.
    const atImport = extraction.toString();
    const atTranslation = translation.toString();
    expect(
      jobModelFromEnv({
        ...env,
        ASKR_IMPORT_MAX_USD: atImport,
        ASKR_TRANSLATION_MAX_USD: atTranslation,
      }),
    ).toMatchObject({ importMaxUsd: atImport, translationMaxUsd: atTranslation });
    const below = (value: Decimal) => value.minus('0.000000001').toString();
    expect(() => jobModelFromEnv({ ...env, ASKR_IMPORT_MAX_USD: below(extraction) })).toThrow(
      /ASKR_IMPORT_MAX_USD .* is below the smallest import call's estimate at its full answer cap/,
    );
    expect(() => jobModelFromEnv({ ...env, ASKR_TRANSLATION_MAX_USD: below(translation) })).toThrow(
      /ASKR_TRANSLATION_MAX_USD .* is below the smallest translation call's estimate/,
    );
    // Dearer output prices raise the floor: a 0.03 translation cap holds a call at 25, not at 50.
    expect(jobModelFromEnv({ ...env, ASKR_TRANSLATION_MAX_USD: '0.03' })?.translationMaxUsd).toBe(
      '0.03',
    );
    expect(() =>
      jobModelFromEnv({
        ...env,
        ASKR_IMPORT_PRICE_OUTPUT: '50',
        ASKR_IMPORT_MAX_USD: '1',
        ASKR_TRANSLATION_MAX_USD: '0.03',
      }),
    ).toThrow(/ASKR_TRANSLATION_MAX_USD/);
    // At 50 the default import cap no longer holds a photo read at the full answer cap.
    expect(() => jobModelFromEnv({ ...env, ASKR_IMPORT_PRICE_OUTPUT: '50' })).toThrow(
      /ASKR_IMPORT_MAX_USD \(0\.5\) is below the smallest import call's estimate at its full answer cap/,
    );
  });

  it('an OpenRouter model names its hosts', () => {
    const model = jobModelFromEnv({
      ...PRICES,
      ASKR_IMPORT_OPENROUTER_MODEL: 'some/model',
      OPENROUTER_API_KEY: 'or-test',
      ASKR_IMPORT_OPENROUTER_PROVIDERS: 'together',
    });
    expect(model?.model).toMatchObject({ kind: 'openrouter', model: 'some/model' });
  });
});
