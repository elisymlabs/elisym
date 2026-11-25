import {
  type CatalogItem,
  type FieldSchemaInput,
  FieldSchemaInputSchema,
  effectiveFieldSchema,
} from '@elisym/askr';
import { describe, expect, it } from 'vitest';
import { StoreCatalog } from '../src/catalog/store-catalog';
import { createAnthropicProvider } from '../src/llm/anthropic';
import { executeTool, newTurnState } from '../src/tools';
import { CONFIG, item, toolCall } from './fixtures';

const SCHEMA_INPUT: FieldSchemaInput = {
  fields: [
    // Declared before the strict one: rank, not order, puts the strict one first.
    { name: 'weight', label: 'Weight', type: 'number', unit: 'g', onCard: true },
    {
      name: 'allergens',
      label: 'Allergens',
      type: 'multi-enum',
      strict: true,
      onCard: true,
      values: [
        { id: 'nuts', label: 'Nuts' },
        { id: 'milk', label: 'Milk' },
      ],
    },
    { name: 'spicy', label: 'Spicy', type: 'bool' },
    { name: 'halal', label: 'Halal', type: 'bool', strict: true },
    // A label equal to another field's name.
    {
      name: 'origin',
      label: 'kind',
      type: 'enum',
      values: [{ id: 'peru', label: 'Peru' }],
    },
    {
      name: 'kind',
      label: 'Kind',
      type: 'enum',
      values: [
        { id: 'tea', label: 'Tea' },
        { id: 'coffee', label: 'Coffee' },
      ],
    },
  ],
};
const SCHEMA = effectiveFieldSchema(FieldSchemaInputSchema.parse(SCHEMA_INPUT));
const FIELD_NAMES = SCHEMA.fields.map((field) => field.name);

function dish(d: string, attrs: { name: string; value: string }[]) {
  return item({
    d,
    title: `Dish ${d}`,
    price: { amount: '10', currency: 'USD' },
    attrs,
    fieldNames: FIELD_NAMES,
  });
}

const DISH = dish('a', [
  { name: 'weight', value: '250' },
  { name: 'allergens', value: 'milk' },
  { name: 'spicy', value: 'yes' },
  { name: 'halal', value: 'yes' },
  { name: 'kind', value: 'tea' },
  { name: 'origin', value: 'peru' },
  { name: 'note', value: 'free text' },
]);

function catalogOf(items: CatalogItem[], schema = SCHEMA, storefrontBase?: string) {
  return new StoreCatalog(CONFIG, undefined, items, [], {
    schema,
    ...(storefrontBase === undefined ? {} : { storefrontBase }),
  });
}

describe('attrLines (4.4)', () => {
  it('puts strict fields first among onCard ones, then among the rest', () => {
    const lines = catalogOf([DISH]).attrLines(DISH, 10);
    expect(lines.map((line) => line.name)).toEqual([
      'Allergens',
      'Weight',
      'Halal',
      'Spicy',
      'kind',
      'Kind',
      'note',
    ]);
  });

  it('leaves strict fields out with strict: false', () => {
    const lines = catalogOf([DISH]).attrLines(DISH, 10, { strict: false });
    expect(lines.map((line) => line.name)).toEqual(['Weight', 'Spicy', 'kind', 'Kind', 'note']);
  });
});

describe('an empty schema is no schema (N13)', () => {
  it('reads the store as before', () => {
    const catalog = catalogOf([DISH], { fields: [], undefinedStrict: [] });
    expect(catalog.schema).toBeUndefined();
    expect(catalog.hasStrictFields()).toBe(false);
    expect(catalog.viewOf(DISH)).toEqual({ fields: [], freeAttrs: DISH.attrs });
    expect(catalogOf([DISH]).schema).toBe(SCHEMA);
  });
});

describe('fields filter names (4.4)', () => {
  it('takes a field by its name before another field by its label', () => {
    const coffee = dish('b', [
      { name: 'kind', value: 'coffee' },
      { name: 'origin', value: 'peru' },
    ]);
    const catalog = catalogOf([DISH, coffee]);
    const outcome = executeTool(
      catalog,
      newTurnState(new Set(), []),
      toolCall('search_products', {
        query: '',
        filters: { fields: { kind: { any: ['coffee'] } } },
        limit: 12,
      }),
    );
    const parsed = JSON.parse(outcome.content) as { results: { id: string }[]; notes?: string[] };
    expect(parsed.notes).toBeUndefined();
    expect(parsed.results.map((result) => result.id)).toEqual(['b']);
    // In another case, still the name first.
    const upper = executeTool(
      catalog,
      newTurnState(new Set(), []),
      toolCall('search_products', {
        query: '',
        filters: { fields: { KIND: { any: ['tea'] } } },
        limit: 12,
      }),
    );
    expect(
      (JSON.parse(upper.content) as { results: { id: string }[] }).results.map(
        (result) => result.id,
      ),
    ).toEqual(['a']);
  });
});

describe('storefront product pages', () => {
  const BASE = 'https://askr.elisym.network/s/cafe';

  it('never resolves a nested path under /p/, even to a d holding a slash', () => {
    // A hand-made item: no listing's d holds a slash, so only the path check stands here.
    const nested: CatalogItem = { ...DISH, d: 'own/extra' };
    const catalog = catalogOf([nested, DISH], SCHEMA, BASE);
    expect(catalog.itemForPage(`${BASE}/p/own/extra`)).toBeUndefined();
    expect(catalog.itemForPage(`${BASE}/p/a`)?.d).toBe('a');
  });
});

describe('the Anthropic adapter', () => {
  it('passes an image block with its media type', async () => {
    const bodies: Record<string, unknown>[] = [];
    const provider = createAnthropicProvider({
      apiKey: 'k',
      model: 'claude-haiku-5-5',
      fetch: async (_input, init) => {
        bodies.push(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
        return new Response(
          JSON.stringify({
            content: [{ type: 'text', text: 'ok' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
        );
      },
    });
    await provider.turn({
      system: [{ text: 'S' }],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', mediaType: 'image/png', data: 'AAAA' },
            { type: 'text', text: 'what is this' },
          ],
        },
      ],
      tools: [],
      maxTokens: 100,
    });
    const messages = bodies[0]?.messages as { content: Record<string, unknown>[] }[];
    expect(messages[0]?.content[0]).toEqual({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'AAAA' },
    });
  });
});
