import { FieldSchemaInputSchema, effectiveFieldSchema } from '@elisym/askr';
import Decimal from 'decimal.js-light';
import { describe, expect, it } from 'vitest';
import { estimateExtractionCost } from '../src/extract';
import { IMAGE_INPUT_TOKENS, estimateTurnCost, maxInputTokens } from '../src/llm/estimate';
import { estimateTranslationCost } from '../src/translate';

const PRICE = { input: '3', cachedInput: '0.3', cacheWrite: '3.75', output: '15' };
const SCHEMA = effectiveFieldSchema(FieldSchemaInputSchema.parse({ fields: [] }));

describe('one call estimate (5.8)', () => {
  it('counts every UTF-8 byte as a token, and a fixed amount an image', () => {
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
    // 'abc' is 3 bytes, the three Cyrillic letters 2 bytes each: 9 tokens; the image's base64 is
    // not text.
    expect(maxInputTokens(request)).toBe(9 + IMAGE_INPUT_TOKENS);
  });

  it('prices the most input tokens at the cache-write price when it is dearer, and max_tokens', () => {
    const request = { system: [{ text: 'ab' }], messages: [], tools: [], maxTokens: 1_000 };
    // 2 tokens at 3.75 USD a million (cache write, dearer than input 3) plus 1 000 at 15.
    const expected = new Decimal(2)
      .times('3.75')
      .plus(new Decimal(1_000).times('15'))
      .div(1_000_000);
    expect(expected.toString()).toBe('0.0150075');
    expect(estimateTurnCost(request, PRICE).toString()).toBe(expected.toString());
  });

  it('prices the most input tokens at the input price when cache write is cheaper', () => {
    const request = { system: [{ text: 'ab' }], messages: [], tools: [], maxTokens: 1_000 };
    const price = { input: '3', cachedInput: '0.3', cacheWrite: '2', output: '15' };
    // 2 tokens at 3 USD a million plus 1 000 at 15.
    const expected = new Decimal(2).times('3').plus(new Decimal(1_000).times('15')).div(1_000_000);
    expect(expected.toString()).toBe('0.015006');
    expect(estimateTurnCost(request, price).toString()).toBe(expected.toString());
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
