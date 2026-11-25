import { FieldSchemaInputSchema, effectiveFieldSchema } from '@elisym/askr';
import { describe, expect, it } from 'vitest';
import { estimateExtractionCost } from '../src/extract';
import { IMAGE_INPUT_TOKENS, estimateTurnCost, maxInputTokens } from '../src/llm/estimate';
import { estimateTranslationCost } from '../src/translate';

const PRICE = { input: '3', cachedInput: '0.3', cacheWrite: '3.75', output: '15' };
const SCHEMA = effectiveFieldSchema(FieldSchemaInputSchema.parse({ fields: [] }));

describe('one call estimate (5.8)', () => {
  it('counts UTF-8 bytes over 2, rounded up, and a fixed amount an image', () => {
    const request = {
      system: [{ text: 'abc' }],
      messages: [
        {
          role: 'user' as const,
          content: [
            // cspell:disable-next-line
            { type: 'text' as const, text: 'мёд' },
            { type: 'image' as const, mediaType: 'image/jpeg' as const, data: 'x'.repeat(10_000) },
          ],
        },
      ],
      tools: [],
    };
    // 3 + 6 bytes = 9, over 2 rounded up = 5; the image's base64 is not text.
    expect(maxInputTokens(request)).toBe(5 + IMAGE_INPUT_TOKENS);
  });

  it('prices the most input tokens and max_tokens, exactly', () => {
    const request = { system: [{ text: 'ab' }], messages: [], tools: [], maxTokens: 1_000 };
    // 1 token at 3 USD a million plus 1 000 at 15.
    expect(estimateTurnCost(request, PRICE).toString()).toBe('0.015003');
  });

  it('an extraction reserves its 16 000 answer tokens, and an image more than its text', () => {
    const text = estimateExtractionCost({
      price: PRICE,
      source: {
        kind: 'text',
        units: [{ ref: { kind: 'lines', file: 0, from: 0, to: 0 }, text: 'Soup 5' }],
      },
      schema: SCHEMA,
      language: 'en',
      currency: 'USD',
    });
    const image = estimateExtractionCost({
      price: PRICE,
      source: {
        kind: 'image',
        ref: { kind: 'image', file: 0 },
        mediaType: 'image/jpeg',
        data: 'AAAA',
      },
      schema: SCHEMA,
      language: 'en',
      currency: 'USD',
    });
    expect(text.greaterThan('0.24')).toBe(true);
    expect(text.lessThan('0.25')).toBe(true);
    expect(image.minus(text).greaterThan('0.017')).toBe(true);
  });

  it('a translation with nothing to send costs nothing; one to send reserves its 8 000 answer tokens', () => {
    expect(
      estimateTranslationCost({ price: PRICE, sources: [], from: 'en', to: 'de' }).toString(),
    ).toBe('0');
    const one = estimateTranslationCost({
      price: PRICE,
      sources: [{ id: 'a', text: 'Soup' }],
      from: 'en',
      to: 'de',
    });
    expect(one.greaterThan('0.12')).toBe(true);
    expect(one.lessThan('0.13')).toBe(true);
  });
});
