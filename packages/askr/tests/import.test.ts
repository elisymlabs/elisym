import { describe, expect, it } from 'vitest';
import { buildCatalogItemEvent, parseCatalogItem } from '../src/events/catalog-item';
import { FieldSchemaInputSchema, effectiveFieldSchema } from '../src/events/field-schema';
import {
  type DraftItem,
  type SourceRef,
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
          { id: 'nuts', label: 'Nuts', aliases: ['peanuts'] },
          { id: 'milk', label: 'Milk' },
          // cspell:disable-next-line
          { id: 'gluten', label: 'Gluten', aliases: ['глютен'] },
        ],
      },
      { name: 'spicy', label: 'Spicy', type: 'bool', strict: true },
      { name: 'origin', label: 'Origin', type: 'text' },
    ],
  }),
);
const ROW: SourceRef = { kind: 'row', file: 0, row: 3 };

describe('importItemD and planImport (5.4)', () => {
  it('a d of hex for any script, distinct for repeated rows', async () => {
    const first = await importItemD('Борщ', 'Супы', 0);
    expect(first).toMatch(/^imp-[0-9a-f]{12}$/);
    expect(await importItemD('  борщ ', 'супы', 0)).toBe(first);
    expect(await importItemD('Борщ', 'Супы', 1)).not.toBe(first);
  });

  it('updates exact title matches in the same first topic, pairing repeats in order', async () => {
    const existing = [
      { d: 'b', title: 'Soup', topics: ['starters'], createdAt: 20 },
      { d: 'a', title: 'soup', topics: ['Starters'], createdAt: 10 },
      { d: 'c', title: 'Soup', topics: ['mains'], createdAt: 5 },
    ];
    const draft = [
      { title: 'SOUP', topics: ['starters'] },
      { title: 'Soup', topics: ['starters'] },
      { title: 'Soup', topics: ['starters'] },
      { title: 'Salad', topics: ['starters'] },
    ];
    const actions = await planImport(draft, existing);
    expect(actions.slice(0, 2)).toEqual([
      { kind: 'update', d: 'a' },
      { kind: 'update', d: 'b' },
    ]);
    expect(actions[2]).toMatchObject({ kind: 'new' });
    expect(actions[3]).toMatchObject({ kind: 'new' });
    expect(actions[2]?.d).not.toBe(actions[3]?.d);
    // A stated id decides, whatever the title.
    expect(
      await planImport(
        [
          { d: 'c', title: 'Renamed', topics: [] },
          { d: 'fresh', title: 'Soup', topics: ['starters'] },
        ],
        existing,
      ),
    ).toEqual([
      { kind: 'update', d: 'c' },
      { kind: 'new', d: 'fresh' },
    ]);
  });
});

describe('mergeDraftItem (5.4, S1)', () => {
  const key = testKey();
  function listing(attrs: { name: string; value: string }[], extra = {}) {
    const item = parseCatalogItem(
      sign(
        buildCatalogItemEvent({
          d: 'latte',
          title: 'Latte',
          description: 'Old text.',
          price: { amount: '4', currency: 'EUR' },
          images: ['https://cdn.example.com/latte.jpg'],
          url: 'https://cafe.example.com/latte',
          topics: ['coffee'],
          attrs,
          fieldNames: ['allergens', 'spicy', 'origin'],
          createdAt: NOW - 10,
          ...extra,
        }),
        key,
      ),
      { now: NOW },
    );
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
  const attrValues = (input: ReturnType<typeof mergeDraftItem>, name: string) =>
    [...input.attrs, ...(input.preservedAttrs ?? [])]
      .filter((attr) => attr.name === name)
      .map((attr) => attr.value);

  it('an update changes only what the draft sets, past the 30th attr too', () => {
    const filler = Array.from({ length: 30 }, (_unused, index) => ({
      name: `x${index}`,
      value: 'v',
    }));
    const existing = listing([...filler, { name: 'allergens', value: 'milk' }]);
    const merged = mergeDraftItem({
      draft: draft([{ name: 'origin', values: ['Italy'] }]),
      action: { kind: 'update', d: 'latte' },
      existing,
      currency: 'EUR',
      schema: SCHEMA,
    });
    expect(merged.price.amount).toBe('4.5');
    expect(merged.description).toBe('Old text.');
    expect(merged.images).toEqual(['https://cdn.example.com/latte.jpg']);
    expect(merged.url).toBe('https://cafe.example.com/latte');
    expect(merged.topics).toEqual(['coffee']);
    expect(attrValues(merged, 'origin')).toEqual(['Italy']);
    expect(attrValues(merged, 'allergens')).toEqual(['milk']);
    expect(attrValues(merged, 'x29')).toEqual(['v']);
  });

  it('writes only the strict values the row decided; a conflict keeps the existing by default', () => {
    const existing = listing([{ name: 'allergens', value: 'milk' }]);
    const proposed = draft([{ name: 'allergens', values: ['nuts'] }]);
    const undecided = mergeDraftItem({
      draft: proposed,
      action: { kind: 'update', d: 'latte' },
      existing,
      currency: 'EUR',
      schema: SCHEMA,
    });
    expect(attrValues(undecided, 'allergens')).toEqual(['milk']);
    const kept = mergeDraftItem({
      draft: proposed,
      action: { kind: 'update', d: 'latte' },
      existing,
      currency: 'EUR',
      schema: SCHEMA,
      decisions: { strictValues: { allergens: ['nuts'] } },
    });
    expect(attrValues(kept, 'allergens')).toEqual(['milk']);
    const taken = mergeDraftItem({
      draft: proposed,
      action: { kind: 'update', d: 'latte' },
      existing,
      currency: 'EUR',
      schema: SCHEMA,
      decisions: { strictValues: { allergens: ['nuts'] }, conflicts: { allergens: 'draft' } },
    });
    expect(attrValues(taken, 'allergens')).toEqual(['nuts']);
  });

  it('a ticked value fills an unknown strict field with no conflict to resolve (5.4)', () => {
    // Unknown: the listing has no allergens tag. Neither "keep" (the default) nor any conflict
    // choice is needed: the ticked draft value is written.
    const unknown = listing([{ name: 'origin', value: 'Italy' }]);
    const filled = mergeDraftItem({
      draft: draft([{ name: 'allergens', values: ['nuts'] }]),
      action: { kind: 'update', d: 'latte' },
      existing: unknown,
      currency: 'EUR',
      schema: SCHEMA,
      decisions: { strictValues: { allergens: ['nuts'] } },
    });
    expect(attrValues(filled, 'allergens')).toEqual(['nuts']);
    // Not ticked: it stays unknown.
    const unticked = mergeDraftItem({
      draft: draft([{ name: 'allergens', values: ['nuts'] }]),
      action: { kind: 'update', d: 'latte' },
      existing: unknown,
      currency: 'EUR',
      schema: SCHEMA,
    });
    expect(attrValues(unticked, 'allergens')).toEqual([]);
  });

  it('a changed strict list loses all-listed unless ticked again; an equal one keeps it', () => {
    const complete = listing([
      { name: 'allergens', value: 'milk' },
      { name: 'allergens', value: 'all-listed' },
    ]);
    const same = mergeDraftItem({
      draft: draft([{ name: 'allergens', values: ['milk'] }]),
      action: { kind: 'update', d: 'latte' },
      existing: complete,
      currency: 'EUR',
      schema: SCHEMA,
      decisions: { strictValues: { allergens: ['milk'] } },
    });
    expect(attrValues(same, 'allergens').sort()).toEqual(['all-listed', 'milk']);
    const changed = mergeDraftItem({
      draft: draft([{ name: 'allergens', values: ['milk', 'nuts'] }]),
      action: { kind: 'update', d: 'latte' },
      existing: complete,
      currency: 'EUR',
      schema: SCHEMA,
      decisions: {
        strictValues: { allergens: ['milk', 'nuts'] },
        conflicts: { allergens: 'draft' },
      },
    });
    expect(attrValues(changed, 'allergens').sort()).toEqual(['milk', 'nuts']);
    const ticked = mergeDraftItem({
      draft: draft([{ name: 'allergens', values: ['milk', 'nuts'] }]),
      action: { kind: 'update', d: 'latte' },
      existing: complete,
      currency: 'EUR',
      schema: SCHEMA,
      decisions: {
        strictValues: { allergens: ['milk', 'nuts'] },
        conflicts: { allergens: 'draft' },
        complete: ['allergens'],
      },
    });
    expect(attrValues(ticked, 'allergens').sort()).toEqual(['all-listed', 'milk', 'nuts']);
  });

  it('an item with variants keeps its price; a new item starts on sale with the draft fields', () => {
    const withVariants = listing([], {
      options: [{ name: 'size', values: ['S', 'L'] }],
      variants: [
        { id: 's', price: '4', available: true, values: ['S'] },
        { id: 'l', price: '5', available: true, values: ['L'] },
      ],
    });
    expect(
      mergeDraftItem({
        draft: draft([], { price: '9' }),
        action: { kind: 'update', d: 'latte' },
        existing: withVariants,
        currency: 'EUR',
        schema: SCHEMA,
      }).price.amount,
    ).toBe('4');
    const created = mergeDraftItem({
      draft: draft([{ name: 'allergens', values: ['milk'] }], {
        topics: ['coffee'],
        description: 'New.',
      }),
      action: { kind: 'new', d: 'imp-0123456789ab' },
      currency: 'EUR',
      schema: SCHEMA,
    });
    expect(created).toMatchObject({
      d: 'imp-0123456789ab',
      price: { amount: '4.5', currency: 'EUR' },
      topics: ['coffee'],
      visibility: 'on-sale',
      description: 'New.',
    });
    // Strict values nobody accepted are not written: the field stays unknown.
    expect(attrValues(created, 'allergens')).toEqual([]);
  });
});
