import { FieldSchemaInputSchema, effectiveFieldSchema } from '@elisym/askr';
import Decimal from 'decimal.js-light';
import { describe, expect, it } from 'vitest';
import { estimateExtractionCost, extractItems } from '../src/extract';
import {
  BLOCK_FRAME_TOKENS,
  IMAGE_INPUT_TOKENS,
  MESSAGE_FRAME_TOKENS,
  estimateTurnCost,
  maxInputTokens,
} from '../src/llm/estimate';
import type { LlmProvider, TurnRequest } from '../src/llm/types';
import { estimateTranslationCost, translateStrings } from '../src/translate';

const PRICE = { input: '3', cachedInput: '0.3', cacheWrite: '3.75', output: '15' };
const SCHEMA = effectiveFieldSchema(FieldSchemaInputSchema.parse({ fields: [] }));

/** A provider that records each request and answers with `text`. */
function recorder(text: string): LlmProvider & { requests: TurnRequest[] } {
  const requests: TurnRequest[] = [];
  return {
    model: 'stub',
    requests,
    async turn(request) {
      requests.push(request);
      return {
        text,
        toolCalls: [],
        usage: { inputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1 },
        stopReason: 'end_turn',
      };
    },
  };
}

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
    // not text. One message (16) and three blocks, the system one included (8 each): 40 more.
    expect(MESSAGE_FRAME_TOKENS).toBe(16);
    expect(BLOCK_FRAME_TOKENS).toBe(8);
    expect(maxInputTokens(request)).toBe(9 + IMAGE_INPUT_TOKENS + 16 + 3 * 8);
  });

  it('counts tool specs, tool calls and tool results, each with its block margin', () => {
    const request = {
      system: [],
      messages: [
        {
          role: 'assistant' as const,
          content: [{ type: 'tool_use' as const, id: 't1', name: 'go', input: { q: 'ab' } }],
        },
        {
          role: 'user' as const,
          content: [{ type: 'tool_result' as const, toolUseId: 't1', content: 'result' }],
        },
      ],
      tools: [
        {
          name: 'go',
          description: 'Find',
          inputSchema: { type: 'object' as const, properties: {} },
        },
      ],
    };
    const schema = JSON.stringify({ type: 'object', properties: {} });
    // The tool spec: 'go' + 'Find' + its schema; the call: 'go' + '{"q":"ab"}'; the result:
    // 'result'. Two messages (16 each), three blocks (the spec and two content blocks, 8 each).
    const bytes = 2 + 4 + schema.length + 2 + '{"q":"ab"}'.length + 'result'.length;
    expect(maxInputTokens(request)).toBe(bytes + 2 * 16 + 3 * 8);
  });

  it('prices the most input tokens at the cache-write price when it is dearer, and max_tokens', () => {
    const request = { system: [{ text: 'ab' }], messages: [], tools: [], maxTokens: 1_000 };
    // 2 tokens and one block margin (8) at 3.75 USD a million (cache write, dearer than input 3)
    // plus 1 000 at 15.
    const expected = new Decimal(10)
      .times('3.75')
      .plus(new Decimal(1_000).times('15'))
      .div(1_000_000);
    expect(expected.toString()).toBe('0.0150375');
    expect(estimateTurnCost(request, PRICE).toString()).toBe(expected.toString());
  });

  it('prices the most input tokens at the input price when cache write is cheaper', () => {
    const request = { system: [{ text: 'ab' }], messages: [], tools: [], maxTokens: 1_000 };
    const price = { input: '3', cachedInput: '0.3', cacheWrite: '2', output: '15' };
    // 2 tokens and one block margin (8) at 3 USD a million plus 1 000 at 15.
    const expected = new Decimal(10).times('3').plus(new Decimal(1_000).times('15')).div(1_000_000);
    expect(expected.toString()).toBe('0.01503');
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
    }).estimate;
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
    }).estimate;
    expect(text.greaterThan('0.24')).toBe(true);
    expect(text.lessThan('0.25')).toBe(true);
    expect(image.minus(text).greaterThan('0.017')).toBe(true);
  });

  it('a translation with nothing to send costs nothing; one to send reserves its 8 000 answer tokens', () => {
    expect(
      estimateTranslationCost({
        price: PRICE,
        sources: [],
        from: 'en',
        to: 'de',
      }).estimate.toString(),
    ).toBe('0');
    const one = estimateTranslationCost({
      price: PRICE,
      sources: [{ id: 'a', text: 'Soup' }],
      from: 'en',
      to: 'de',
    }).estimate;
    expect(one.greaterThan('0.12')).toBe(true);
    expect(one.lessThan('0.13')).toBe(true);
  });

  it('the request sent is the very request estimated, for an extraction and a translation', async () => {
    const extraction = estimateExtractionCost({
      price: PRICE,
      source: {
        kind: 'text',
        units: [{ ref: { kind: 'lines', file: 0, from: 0, to: 0 }, text: 'Soup 5' }],
      },
      schema: SCHEMA,
      language: 'en',
      currency: 'USD',
    });
    const extractor = recorder('{"items": []}');
    await extractItems({ call: extraction, provider: extractor });
    expect(extractor.requests).toEqual([extraction.request]);
    expect(extraction.estimate.toString()).toBe(
      estimateTurnCost(extraction.request, PRICE).toString(),
    );

    const translation = estimateTranslationCost({
      price: PRICE,
      sources: [{ id: 'a', text: 'Soup' }],
      from: 'en',
      to: 'de',
    });
    const translator = recorder('{"translations": {"a": "Suppe"}}');
    await translateStrings({ call: translation, provider: translator });
    const sent = translation.request;
    if (sent === undefined) {
      throw new Error('no request');
    }
    expect(translator.requests).toEqual([sent]);
    expect(translation.estimate.toString()).toBe(estimateTurnCost(sent, PRICE).toString());
  });
});
