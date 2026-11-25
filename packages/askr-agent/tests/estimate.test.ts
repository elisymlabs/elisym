import { FieldSchemaInputSchema, effectiveFieldSchema } from '@elisym/askr';
import Decimal from 'decimal.js-light';
import { describe, expect, it } from 'vitest';
import {
  EXTRACT_MAX_TOKENS,
  EXTRACT_MIN_TOKENS,
  ExtractionCutError,
  buildExtractionCall,
  extractItems,
  extractionMaxTokens,
  smallestExtractionEstimate,
  smallestFullAnswerExtractionEstimate,
  smallestImageExtractionEstimate,
} from '../src/extract';
import {
  BLOCK_FRAME_TOKENS,
  IMAGE_INPUT_TOKENS,
  MESSAGE_FRAME_TOKENS,
  TOOLS_PROMPT_TOKENS,
  estimateTurnCost,
  maxInputTokens,
} from '../src/llm/estimate';
import type { LlmProvider, TurnRequest } from '../src/llm/types';
import {
  TRANSLATE_MAX_TOKENS,
  TRANSLATE_MIN_TOKENS,
  buildTranslationCall,
  smallestTranslationEstimate,
  translateStrings,
  translationMaxTokens,
} from '../src/translate';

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
    // 'result'. Two messages (16 each), three blocks (the spec and two content blocks, 8 each),
    // and 1 000 once for the tool-use prompt the provider adds when tools are sent.
    const specBytes = 2 + 4 + schema.length;
    const messageBytes = 2 + '{"q":"ab"}'.length + 'result'.length;
    expect(TOOLS_PROMPT_TOKENS).toBe(1_000);
    expect(maxInputTokens(request)).toBe(specBytes + messageBytes + 2 * 16 + 3 * 8 + 1_000);
    // Two tool specs still add the tool-use prompt once; no tools, none.
    const twoTools = { ...request, tools: [...request.tools, ...request.tools] };
    expect(maxInputTokens(twoTools)).toBe(2 * specBytes + messageBytes + 2 * 16 + 4 * 8 + 1_000);
    expect(maxInputTokens({ ...request, tools: [] })).toBe(messageBytes + 2 * 16 + 2 * 8);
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

  it('prices the most input tokens at the cached-input price when it is the dearest', () => {
    const request = { system: [{ text: 'ab' }], messages: [], tools: [], maxTokens: 1_000 };
    const price = { input: '3', cachedInput: '5', cacheWrite: '4', output: '15' };
    // 2 tokens and one block margin (8) at 5 USD a million plus 1 000 at 15.
    const expected = new Decimal(10).times('5').plus(new Decimal(1_000).times('15')).div(1_000_000);
    expect(expected.toString()).toBe('0.01505');
    expect(estimateTurnCost(request, price).toString()).toBe(expected.toString());
  });

  it('prices the most input tokens at the input price when cache write is cheaper', () => {
    const request = { system: [{ text: 'ab' }], messages: [], tools: [], maxTokens: 1_000 };
    const price = { input: '3', cachedInput: '0.3', cacheWrite: '2', output: '15' };
    // 2 tokens and one block margin (8) at 3 USD a million plus 1 000 at 15.
    const expected = new Decimal(10).times('3').plus(new Decimal(1_000).times('15')).div(1_000_000);
    expect(expected.toString()).toBe('0.01503');
    expect(estimateTurnCost(request, price).toString()).toBe(expected.toString());
  });

  const unit = (text: string, line = 0) => ({
    ref: { kind: 'lines' as const, file: 0, from: line, to: line },
    text,
  });
  const extraction = (
    units: { ref: { kind: 'lines'; file: number; from: number; to: number }; text: string }[],
  ) =>
    buildExtractionCall({
      price: PRICE,
      source: { kind: 'text', units },
      schema: SCHEMA,
      language: 'en',
      currency: 'USD',
    });

  it("an extraction's answer cap follows its units: 400 + 120 and its characters a unit, in [1 000, 16 000]", () => {
    expect([EXTRACT_MIN_TOKENS, EXTRACT_MAX_TOKENS]).toEqual([1_000, 16_000]);
    // One short unit: 400 + 120 + 6 is under the floor.
    expect(extraction([unit('Soup 5')]).request.maxTokens).toBe(1_000);
    // Ten 100-character units: 400 + 10 * (120 + 100).
    const ten = Array.from({ length: 10 }, (_unused, index) => unit('x'.repeat(100), index));
    expect(extraction(ten).request.maxTokens).toBe(400 + 10 * 220);
    // 150 of them pass the ceiling.
    const many = Array.from({ length: 150 }, (_unused, index) => unit('x'.repeat(100), index));
    expect(extraction(many).request.maxTokens).toBe(16_000);
    expect(extractionMaxTokens({ kind: 'text', units: many })).toBe(16_000);
    // The estimate counts that cap at the output price: fewer units, a smaller estimate.
    const part = extraction(many.slice(0, 50));
    expect(part.request.maxTokens).toBe(400 + 50 * 220);
    expect(part.estimate.lessThan(extraction(many).estimate)).toBe(true);
    expect(part.estimate.toString()).toBe(estimateTurnCost(part.request, PRICE).toString());
  });

  it('an image cannot be split: its answer cap is a fixed 8 000', () => {
    const image = buildExtractionCall({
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
    expect(image.request.maxTokens).toBe(8_000);
    const text = extraction([unit('Soup 5')]).estimate;
    // Its 6 000 image tokens and 7 000 more answer tokens than one short unit.
    expect(image.estimate.minus(text).greaterThan('0.12')).toBe(true);
    expect(image.estimate.toString()).toBe(estimateTurnCost(image.request, PRICE).toString());
  });

  it("a translation's answer cap follows its masked strings: 4 tokens a character + 64 a string, in [512, 8 000]", () => {
    expect([TRANSLATE_MIN_TOKENS, TRANSLATE_MAX_TOKENS]).toEqual([512, 8_000]);
    expect(
      buildTranslationCall({
        price: PRICE,
        sources: [],
        from: 'en',
        to: 'de',
      }).estimate.toString(),
    ).toBe('0');
    const call = (sources: { id: string; text: string }[]) =>
      buildTranslationCall({ price: PRICE, sources, from: 'en', to: 'de' });
    expect(call([{ id: 'a', text: 'Soup' }]).request?.maxTokens).toBe(512);
    // Masked, "Soup 5" is "Soup ⟦1:5⟧" (10 characters): the placeholder counts as sent.
    const long = 'x'.repeat(300);
    expect(
      call([
        { id: 'a', text: long },
        { id: 'b', text: 'Soup 5' },
      ]).request?.maxTokens,
    ).toBe(4 * 300 + 64 + 4 * 10 + 64);
    expect(translationMaxTokens(['x'.repeat(5_000)])).toBe(8_000);
    // A half of a batch has a smaller cap, so a smaller estimate.
    const batch = Array.from({ length: 4 }, (_unused, index) => ({ id: `${index}`, text: long }));
    const whole = call(batch);
    const half = call(batch.slice(0, 2));
    expect(whole.request?.maxTokens).toBe(4 * (1_200 + 64));
    expect(half.request?.maxTokens).toBe(2 * (1_200 + 64));
    expect(half.estimate.lessThan(whole.estimate)).toBe(true);
    // Asked again in full (a cut single string), the cap is the ceiling, and so is the estimate.
    const full = buildTranslationCall({
      price: PRICE,
      sources: [{ id: 'a', text: 'Soup' }],
      from: 'en',
      to: 'de',
      fullAnswer: true,
    });
    if (full.request === undefined) {
      throw new Error('a string to send makes a request');
    }
    expect(full.request.maxTokens).toBe(TRANSLATE_MAX_TOKENS);
    expect(full.estimate.toString()).toBe(estimateTurnCost(full.request, PRICE).toString());
  });

  it("an extraction's unit counts as sent: cut at 4 000 characters and sanitized first", () => {
    // 5 000 characters are sent as 4 000 (3 999 and an ellipsis).
    expect(extraction([unit('x'.repeat(5_000))]).request.maxTokens).toBe(400 + 120 + 4_000);
    // NFKC folds the ligature "ﬃ" (one character) to "ffi" (three); invisible characters go.
    const folded = 'ﬃ'.repeat(1_000);
    expect(extraction([unit(folded)]).request.maxTokens).toBe(400 + 120 + 3_000);
    const invisible = 'a\u200b'.repeat(1_000);
    expect(extraction([unit(invisible)]).request.maxTokens).toBe(400 + 120 + 1_000);
  });

  it('a cut single unit or image is asked again with its answer cap at 16 000', () => {
    const again = buildExtractionCall({
      price: PRICE,
      source: { kind: 'text', units: [unit('Soup 5')] },
      schema: SCHEMA,
      language: 'en',
      currency: 'USD',
      fullAnswer: true,
    });
    expect(again.request.maxTokens).toBe(EXTRACT_MAX_TOKENS);
    expect(again.estimate.greaterThan(extraction([unit('Soup 5')]).estimate)).toBe(true);
    expect(again.estimate.toString()).toBe(estimateTurnCost(again.request, PRICE).toString());
  });

  it('the smallest call of each job, below any real one', () => {
    const extract = smallestExtractionEstimate(PRICE);
    const translate = smallestTranslationEstimate(PRICE);
    // At least the floor's answer tokens at the output price (15).
    expect(extract.greaterThan(new Decimal(1_000).times(15).div(1_000_000))).toBe(true);
    expect(translate.greaterThan(new Decimal(512).times(15).div(1_000_000))).toBe(true);
    expect(extract.lessThanOrEqualTo(extraction([unit('Soup 5')]).estimate)).toBe(true);
    const one = buildTranslationCall({
      price: PRICE,
      sources: [{ id: 'a'.repeat(64), text: 'Soup' }],
      from: 'en',
      to: 'de',
    }).estimate;
    expect(translate.lessThan(one)).toBe(true);
    // The smallest image call: its 6 000 image tokens and its 8 000 answer tokens.
    const image = smallestImageExtractionEstimate(PRICE);
    const floor = new Decimal(6_000).times('3.75').plus(new Decimal(8_000).times(15));
    expect(image.greaterThan(floor.div(1_000_000))).toBe(true);
    expect(image.greaterThan(extract)).toBe(true);
    // Read again at the full answer cap: an image's 8 000 more answer tokens, above a text unit's
    // 15 000 more (the image's input is the larger).
    const full = smallestFullAnswerExtractionEstimate(PRICE);
    expect(full.toString()).toBe(
      image.plus(new Decimal(EXTRACT_MAX_TOKENS - 8_000).times(15).div(1_000_000)).toString(),
    );
    expect(full.greaterThan(extract.plus(new Decimal(15_000).times(15).div(1_000_000)))).toBe(true);
  });

  it('an extraction answer cut at its token cap throws an ExtractionCutError with its price', async () => {
    const provider: LlmProvider = {
      model: 'stub',
      async turn() {
        return {
          text: '{"items": [',
          toolCalls: [],
          usage: { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1_000 },
          stopReason: 'max_tokens',
        };
      },
    };
    const error = await extractItems({ call: extraction([unit('Soup 5')]), provider }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ExtractionCutError);
    expect((error as ExtractionCutError).cost?.toString()).toBe('0.015');
  });

  it('the request sent is the very request estimated, for an extraction and a translation', async () => {
    const extraction = buildExtractionCall({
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

    const translation = buildTranslationCall({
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

  it('a call is unchanged after it is sent, even when its answer keeps a source', async () => {
    const extraction = buildExtractionCall({
      price: PRICE,
      source: {
        kind: 'text',
        units: [{ ref: { kind: 'lines', file: 0, from: 0, to: 0 }, text: 'Soup 5' }],
      },
      schema: SCHEMA,
      language: 'en',
      currency: 'USD',
    });
    const extractionBefore = JSON.stringify(extraction);
    await extractItems({ call: extraction, provider: recorder('{"items": []}') });
    expect(JSON.stringify(extraction)).toBe(extractionBefore);

    const translation = buildTranslationCall({
      price: PRICE,
      sources: [
        { id: 'a', text: 'Soup 5' },
        { id: 'b', text: 'Tea' },
      ],
      from: 'en',
      to: 'de',
    });
    const snapshot = () =>
      JSON.stringify({
        asked: [...translation.asked],
        keptSource: [...translation.keptSource],
        request: translation.request,
        price: translation.price,
        estimate: translation.estimate.toString(),
      });
    const before = snapshot();
    // 'a' loses its number: the result keeps its source, the call's own set stays as it was.
    const result = await translateStrings({
      call: translation,
      provider: recorder('{"translations": {"a": "Suppe", "b": "Tee"}}'),
    });
    expect([...result.keptSource]).toEqual(['a']);
    expect(translation.keptSource.size).toBe(0);
    expect(snapshot()).toBe(before);
  });
});
