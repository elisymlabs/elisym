import {
  type CatalogItemInput,
  type FieldSchemaInput,
  FieldSchemaInputSchema,
  effectiveFieldSchema,
  productPageUrl,
} from '@elisym/askr';
import { describe, expect, it } from 'vitest';
import { StoreCatalog, fieldValueText } from '../src/catalog/store-catalog';
import { storeBlock } from '../src/prompt';
import { TOOL_SPECS, executeTool, newTurnState } from '../src/tools';
import { CONFIG, item, toolCall } from './fixtures';

const SCHEMA_INPUT: FieldSchemaInput = {
  fields: [
    {
      name: 'allergens',
      label: 'Allergens',
      type: 'multi-enum',
      strict: true,
      onCard: true,
      values: [
        { id: 'nuts', label: 'Nuts', aliases: ['peanuts'] },
        { id: 'dairy', label: 'Milk' },
        { id: 'gluten', label: 'Gluten' },
      ],
    },
    { name: 'spicy', label: 'Spicy', type: 'bool' },
    { name: 'weight', label: 'Weight', type: 'number', unit: 'g', onCard: true },
    { name: 'harvest', label: 'Harvest', type: 'date' },
    { name: 'origin', label: 'Origin', type: 'text' },
    {
      name: 'diet',
      label: 'Diet',
      type: 'enum',
      values: [
        { id: 'vegan', label: 'Vegan' },
        { id: 'meat', label: 'Meat' },
      ],
    },
  ],
};

function schema(sticky: string[] = []) {
  const parsed = FieldSchemaInputSchema.parse(SCHEMA_INPUT);
  return effectiveFieldSchema(parsed, sticky);
}

const FIELD_NAMES = SCHEMA_INPUT.fields.map((field) => field.name);

function dish(
  d: string,
  attrs: { name: string; value: string }[],
  extra: Partial<CatalogItemInput> = {},
) {
  return item({
    d,
    title: `Dish ${d}`,
    description: 'A dish.',
    price: { amount: '10', currency: 'USD' },
    attrs,
    fieldNames: FIELD_NAMES,
    ...extra,
  });
}

const allergens = (...values: string[]) => values.map((value) => ({ name: 'allergens', value }));

const ITEMS = [
  dish('free', allergens('none')),
  dish('complete-milk', allergens('dairy', 'all-listed')),
  dish('partial-milk', allergens('dairy')),
  dish('unknown', [{ name: 'spicy', value: 'yes' }]),
  dish('nutty', allergens('nuts', 'dairy', 'all-listed')),
  dish('bad-id', allergens('dairy', 'shellfish')),
];

function catalogWith(items = ITEMS, storefrontBase?: string, sticky: string[] = []) {
  return new StoreCatalog(CONFIG, undefined, items, [], {
    schema: schema(sticky),
    ...(storefrontBase === undefined ? {} : { storefrontBase }),
  });
}

function search(catalog: StoreCatalog, filters: Record<string, unknown>, query = '') {
  const state = newTurnState(new Set(), []);
  const outcome = executeTool(
    catalog,
    state,
    toolCall('search_products', { query, filters, limit: 12 }),
  );
  const parsed = JSON.parse(outcome.content) as {
    results: { id: string; attrs: string[] }[];
    total: number;
    unconfirmed?: { id: string; not_specified: string[] }[];
    unconfirmed_total?: number;
    notes?: string[];
  };
  return { ...parsed, state };
}

const ids = (list: { id: string }[] | undefined) => (list ?? []).map((entry) => entry.id).sort();

describe('search_products filters.fields', () => {
  it('a strict none filter confirms only explicit none or a complete list without the id', () => {
    const result = search(catalogWith(), { fields: { allergens: { none: ['nuts'] } } });
    expect(ids(result.results)).toEqual(['complete-milk', 'free']);
    // Partial list, unknown and an unreadable strict value cannot confirm "no nuts".
    expect(ids(result.unconfirmed)).toEqual(['bad-id', 'partial-milk', 'unknown']);
    expect(result.unconfirmed_total).toBe(3);
    expect(result.unconfirmed?.[0]?.not_specified).toEqual(['Allergens']);
    // The nutty dish is excluded outright.
    expect(result.total).toBe(2);
  });

  it('unconfirmed ids may be presented (the model was shown them)', () => {
    const result = search(catalogWith(), { fields: { allergens: { none: ['nuts'] } } });
    expect(result.state.allowedIds.has('partial-milk')).toBe(true);
  });

  it('any matches a listed value even on a partial list; a partial list without it is unconfirmed', () => {
    const result = search(catalogWith(), { fields: { allergens: { any: ['Milk'] } } });
    expect(ids(result.results)).toEqual(['complete-milk', 'nutty', 'partial-milk']);
    expect(ids(result.unconfirmed)).toEqual(['bad-id', 'unknown']);
  });

  it('resolves labels and aliases to ids, in any case', () => {
    const result = search(catalogWith(), { fields: { Allergens: { any: ['PEANUTS'] } } });
    expect(ids(result.results)).toEqual(['nutty']);
  });

  it('an unknown value drops the whole filter with a note listing the ids', () => {
    const result = search(catalogWith(), {
      fields: { allergens: { none: ['nuts', 'soy'] } },
    });
    expect(result.notes?.[0]).toContain('unknown value "soy"');
    expect(result.notes?.[0]).toContain('nuts, dairy, gluten');
    expect(result.unconfirmed).toBeUndefined();
    expect(result.total).toBe(ITEMS.length);
  });

  it('notes an unknown field, a key of the wrong type and a text field', () => {
    const result = search(catalogWith(), {
      fields: {
        calories: { min: '1' },
        allergens: { min: '1' },
        origin: { any: ['Italy'] },
        spicy: { is: 'maybe' },
      },
    });
    expect(result.notes).toHaveLength(4);
    expect(result.notes?.join('\n')).toMatch(/calories: no such field/);
    expect(result.notes?.join('\n')).toMatch(/min does not apply to a multi-enum field/);
    expect(result.notes?.join('\n')).toMatch(/text field cannot be filtered/);
    expect(result.notes?.join('\n')).toMatch(/must be yes or no/);
    expect(result.total).toBe(ITEMS.length);
  });

  it('number bounds compare as decimals; date bounds; bool is', () => {
    const items = [
      dish('light', [
        { name: 'weight', value: '99.5' },
        { name: 'harvest', value: '2026-01-10' },
        { name: 'spicy', value: 'no' },
      ]),
      dish('heavy', [
        { name: 'weight', value: '1000' },
        { name: 'harvest', value: '2026-06-01' },
        { name: 'spicy', value: 'yes' },
      ]),
      dish('blank', []),
    ];
    const catalog = catalogWith(items);
    expect(ids(search(catalog, { fields: { weight: { max: '100' } } }).results)).toEqual(['light']);
    expect(ids(search(catalog, { fields: { weight: { min: 200 } } }).results)).toEqual(['heavy']);
    expect(
      ids(
        search(catalog, { fields: { harvest: { from: '2026-02-01', to: '2026-12-31' } } }).results,
      ),
    ).toEqual(['heavy']);
    const spicy = search(catalog, { fields: { spicy: { is: 'no' } } });
    // Non-strict fields without data simply fail.
    expect(ids(spicy.results)).toEqual(['light']);
    expect(spicy.unconfirmed).toBeUndefined();
    expect(search(catalog, { fields: { weight: { max: '1e3' } } }).notes?.[0]).toMatch(
      /not a plain number/,
    );
  });

  it('an attrs filter on a schema field is read as that field', () => {
    const catalog = catalogWith([
      ...ITEMS,
      dish('vegan', [
        { name: 'diet', value: 'vegan' },
        { name: 'origin', value: 'Italy' },
      ]),
    ]);
    expect(ids(search(catalog, { attrs: { diet: 'Vegan' } }).results)).toEqual(['vegan']);
    expect(ids(search(catalog, { attrs: { origin: 'italy' } }).results)).toEqual(['vegan']);
    const allergen = search(catalog, { attrs: { allergens: 'dairy' } });
    expect(ids(allergen.results)).toEqual(['complete-milk', 'nutty', 'partial-milk']);
    expect(ids(allergen.unconfirmed)).toContain('unknown');
    expect(search(catalog, { attrs: { diet: 'keto' } }).notes?.[0]).toMatch(/unknown value/);
  });

  it('free attrs keep working beside the schema', () => {
    const catalog = catalogWith([
      dish('red', [{ name: 'color', value: 'red' }, ...allergens('none')]),
      dish('blue', [{ name: 'color', value: 'blue' }]),
    ]);
    expect(ids(search(catalog, { attrs: { color: 'Red' } }).results)).toEqual(['red']);
  });

  it('a filter needs a schema: without one every field is unknown to the store', () => {
    const catalog = new StoreCatalog(CONFIG, undefined, ITEMS, []);
    const result = search(catalog, { fields: { allergens: { none: ['nuts'] } } });
    expect(result.notes?.[0]).toMatch(/no such field/);
  });

  it('a sticky strict name without a definition reads every value as unknown', () => {
    const catalog = catalogWith([dish('a', [{ name: 'halal', value: 'yes' }])], undefined, [
      'halal',
    ]);
    const details = executeTool(
      catalog,
      newTurnState(new Set(), []),
      toolCall('get_product_details', { id: 'a' }),
    );
    expect(JSON.parse(details.content).fields).toContainEqual({
      name: 'halal',
      value: 'unknown',
      strict: true,
    });
  });

  it('searches field labels, not ids', () => {
    const catalog = catalogWith();
    expect(ids(search(catalog, {}, 'milk').results)).toContain('partial-milk');
    expect(ids(search(catalog, {}, 'dairy').results)).toEqual([]);
  });
});

describe('get_product_details and top attrs', () => {
  function details(catalog: StoreCatalog, id: string) {
    const outcome = executeTool(
      catalog,
      newTurnState(new Set(), []),
      toolCall('get_product_details', { id }),
    );
    return JSON.parse(outcome.content) as {
      attrs: string[];
      fields?: { name: string; value: string; strict?: boolean }[];
    };
  }

  it('writes every strict field out, unknown included, with labels', () => {
    const catalog = catalogWith();
    expect(details(catalog, 'unknown').fields).toEqual([
      { name: 'Allergens', value: 'unknown', strict: true },
      { name: 'Spicy', value: 'yes' },
    ]);
    expect(details(catalog, 'partial-milk').fields).toEqual([
      { name: 'Allergens', value: 'Milk; others not specified', strict: true },
    ]);
    expect(details(catalog, 'complete-milk').fields?.[0]?.value).toBe('Milk');
    expect(details(catalog, 'free').fields?.[0]?.value).toBe('none');
  });

  it('reads a strict value past the 30th attr tag (B1)', () => {
    const filler = Array.from({ length: 30 }, (_unused, index) => ({
      name: `extra-${index}`,
      value: 'x',
    }));
    const catalog = catalogWith([dish('deep', [...filler, ...allergens('none')])]);
    expect(details(catalog, 'deep').fields?.[0]).toEqual({
      name: 'Allergens',
      value: 'none',
      strict: true,
    });
  });

  it('top attrs put onCard fields first, strict first among them, then free attrs', () => {
    const catalog = catalogWith([
      dish('mix', [
        { name: 'color', value: 'red' },
        { name: 'spicy', value: 'yes' },
        { name: 'weight', value: '250' },
        ...allergens('dairy'),
      ]),
    ]);
    expect(details(catalog, 'mix').attrs).toEqual([
      'Allergens: Milk; others not specified',
      'Weight: 250 g',
      'Spicy: yes',
      'color: red',
    ]);
  });

  it('fieldValueText spells out each state', () => {
    const view = catalogWith().viewOf(dish('partial', allergens('dairy')));
    expect(view.fields.map(fieldValueText)[0]).toBe('Milk; others not specified');
  });
});

describe('store block', () => {
  it('lists the fields with ids and adds the strict rules', () => {
    const text = storeBlock(catalogWith()).block.text;
    expect(text).toContain('- allergens (Allergens) multi-enum, strict: nuts=Nuts, dairy=Milk');
    expect(text).toContain('- weight (Weight) number, unit g');
    expect(text).toContain('Strict fields');
    expect(text).toContain('strict fields | attributes');
  });

  it('prompt lines carry every strict field in compact form', () => {
    const text = storeBlock(catalogWith()).block.text;
    expect(text).toMatch(/free \| Dish free \| 10 USD \| in_stock \| allergens: none/);
    expect(text).toMatch(/partial-milk \| .* \| allergens: dairy, \+\?/);
    expect(text).toMatch(/complete-milk \| .* \| allergens: dairy(\n| \|)/);
    expect(text).toMatch(/unknown \| .* \| allergens: \? \| Spicy=yes/);
  });

  it('a long title never cuts the strict part', () => {
    const catalog = catalogWith([
      dish('long', allergens('dairy'), { title: 'Very long title '.repeat(40) }),
    ]);
    expect(storeBlock(catalog).block.text).toMatch(
      /long \| .*\.\.\. \| 10 USD \| in_stock \| allergens: dairy, \+\?/,
    );
  });

  it('no strict rules without strict fields, and no field list without a schema', () => {
    const plain = new StoreCatalog(CONFIG, undefined, ITEMS, []);
    expect(storeBlock(plain).block.text).not.toContain('Store fields');
    const nonStrict = new StoreCatalog(CONFIG, undefined, ITEMS, [], {
      schema: effectiveFieldSchema(
        FieldSchemaInputSchema.parse({ fields: [{ name: 'spicy', label: 'Spicy', type: 'bool' }] }),
      ),
    });
    const text = storeBlock(nonStrict).block.text;
    expect(text).toContain('Store fields');
    expect(text).not.toContain('Strict fields');
  });

  it('the tool list stays one constant for every store', () => {
    const search = TOOL_SPECS.find((spec) => spec.name === 'search_products');
    expect(JSON.stringify(search)).toContain('"fields"');
    expect(JSON.stringify(TOOL_SPECS)).not.toContain('allergens');
  });
});

describe('storefront product pages', () => {
  const BASE = 'https://askr.elisym.network/s/cafe';

  it('falls back to the storefront page with the d tag encoded', () => {
    const own = dish('own', [], { url: 'https://shop.example.com/products/own' });
    const hosted = dish('google:h1', []);
    const catalog = catalogWith([own, hosted], `${BASE}/`);
    expect(catalog.pageUrl(own)).toBe('https://shop.example.com/products/own');
    expect(catalog.pageUrl(hosted)).toBe(`${BASE}/p/google%3Ah1`);
    expect(productPageUrl(hosted, { origins: [] })).toBeUndefined();
  });

  it('itemForPage resolves storefront URLs, even for an item with its own page', () => {
    const own = dish('own', [], { url: 'https://shop.example.com/products/own' });
    const hosted = dish('google:h1', []);
    const catalog = catalogWith([own, hosted], BASE);
    expect(catalog.itemForPage(`${BASE}/p/google%3Ah1?src=abc`)?.d).toBe('google:h1');
    expect(catalog.itemForPage(`${BASE}/p/own/`)?.d).toBe('own');
    expect(catalog.itemForPage(`${BASE}/p/own/extra`)).toBeUndefined();
    expect(catalog.itemForPage(`${BASE}/p/%E0%A4%A`)).toBeUndefined();
    expect(catalog.itemForPage('https://askr.elisym.network/s/other/p/own')).toBeUndefined();
    expect(catalogWith([own]).itemForPage(`${BASE}/p/own`)).toBeUndefined();
  });

  it('search results carry no no_page_link flag when the storefront gives a page', () => {
    const catalog = catalogWith([dish('hosted', [])], BASE);
    const result = search(catalog, {});
    expect(result.results[0]).not.toHaveProperty('no_page_link');
  });
});
