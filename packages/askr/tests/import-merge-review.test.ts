import { describe, expect, it } from 'vitest';
import { LIMITS } from '../src/constants';
import {
  type CatalogItem,
  buildCatalogItemEvent,
  parseCatalogItem,
} from '../src/events/catalog-item';
import {
  FieldSchemaInputSchema,
  LostStrictFieldError,
  applySchema,
  effectiveFieldSchema,
  matchFieldFilter,
} from '../src/events/field-schema';
import {
  type DraftItem,
  DraftItemSchema,
  SourceRefSchema,
  freshImportItemD,
  importItemD,
  mergeDraftItem,
  planImport,
} from '../src/import';
import { NOW, sign, testKey } from './fixtures';

const SCHEMA = effectiveFieldSchema(
  FieldSchemaInputSchema.parse({
    fields: [
      {
        name: 'allergens',
        label: 'Allergens',
        type: 'multi-enum',
        strict: true,
        values: [
          { id: 'nuts', label: 'Nuts' },
          { id: 'milk', label: 'Milk' },
        ],
      },
      {
        name: 'size',
        label: 'Size',
        type: 'enum',
        strict: true,
        values: [
          { id: 's', label: 'S' },
          { id: 'm', label: 'M' },
        ],
      },
      {
        name: 'tags',
        label: 'Tags',
        type: 'multi-enum',
        values: [{ id: 'new', label: 'New' }],
      },
      { name: 'origin', label: 'Origin', type: 'text' },
    ],
  }),
);
const ROW = { kind: 'row', file: 0, row: 1 } as const;
const key = testKey();

/** A listing with `attrTags` as written, past any builder cap. */
function listing(attrTags: string[][], extra: Record<string, unknown> = {}): CatalogItem {
  const template = buildCatalogItemEvent({
    d: 'latte',
    title: 'Latte',
    price: { amount: '4', currency: 'EUR' },
    createdAt: NOW - 10,
    ...extra,
  });
  const at = template.tags.findIndex((tag) => tag[0] === 'visibility');
  template.tags.splice(at, 0, ...attrTags);
  const item = parseCatalogItem(sign(template, key), { now: NOW });
  if (item === undefined) {
    throw new Error('no listing');
  }
  return item;
}

const draft = (attrs: DraftItem['attrs'], extra: Partial<DraftItem> = {}): DraftItem => ({
  title: 'Latte',
  price: '4.5',
  topics: [],
  attrs,
  sourceRef: ROW,
  ...extra,
});

function merge(input: {
  draft: DraftItem;
  existing?: CatalogItem;
  decisions?: Parameters<typeof mergeDraftItem>[0]['decisions'];
}) {
  return mergeDraftItem({
    draft: input.draft,
    action:
      input.existing === undefined ? { kind: 'new', d: 'imp-new' } : { kind: 'update', d: 'latte' },
    ...(input.existing === undefined ? {} : { existing: input.existing }),
    currency: 'EUR',
    schema: SCHEMA,
    ...(input.decisions === undefined ? {} : { decisions: input.decisions }),
  });
}

const valuesOf = (input: ReturnType<typeof mergeDraftItem>, name: string) =>
  [...(input.attrs ?? []), ...(input.preservedAttrs ?? [])]
    .filter((attr) => attr.name === name)
    .map((attr) => attr.value);

/** The merged input published and read back through the schema. */
function readBack(input: ReturnType<typeof mergeDraftItem>, name: string) {
  const item = parseCatalogItem(sign(buildCatalogItemEvent(input), key), { now: NOW });
  if (item === undefined) {
    throw new Error('did not read back');
  }
  const reading = applySchema(item, SCHEMA).fields.find((field) => field.name === name);
  if (reading === undefined) {
    throw new Error(`no field ${name}`);
  }
  return reading;
}

describe('a strict field that lost tags is never rebuilt as a list (R2)', () => {
  // allergens: milk and all-listed within the first 90 tags, nuts as the 91st.
  const filler = Array.from({ length: 88 }, (_, index) => ['attr', `x${index}`, 'v']);
  const lossy = () =>
    listing([
      ['attr', 'allergens', 'milk'],
      ['attr', 'allergens', 'all-listed'],
      ...filler,
      ['attr', 'allergens', 'nuts'],
    ]);

  it('reads as unknown, and a row that does not rewrite it needs the merchant', () => {
    const existing = lossy();
    expect(existing.droppedAttrNames).toEqual(['allergens']);
    expect(applySchema(existing, SCHEMA).fields[0]?.state).toBe('unknown');
    expect(() => merge({ draft: draft([{ name: 'x0', values: ['w'] }]), existing })).toThrow(
      LostStrictFieldError,
    );
    // A strict conflict the row keeps is no rewrite either.
    expect(() =>
      merge({
        draft: draft([{ name: 'allergens', values: ['nuts'] }]),
        existing,
        decisions: { conflicts: { allergens: 'keep' } },
      }),
    ).toThrow(LostStrictFieldError);
    try {
      merge({ draft: draft([]), existing });
    } catch (error) {
      expect(error).toBeInstanceOf(LostStrictFieldError);
      expect((error as LostStrictFieldError).names).toEqual(['allergens']);
    }
  });

  it('takes the row’s own values when it rewrites the field, never the leftovers', () => {
    const existing = lossy();
    // Equal to what is left (milk): still not "no change", the leftover all-listed goes.
    const same = merge({
      draft: draft([{ name: 'allergens', values: ['milk'] }]),
      existing,
      decisions: { strictValues: { allergens: ['milk'] } },
    });
    expect(valuesOf(same, 'allergens')).toEqual(['milk']);
    const reading = readBack(same, 'allergens');
    expect(reading.complete).toBe(false);
    expect(matchFieldFilter(reading, { none: ['nuts'] })).toBe('unconfirmed');
    const both = merge({
      draft: draft([{ name: 'allergens', values: ['milk', 'nuts'] }]),
      existing,
      decisions: { strictValues: { allergens: ['milk', 'nuts'] } },
    });
    expect(valuesOf(both, 'allergens')).toEqual(['milk', 'nuts']);
  });

  it('lets a non-strict field that lost tags through, as before', () => {
    const existing = listing([
      ...Array.from({ length: 90 }, (_, index) => ['attr', `x${index}`, 'v']),
      ['attr', 'origin', 'Peru'],
    ]);
    expect(existing.droppedAttrNames).toEqual(['origin']);
    expect(() => merge({ draft: draft([{ name: 'x0', values: ['w'] }]), existing })).not.toThrow();
  });
});

describe('planImport never gives two rows one product (5.4)', () => {
  it('bumps a new d that an existing product holds', async () => {
    const taken = await importItemD('Cake', 'Desserts', 0);
    const existing = [{ d: taken, title: 'Torte', topics: ['Desserts'], createdAt: 1 }];
    const [action] = await planImport([{ title: 'Cake', topics: ['Desserts'] }], existing);
    expect(action?.kind).toBe('new');
    expect(action?.d).not.toBe(taken);
    expect(action?.d).toBe(await importItemD('Cake', 'Desserts', 1));
  });

  it('bumps a new d that a row states, and keeps two new rows apart', async () => {
    const stated = await importItemD('Cake', '', 0);
    const actions = await planImport(
      [
        { d: stated, title: 'Pie', topics: [] },
        { title: 'Cake', topics: [] },
        { title: 'Cake', topics: [] },
      ],
      [],
    );
    expect(actions[0]).toEqual({ kind: 'new', d: stated });
    const ds = actions.map((action) => action.d);
    expect(new Set(ds).size).toBe(3);
  });

  it('never matches by title a product a row claims by its id', async () => {
    const existing = [{ d: 'abc', title: 'Cake', topics: [], createdAt: 1 }];
    const actions = await planImport(
      [
        { d: 'abc', title: 'Cake', topics: [] },
        { title: 'Cake', topics: [] },
      ],
      existing,
    );
    expect(actions[0]).toEqual({ kind: 'update', d: 'abc' });
    expect(actions[1]?.kind).toBe('new');
  });

  it('marks a second row stating the same d, as Apply refuses it', async () => {
    const existing = [{ d: 'abc', title: 'Cake', topics: [], createdAt: 1 }];
    const actions = await planImport(
      [
        { d: 'abc', title: 'Cake', topics: [] },
        { d: 'abc', title: 'Cake again', topics: [] },
        { d: 'new-one', title: 'Pie', topics: [] },
        { d: 'new-one', title: 'Pie', topics: [] },
        { d: 'abc', title: 'Third', topics: [] },
      ],
      existing,
    );
    expect(actions).toEqual([
      { kind: 'update', d: 'abc' },
      { kind: 'update', d: 'abc', problem: 'same_product_twice' },
      { kind: 'new', d: 'new-one' },
      { kind: 'new', d: 'new-one', problem: 'same_product_twice' },
      { kind: 'update', d: 'abc', problem: 'same_product_twice' },
    ]);
  });

  it('pairs items of one created_at by d', async () => {
    const existing = [
      { d: 'b', title: 'Soup', topics: [], createdAt: 5 },
      { d: 'a', title: 'Soup', topics: [], createdAt: 5 },
    ];
    const actions = await planImport(
      [
        { title: 'Soup', topics: [] },
        { title: 'Soup', topics: [] },
      ],
      existing,
    );
    expect(actions).toEqual([
      { kind: 'update', d: 'a' },
      { kind: 'update', d: 'b' },
    ]);
  });

  it('a row made new by hand starts at its occurrence and steps past every taken id', async () => {
    const draft = [
      { title: 'Scone', topics: [] },
      { d: 'stated', title: 'Latte', topics: [] },
      { title: 'Latte', topics: [] },
      { title: 'latte', topics: [] },
    ];
    // Rows stating an id do not count toward the occurrence.
    expect(await freshImportItemD(draft, 3, new Set())).toBe(await importItemD('latte', '', 1));
    const first = await importItemD('Latte', '', 1);
    const second = await importItemD('Latte', '', 2);
    expect(await freshImportItemD(draft, 3, new Set([first, second]))).toBe(
      await importItemD('Latte', '', 3),
    );
    await expect(freshImportItemD(draft, 4, new Set())).rejects.toThrow(RangeError);
  });
});

describe('mergeDraftItem details (5.4, R1)', () => {
  it('marks complete only a multi-enum of the schema, once, and never an empty one', () => {
    const merged = merge({
      draft: draft([
        { name: 'size', values: ['s'] },
        { name: 'tags', values: ['new'] },
        { name: 'origin', values: ['Peru'] },
        { name: 'free', values: ['x'] },
        { name: 'allergens', values: ['milk'] },
      ]),
      decisions: {
        strictValues: { size: ['s'], allergens: ['milk'] },
        complete: ['size', 'tags', 'origin', 'free', 'allergens', 'allergens'],
      },
    });
    expect(valuesOf(merged, 'size')).toEqual(['s']);
    expect(valuesOf(merged, 'origin')).toEqual(['Peru']);
    expect(valuesOf(merged, 'free')).toEqual(['x']);
    expect(valuesOf(merged, 'tags')).toEqual(['new', 'all-listed']);
    expect(valuesOf(merged, 'allergens')).toEqual(['milk', 'all-listed']);
    expect(readBack(merged, 'size')).toMatchObject({ state: 'values', values: ['s'] });
    const empty = merge({
      draft: draft([{ name: 'allergens', values: ['milk'] }]),
      decisions: { complete: ['allergens'] },
    });
    expect(valuesOf(empty, 'allergens')).toEqual([]);
  });

  it('never takes all-listed from the values a row chose', () => {
    const merged = merge({
      draft: draft([{ name: 'allergens', values: ['milk'] }]),
      decisions: { strictValues: { allergens: ['milk', 'all-listed'] } },
    });
    expect(valuesOf(merged, 'allergens')).toEqual(['milk']);
  });

  it('keeps everything an update does not set', () => {
    const existing = listing(
      [
        ['attr', 'origin', 'Peru'],
        ['attr', 'kept', 'yes'],
      ],
      {
        summary: 'Short.',
        sku: 'SKU-1',
        sourceId: 'src-1',
        priceFrom: true,
        price: { amount: '4', currency: 'EUR', frequency: 'month' },
        options: [{ name: 'cup', values: ['small', 'big'] }],
        variants: [
          { id: 'small', price: '4', available: true, values: ['small'] },
          { id: 'big', price: '5', available: true, values: ['big'] },
        ],
        visibility: 'pre-order',
      },
    );
    const merged = merge({ draft: draft([{ name: 'size', values: ['s'] }]), existing });
    expect(merged).toMatchObject({
      summary: 'Short.',
      sku: 'SKU-1',
      sourceId: 'src-1',
      priceFrom: true,
      price: { amount: '4', currency: 'EUR', frequency: 'month' },
      options: [{ name: 'cup', values: ['small', 'big'] }],
      visibility: 'pre-order',
    });
    expect(merged.variants).toHaveLength(2);
    expect(merged.preservedAttrs).toEqual([
      { name: 'origin', value: 'Peru' },
      { name: 'kept', value: 'yes' },
    ]);
    // The schema names it writes, so they are no free attrs.
    expect(merged.fieldNames).toEqual([]);
    const withField = merge({
      draft: draft([{ name: 'origin', values: ['Chile'] }]),
      existing,
    });
    expect(withField.fieldNames).toEqual(['origin']);
    expect(valuesOf(withField, 'origin')).toEqual(['Chile']);
    expect(valuesOf(withField, 'kept')).toEqual(['yes']);
  });

  it('builds with an effective schema of more than 30 names', () => {
    const fields = Array.from({ length: LIMITS.MAX_SCHEMA_FIELDS }, (_, index) => ({
      name: `f${index}`,
      label: `F${index}`,
      type: 'text' as const,
    }));
    const wide = effectiveFieldSchema(FieldSchemaInputSchema.parse({ fields }), [
      'halal',
      'kosher',
    ]);
    expect(wide.fields).toHaveLength(LIMITS.MAX_SCHEMA_FIELDS + 2);
    const merged = mergeDraftItem({
      draft: draft([{ name: 'f0', values: ['x'] }]),
      action: { kind: 'new', d: 'imp-new' },
      currency: 'EUR',
      schema: wide,
    });
    expect(() => buildCatalogItemEvent(merged)).not.toThrow();
    // Every name of it passed whole builds too.
    expect(() =>
      buildCatalogItemEvent({ ...merged, fieldNames: wide.fields.map((field) => field.name) }),
    ).not.toThrow();
  });
});

describe('draft schemas (5.3)', () => {
  it('caps a draft item’s attrs', () => {
    const attrs = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ name: `a${index}`, values: ['v'] }));
    const base = { title: 'T', sourceRef: ROW };
    expect(DraftItemSchema.safeParse({ ...base, attrs: attrs(LIMITS.MAX_ATTR_TAGS) }).success).toBe(
      true,
    );
    expect(
      DraftItemSchema.safeParse({ ...base, attrs: attrs(LIMITS.MAX_ATTR_TAGS + 1) }).success,
    ).toBe(false);
  });

  it('needs a page for a PDF block, not for an image', () => {
    expect(SourceRefSchema.safeParse({ kind: 'block', file: 0, block: 1 }).success).toBe(false);
    expect(SourceRefSchema.safeParse({ kind: 'block', file: 0, page: 2, block: 1 }).success).toBe(
      true,
    );
    expect(SourceRefSchema.safeParse({ kind: 'image', file: 0 }).success).toBe(true);
    expect(SourceRefSchema.safeParse({ kind: 'image', file: 0, page: 3 }).success).toBe(true);
    expect(SourceRefSchema.safeParse({ kind: 'image', file: 0, page: -1 }).success).toBe(false);
  });
});
