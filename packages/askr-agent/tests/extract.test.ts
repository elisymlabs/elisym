import { FieldSchemaInputSchema, effectiveFieldSchema } from '@elisym/askr';
import { describe, expect, it } from 'vitest';
import { extractItems } from '../src/extract';
import { createAnthropicProvider } from '../src/llm/anthropic';
import { createOpenAiCompatibleProvider } from '../src/llm/openai-compatible';
import type { LlmProvider, TurnRequest, TurnResponse } from '../src/llm/types';

const PRICE = { input: '1', cachedInput: '0.1', cacheWrite: '1.25', output: '5' };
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

function stub(text: string, stopReason = 'end_turn'): LlmProvider & { requests: TurnRequest[] } {
  const requests: TurnRequest[] = [];
  return {
    model: 'stub',
    requests,
    async turn(request): Promise<TurnResponse> {
      requests.push(request);
      return {
        text,
        toolCalls: [],
        usage: { inputTokens: 1_000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 200 },
        stopReason,
      };
    },
  };
}

const UNITS = [
  { ref: { kind: 'row' as const, file: 0, row: 1 }, text: 'Latte, 4.50, contains milk' },
  { ref: { kind: 'row' as const, file: 0, row: 2 }, text: 'Espresso, 2.00' },
];

describe('extractItems (5.3)', () => {
  it('maps each item to the unit it named, with plain prices and the call cost', async () => {
    const provider = stub(
      '```json\n{"items": [' +
        '{"title": " Latte ", "price": "4,50", "unit": 0, "attrs": [{"name": "allergens", "values": ["milk"], "evidence": "contains milk"}]},' +
        '{"title": "Espresso", "price": 2, "unit": 1, "topics": ["Coffee"]},' +
        '{"title": "Ghost", "unit": 9},' +
        '{"price": "1"}' +
        ']}\n```',
    );
    const result = await extractItems({
      provider,
      price: PRICE,
      source: { kind: 'text', units: UNITS },
      schema: SCHEMA,
      language: 'en',
      currency: 'EUR',
    });
    expect(result.items).toEqual([
      {
        title: 'Latte',
        price: '4.5',
        topics: [],
        attrs: [{ name: 'allergens', values: ['milk'], evidence: 'contains milk' }],
        sourceRef: { kind: 'row', file: 0, row: 1 },
      },
      {
        title: 'Espresso',
        price: '2',
        topics: ['Coffee'],
        attrs: [],
        sourceRef: { kind: 'row', file: 0, row: 2 },
      },
    ]);
    // An unknown unit and a nameless item are dropped, never guessed.
    expect(result.dropped).toBe(2);
    expect(result.cost.toString()).toBe('0.002');
    const [request] = provider.requests;
    const prompt = JSON.stringify(request?.messages);
    expect(prompt).toContain('[0] Latte, 4.50, contains milk');
    expect(prompt).toContain('allergens (Allergens) multi-enum, strict: milk=Milk');
    expect(request?.tools).toEqual([]);
    expect(request?.system[0]?.text).toContain('Never infer a strict value');
  });

  it('an image is one source: every item points at it', async () => {
    const provider = stub('{"items": [{"title": "Soup", "price": "5"}]}');
    const result = await extractItems({
      provider,
      price: PRICE,
      source: {
        kind: 'image',
        ref: { kind: 'image', file: 2, page: 1 },
        mediaType: 'image/jpeg',
        data: 'AAAA',
      },
      schema: SCHEMA,
      language: 'en',
      currency: 'EUR',
    });
    expect(result.items[0]?.sourceRef).toEqual({ kind: 'image', file: 2, page: 1 });
    expect(provider.requests[0]?.messages[0]?.content.at(-1)).toEqual({
      type: 'image',
      mediaType: 'image/jpeg',
      data: 'AAAA',
    });
  });

  it('fails on a cut answer or one that is not the JSON asked for', async () => {
    const run = (text: string, stop?: string) =>
      extractItems({
        provider: stub(text, stop),
        price: PRICE,
        source: { kind: 'text', units: UNITS },
        schema: SCHEMA,
        language: 'en',
        currency: 'EUR',
      });
    await expect(run('{"items": [', 'max_tokens')).rejects.toThrow(/stopped/);
    await expect(run('Sorry, I cannot.')).rejects.toThrow(/not the JSON/);
    await expect(run('{"products": []}')).rejects.toThrow(/not the JSON/);
  });
});

describe('image blocks in the adapters (5.3)', () => {
  function capture() {
    const bodies: Record<string, unknown>[] = [];
    const fetcher = async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          content: [{ type: 'text', text: '{}' }],
          choices: [{ message: { content: '{}' }, finish_reason: 'stop' }],
          usage: {},
          stop_reason: 'end_turn',
        }),
        { status: 200 },
      );
    };
    return { bodies, fetcher: fetcher as typeof fetch };
  }
  const request: TurnRequest = {
    system: [{ text: 'rules' }],
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'read this' },
          { type: 'image', mediaType: 'image/png', data: 'iVBO' },
        ],
      },
    ],
    tools: [],
    maxTokens: 100,
  };

  it('Anthropic gets a base64 image source', async () => {
    const { bodies, fetcher } = capture();
    await createAnthropicProvider({ apiKey: 'k', model: 'm', fetch: fetcher }).turn(request);
    const messages = bodies[0]?.messages as { content: unknown[] }[];
    expect(messages[0]?.content[1]).toEqual({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'iVBO' },
    });
  });

  it('OpenAI-compatible gets a data URL part after the text', async () => {
    const { bodies, fetcher } = capture();
    await createOpenAiCompatibleProvider({
      apiKey: 'k',
      model: 'm',
      baseUrl: 'https://example.test/v1',
      fetch: fetcher,
    }).turn(request);
    const messages = bodies[0]?.messages as { role: string; content: unknown }[];
    expect(messages.find((message) => message.role === 'user')?.content).toEqual([
      { type: 'text', text: 'read this' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBO' } },
    ]);
  });
});
