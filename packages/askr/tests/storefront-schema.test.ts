import { describe, expect, it } from 'vitest';
import { productsFromCsv } from '../src/csv';
import {
  buildCatalogItemEvent,
  parseCatalogItem,
  productPageUrl,
  storefrontProductUrl,
} from '../src/events/catalog-item';
import { buildConfigEvent, parseConfig } from '../src/events/config';
import {
  type FieldReading,
  applySchema,
  buildFieldSchemaEvent,
  effectiveFieldSchema,
  matchFieldFilter,
  parseFieldSchema,
} from '../src/events/field-schema';
import {
  FIELD_SCHEMA_D_TAG,
  KIND_FIELD_SCHEMA,
  LIMITS,
  STOREFRONT_ORIGIN,
  type CatalogItem,
  type FieldSchemaInput,
} from '../src/index';
import { NOW, sign, testKey } from './fixtures';

const catalog = testKey();
const owner = testKey();
const assistant = testKey();

const ALLERGENS = {
  name: 'allergens',
  label: 'Allergens',
  type: 'multi-enum',
  values: [
    { id: 'nuts', label: 'Nuts', aliases: ['walnut'] },
    { id: 'milk', label: 'Milk' },
    { id: 'gluten', label: 'Gluten' },
  ],
  facet: true,
  onCard: true,
  strict: true,
} as const;

const SCHEMA_INPUT: FieldSchemaInput = {
  fields: [
    ALLERGENS,
    { name: 'spicy', label: 'Spicy', type: 'bool', strict: true },
    { name: 'weight', label: 'Weight', type: 'number', unit: 'g', facet: true },
    { name: 'course', label: 'Course', type: 'enum', values: [{ id: 'main', label: 'Main' }] },
  ],
  createdAt: NOW - 50,
};

function schema() {
  const parsed = parseFieldSchema(sign(buildFieldSchemaEvent(SCHEMA_INPUT), catalog));
  if (!parsed) {
    throw new Error('schema did not parse');
  }
  return effectiveFieldSchema(parsed);
}

function product(attrTags: string[][]): CatalogItem {
  const template = buildCatalogItemEvent({
    d: 'dish-1',
    title: 'Soup',
    price: { amount: '9.50', currency: 'EUR' },
    createdAt: NOW - 10,
  });
  const visibility = template.tags.findIndex((tag) => tag[0] === 'visibility');
  template.tags.splice(visibility, 0, ...attrTags);
  const item = parseCatalogItem(sign(template, catalog), { now: NOW });
  if (!item) {
    throw new Error('product did not parse');
  }
  return item;
}

function reading(item: CatalogItem, name: string): FieldReading {
  const found = applySchema(item, schema()).fields.find((field) => field.name === name);
  if (!found) {
    throw new Error(`no field ${name}`);
  }
  return found;
}

function freeAttrTags(count: number): string[][] {
  return Array.from({ length: count }, (_, index) => ['attr', `free-${index}`, 'x']);
}

describe('field schema event', () => {
  it('round-trips through build and parse', () => {
    const parsed = parseFieldSchema(sign(buildFieldSchemaEvent(SCHEMA_INPUT), catalog));
    expect(parsed?.fields.map((field) => field.name)).toEqual([
      'allergens',
      'spicy',
      'weight',
      'course',
    ]);
    expect(parsed?.fields[0]?.values[0]?.aliases).toEqual(['walnut']);
    expect(parsed?.fields[2]?.unit).toBe('g');
  });

  it('refuses reserved names and value ids, duplicates and retired reuse at build time', () => {
    const broken: FieldSchemaInput[] = [
      { fields: [{ name: 'sku', label: 'SKU', type: 'text' }] },
      {
        fields: [{ name: 'a', label: 'A', type: 'enum', values: [{ id: 'none', label: 'None' }] }],
      },
      {
        fields: [
          { name: 'a', label: 'A', type: 'text' },
          { name: 'a', label: 'B', type: 'text' },
        ],
      },
      {
        fields: [
          {
            name: 'a',
            label: 'A',
            type: 'enum',
            values: [{ id: 'x', label: 'X' }],
            retired: ['x'],
          },
        ],
      },
      { fields: [{ name: 'a', label: 'A', type: 'enum' }] },
      { fields: [{ name: 'a', label: 'A', type: 'text', unit: 'g' }] },
    ];
    for (const input of broken) {
      expect(() => buildFieldSchemaEvent(input)).toThrow();
    }
  });

  function rawSchema(content: unknown) {
    return {
      kind: KIND_FIELD_SCHEMA,
      tags: [['d', FIELD_SCHEMA_D_TAG]],
      content: JSON.stringify(content),
    };
  }

  it('reads an unknown type as text and keeps strict', () => {
    const parsed = parseFieldSchema(
      rawSchema({ v: 1, fields: [{ name: 'x', label: 'X', type: 'colour', strict: true }] }),
    );
    expect(parsed?.fields[0]).toMatchObject({ name: 'x', type: 'text', strict: true });
  });

  it('drops a bad field alone and keeps the rest', () => {
    const parsed = parseFieldSchema(
      rawSchema({
        v: 1,
        fields: [{ name: 'sku', label: 'bad', type: 'text' }, { label: 'no name' }, ALLERGENS],
      }),
    );
    expect(parsed?.fields.map((field) => field.name)).toEqual(['allergens']);
  });

  it('keeps a strict enum with no usable value strict, as text', () => {
    const parsed = parseFieldSchema(
      rawSchema({
        v: 1,
        fields: [
          {
            name: 'x',
            label: 'X',
            type: 'enum',
            values: [{ id: 'none', label: 'n' }],
            strict: true,
          },
          { name: 'y', label: 'Y', type: 'enum', values: [] },
        ],
      }),
    );
    expect(parsed?.fields).toHaveLength(1);
    expect(parsed?.fields[0]).toMatchObject({ name: 'x', type: 'text', strict: true });
  });

  it('drops retired ids from values on read', () => {
    const parsed = parseFieldSchema(
      rawSchema({
        v: 1,
        fields: [
          {
            name: 'x',
            label: 'X',
            type: 'enum',
            values: [
              { id: 'a', label: 'A' },
              { id: 'b', label: 'B' },
            ],
            retired: ['b'],
          },
        ],
      }),
    );
    expect(parsed?.fields[0]?.values.map((value) => value.id)).toEqual(['a']);
  });

  it('rejects the whole event on wrong kind, d, JSON, version or size', () => {
    expect(parseFieldSchema({ ...rawSchema({ v: 1, fields: [] }), kind: 30496 })).toBeUndefined();
    expect(
      parseFieldSchema({ ...rawSchema({ v: 1, fields: [] }), tags: [['d', 'x']] }),
    ).toBeUndefined();
    expect(
      parseFieldSchema({
        kind: KIND_FIELD_SCHEMA,
        tags: [['d', FIELD_SCHEMA_D_TAG]],
        content: '{',
      }),
    ).toBeUndefined();
    expect(parseFieldSchema(rawSchema({ v: 2, fields: [] }))).toBeUndefined();
    expect(
      parseFieldSchema(rawSchema({ v: 1, fields: [], pad: 'x'.repeat(LIMITS.SCHEMA_BYTES) })),
    ).toBeUndefined();
  });
});

describe('rawAttrs and droppedAttrNames (B1)', () => {
  it('keeps item.attrs exactly as before: first 30 (N13)', () => {
    const item = product(freeAttrTags(40));
    expect(item.attrs).toHaveLength(LIMITS.MAX_ATTRS);
    expect(item.rawAttrs).toHaveLength(40);
  });

  it('keeps a strict value past the 30th attr, read after the fact', () => {
    // Products parse before any schema is known; applySchema runs later.
    const item = product([...freeAttrTags(35), ['attr', 'allergens', 'nuts']]);
    expect(item.attrs.some((attr) => attr.name === 'allergens')).toBe(false);
    expect(reading(item, 'allergens')).toMatchObject({ state: 'values', values: ['nuts'] });
  });

  it('reads a strict field as unknown when any of its tags was dropped', () => {
    const overCap = product([...freeAttrTags(LIMITS.MAX_ATTR_TAGS), ['attr', 'allergens', 'nuts']]);
    expect(overCap.droppedAttrNames).toContain('allergens');
    expect(reading(overCap, 'allergens').state).toBe('unknown');

    const overLength = product([
      ['attr', 'allergens', 'milk'],
      ['attr', 'allergens', 'x'.repeat(LIMITS.ATTR_VALUE_CHARS + 1)],
    ]);
    expect(reading(overLength, 'allergens').state).toBe('unknown');

    const empty = product([
      ['attr', 'allergens', 'milk'],
      ['attr', 'allergens', ''],
    ]);
    expect(reading(empty, 'allergens').state).toBe('unknown');
  });

  it('caps free attrs at 30 through applySchema too', () => {
    const view = applySchema(product(freeAttrTags(45)), schema());
    expect(view.freeAttrs).toHaveLength(LIMITS.MAX_ATTRS);
  });

  it("gives today's view without a schema", () => {
    const item = product(freeAttrTags(5));
    expect(applySchema(item, undefined)).toEqual({ fields: [], freeAttrs: item.attrs });
  });
});

describe('strict tri-state and completeness (4.3, R1)', () => {
  it('reads values, explicit none and unknown', () => {
    expect(reading(product([['attr', 'allergens', 'milk']]), 'allergens')).toMatchObject({
      state: 'values',
      labels: ['Milk'],
      complete: false,
    });
    expect(reading(product([['attr', 'allergens', 'none']]), 'allergens')).toMatchObject({
      state: 'none',
      complete: true,
    });
    expect(reading(product([]), 'allergens').state).toBe('unknown');
  });

  it('reads none with any other value, all-listed alone, or all-listed with none as unknown', () => {
    for (const tags of [
      [
        ['attr', 'allergens', 'none'],
        ['attr', 'allergens', 'milk'],
      ],
      [['attr', 'allergens', 'all-listed']],
      [
        ['attr', 'allergens', 'none'],
        ['attr', 'allergens', 'all-listed'],
      ],
    ]) {
      expect(reading(product(tags), 'allergens').state).toBe('unknown');
    }
  });

  it('reads an id outside the schema on a strict field as unknown', () => {
    expect(reading(product([['attr', 'allergens', 'eggs']]), 'allergens').state).toBe('unknown');
  });

  it('marks a list complete only with all-listed', () => {
    const complete = reading(
      product([
        ['attr', 'allergens', 'milk'],
        ['attr', 'allergens', 'all-listed'],
      ]),
      'allergens',
    );
    expect(complete).toMatchObject({ state: 'values', values: ['milk'], complete: true });
  });

  it('reads a strict bool with two values, or a bad one, as unknown', () => {
    expect(reading(product([['attr', 'spicy', 'yes']]), 'spicy')).toMatchObject({
      state: 'values',
      values: ['yes'],
    });
    expect(reading(product([['attr', 'spicy', 'maybe']]), 'spicy').state).toBe('unknown');
    expect(
      reading(
        product([
          ['attr', 'spicy', 'yes'],
          ['attr', 'spicy', 'no'],
        ]),
        'spicy',
      ).state,
    ).toBe('unknown');
  });

  it('keeps the valid values of a non-strict field', () => {
    expect(reading(product([['attr', 'weight', '350']]), 'weight')).toMatchObject({
      state: 'values',
      values: ['350'],
      unit: 'g',
    });
    expect(reading(product([['attr', 'weight', 'heavy']]), 'weight').state).toBe('unknown');
  });
});

describe('effective schema: sticky strict names (4.1, N12)', () => {
  it('makes a sticky name strict again', () => {
    const relaxed = parseFieldSchema(
      sign(
        buildFieldSchemaEvent({ fields: [{ ...ALLERGENS, strict: false }], createdAt: NOW }),
        catalog,
      ),
    );
    const effective = effectiveFieldSchema(relaxed, ['allergens']);
    expect(effective.fields[0]?.strict).toBe(true);
  });

  it('reads a sticky name with no definition as strict and unknown', () => {
    const effective = effectiveFieldSchema(undefined, ['allergens']);
    expect(effective.undefinedStrict).toEqual(['allergens']);
    const view = applySchema(product([['attr', 'allergens', 'milk']]), effective);
    expect(view.fields[0]).toMatchObject({
      name: 'allergens',
      label: 'allergens',
      strict: true,
      state: 'unknown',
    });
    expect(view.freeAttrs).toEqual([]);
  });
});

describe('field filters (4.4, R1)', () => {
  const milkPartial = () => reading(product([['attr', 'allergens', 'milk']]), 'allergens');
  const milkComplete = () =>
    reading(
      product([
        ['attr', 'allergens', 'milk'],
        ['attr', 'allergens', 'all-listed'],
      ]),
      'allergens',
    );

  it('confirms "no nuts" only on explicit none or a complete list', () => {
    expect(
      matchFieldFilter(reading(product([['attr', 'allergens', 'none']]), 'allergens'), {
        none: ['nuts'],
      }),
    ).toBe('match');
    expect(matchFieldFilter(milkComplete(), { none: ['nuts'] })).toBe('match');
    expect(matchFieldFilter(milkPartial(), { none: ['nuts'] })).toBe('unconfirmed');
    expect(matchFieldFilter(reading(product([]), 'allergens'), { none: ['nuts'] })).toBe(
      'unconfirmed',
    );
    expect(matchFieldFilter(milkPartial(), { none: ['milk'] })).toBe('fail');
  });

  it('confirms "has milk" from a listed value even on a partial list', () => {
    expect(matchFieldFilter(milkPartial(), { any: ['milk'] })).toBe('match');
    expect(matchFieldFilter(milkPartial(), { any: ['nuts'] })).toBe('unconfirmed');
    expect(matchFieldFilter(milkComplete(), { any: ['nuts'] })).toBe('fail');
  });

  it('compares numbers exactly and fails a non-strict field with no data', () => {
    const weight = reading(product([['attr', 'weight', '350.5']]), 'weight');
    expect(matchFieldFilter(weight, { min: '350', max: '351' })).toBe('match');
    expect(matchFieldFilter(weight, { min: '350.6' })).toBe('fail');
    expect(matchFieldFilter(reading(product([]), 'weight'), { min: '1' })).toBe('fail');
  });

  it('matches bools with is', () => {
    const spicy = reading(product([['attr', 'spicy', 'no']]), 'spicy');
    expect(matchFieldFilter(spicy, { is: 'no' })).toBe('match');
    expect(matchFieldFilter(spicy, { is: 'yes' })).toBe('fail');
  });
});

describe('preservedAttrs (R2, S2)', () => {
  const base = {
    d: 'dish-1',
    title: 'Soup',
    price: { amount: '9.50', currency: 'EUR' },
    createdAt: NOW - 10,
  };

  it('republishes a strict tag past the 30th through preservedAttrs', () => {
    const source = product([...freeAttrTags(35), ['attr', 'allergens', 'nuts']]);
    const republished = parseCatalogItem(
      sign(
        buildCatalogItemEvent({
          ...base,
          title: 'Soup v2',
          preservedAttrs: source.rawAttrs,
          preservedSource: source.rawAttrs,
        }),
        catalog,
      ),
      { now: NOW },
    );
    expect(republished?.rawAttrs).toEqual(source.rawAttrs);
  });

  it('refuses preserved attrs missing from the source, or with no source', () => {
    const source = product(freeAttrTags(2));
    expect(() =>
      buildCatalogItemEvent({
        ...base,
        preservedAttrs: [...source.rawAttrs, { name: 'new', value: 'x' }],
        preservedSource: source.rawAttrs,
      }),
    ).toThrow();
    expect(() => buildCatalogItemEvent({ ...base, preservedAttrs: source.rawAttrs })).toThrow();
  });

  it('caps new free attrs at 30 but lets schema fields use the room', () => {
    const free = Array.from({ length: 31 }, (_, index) => ({ name: `f${index}`, value: 'x' }));
    expect(() => buildCatalogItemEvent({ ...base, attrs: free })).toThrow();
    const strictValues = Array.from({ length: 40 }, () => ({ name: 'allergens', value: 'milk' }));
    expect(() =>
      buildCatalogItemEvent({
        ...base,
        attrs: [...free.slice(0, 30), ...strictValues],
        fieldNames: ['allergens'],
      }),
    ).not.toThrow();
  });

  it('caps all attr tags at MAX_ATTR_TAGS', () => {
    const source = product(freeAttrTags(LIMITS.MAX_ATTR_TAGS));
    expect(() =>
      buildCatalogItemEvent({
        ...base,
        attrs: [{ name: 'extra', value: 'x' }],
        preservedAttrs: source.rawAttrs,
        preservedSource: source.rawAttrs,
      }),
    ).toThrow();
  });
});

describe('storefront config (2.4)', () => {
  function configInput(overrides: Record<string, unknown> = {}) {
    return {
      assistant: assistant.pubkey,
      origins: ['https://shop.example.com'],
      name: 'Cafe',
      language: 'en',
      currency: 'EUR',
      source: { kind: 'admin' },
      catalogKey: catalog.pubkey,
      createdAt: NOW - 100,
      ...overrides,
    };
  }

  function signed(overrides: Record<string, unknown> = {}) {
    return sign(buildConfigEvent(configInput(overrides), owner.secretKey), owner);
  }

  it('round-trips the storefront block', () => {
    const config = parseConfig(
      signed({
        storefront: {
          handoff: 'list',
          languages: ['de', 'fr', 'de'],
          strictNote: 'Ask staff',
          listTotal: false,
          logo: 'a'.repeat(64),
        },
      }),
    );
    expect(config?.storefront).toEqual({
      handoff: 'list',
      languages: ['de', 'fr'],
      strictNote: 'Ask staff',
      listTotal: false,
      logo: 'a'.repeat(64),
    });
  });

  it('has no storefront unless enabled', () => {
    expect(parseConfig(signed())?.storefront).toBeUndefined();
  });

  it('accepts zero origins only with the storefront', () => {
    expect(() => buildConfigEvent(configInput({ origins: [] }), owner.secretKey)).toThrow();
    const config = parseConfig(signed({ origins: [], storefront: {} }));
    expect(config?.origins).toEqual([]);
    expect(config?.storefront?.handoff).toBe('link');

    const template = buildConfigEvent(
      configInput({ origins: [], storefront: {} }),
      owner.secretKey,
    );
    template.tags = template.tags.filter((tag) => tag[0] !== 'storefront');
    expect(parseConfig(sign(template, owner))).toBeUndefined();
  });

  it('refuses the storefront origin as a site at build time and drops it on read', () => {
    expect(() =>
      buildConfigEvent(configInput({ origins: [STOREFRONT_ORIGIN] }), owner.secretKey),
    ).toThrow();
    expect(() =>
      buildConfigEvent(configInput({ linkOrigins: [STOREFRONT_ORIGIN] }), owner.secretKey),
    ).toThrow();
    const template = buildConfigEvent(configInput(), owner.secretKey);
    template.tags.push(['origin', STOREFRONT_ORIGIN], ['link-origin', STOREFRONT_ORIGIN]);
    const config = parseConfig(sign(template, owner));
    expect(config?.origins).toEqual(['https://shop.example.com']);
    expect(config?.linkOrigins).toEqual([]);

    const only = buildConfigEvent(configInput({ origins: [], storefront: {} }), owner.secretKey);
    only.tags = only.tags.filter((tag) => tag[0] !== 'storefront');
    only.tags.push(['origin', STOREFRONT_ORIGIN]);
    expect(parseConfig(sign(only, owner))).toBeUndefined();
  });

  it('ignores bad optional storefront tags', () => {
    const template = buildConfigEvent(configInput({ storefront: {} }), owner.secretKey);
    template.tags.push(
      ['sf-lang', 'not a language'],
      ['sf-strict-note', 'x'.repeat(LIMITS.SF_STRICT_NOTE_CHARS + 1)],
      ['sf-logo', 'nothex'],
    );
    template.tags = template.tags.map((tag) =>
      tag[0] === 'sf-handoff' ? ['sf-handoff', 'teleport'] : tag,
    );
    expect(parseConfig(sign(template, owner))?.storefront).toEqual({
      handoff: 'link',
      languages: [],
      listTotal: true,
    });
  });
});

describe('CSV multi-enum cells (4.2)', () => {
  const text = [
    'd,title,price,attr:allergens,attr:note',
    'a,Soup,5,gluten|milk,a|b',
    'b,Salad,6,none,',
    'c,Cake,7,milk | all-listed,',
  ].join('\n');

  it('splits only schema multi-enum columns on |', () => {
    const result = productsFromCsv(text, 'EUR', {
      fieldNames: ['allergens'],
      multiValueFields: ['allergens'],
    });
    expect(result.errors).toEqual([]);
    const [soup, salad, cake] = result.items;
    expect(soup?.attrs).toEqual([
      { name: 'allergens', value: 'gluten' },
      { name: 'allergens', value: 'milk' },
      { name: 'note', value: 'a|b' },
    ]);
    expect(salad?.attrs).toEqual([{ name: 'allergens', value: 'none' }]);
    expect(cake?.attrs).toEqual([
      { name: 'allergens', value: 'milk' },
      { name: 'allergens', value: 'all-listed' },
    ]);
    expect(soup?.fieldNames).toEqual(['allergens']);
  });

  it('keeps | as text without a schema', () => {
    expect(productsFromCsv(text, 'EUR').items[0]?.attrs).toContainEqual({
      name: 'allergens',
      value: 'gluten|milk',
    });
  });
});

describe('productPageUrl storefront fallback (2.3)', () => {
  const base = 'https://askr.elisym.network/s/cafe';
  it('prefers an allowed r link, then the storefront page, then nothing', () => {
    const item = { d: 'google:h 1/x', links: ['https://shop.example.com/p'] };
    expect(
      productPageUrl(item, { origins: ['https://shop.example.com'], storefrontBase: base }),
    ).toBe('https://shop.example.com/p');
    expect(productPageUrl(item, { origins: [], storefrontBase: `${base}/` })).toBe(
      `${base}/p/google%3Ah%201%2Fx`,
    );
    expect(productPageUrl(item, { origins: [] })).toBeUndefined();
    expect(storefrontProductUrl(base, 'tea')).toBe(`${base}/p/tea`);
  });
});
