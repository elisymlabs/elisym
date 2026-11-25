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
