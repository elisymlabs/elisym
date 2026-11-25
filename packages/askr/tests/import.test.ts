import { describe, expect, it } from 'vitest';
import { buildCatalogItemEvent, parseCatalogItem } from '../src/events/catalog-item';
import {
  type FieldDefinition,
  FieldSchemaInputSchema,
  effectiveFieldSchema,
} from '../src/events/field-schema';
import {
  type DraftItem,
  type SourceRef,
  autoAcceptStrict,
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
const ALLERGENS = SCHEMA.fields[0] as FieldDefinition;
const SPICY = SCHEMA.fields[1] as FieldDefinition;
const ROW: SourceRef = { kind: 'row', file: 0, row: 3 };

const accept = (input: {
  valueId: string;
  evidence: string | undefined;
  sourceText: string | undefined;
  language?: string;
  sourceRef?: SourceRef;
  field?: FieldDefinition;
  title?: string;
}) =>
  autoAcceptStrict({
    field: input.field ?? ALLERGENS,
    valueId: input.valueId,
    evidence: input.evidence,
    sourceText: input.sourceText,
    sourceRef: input.sourceRef ?? ROW,
    // The row's first word stands for the item's title unless the test names one.
    title: input.title ?? /^[\p{L}\p{N}]+/u.exec(input.sourceText ?? '')?.[0] ?? '',
    otherTitles: [],
    language: input.language ?? 'en',
  });

describe('strict values from an import (5.5)', () => {
  it('accepts a positive value whose evidence is in its own row and names the label', () => {
    expect(
      accept({
        valueId: 'milk',
        evidence: 'contains milk',
        sourceText: 'Latte; 4.50; contains  MILK',
      }),
    ).toBe(true);
    expect(
      accept({ valueId: 'nuts', evidence: 'peanuts', sourceText: 'Satay; allergens: peanuts' }),
    ).toBe(true);
    // Named but never stated: a list of words is not "contains".
    expect(accept({ valueId: 'nuts', evidence: 'peanuts', sourceText: 'Satay, peanuts' })).toBe(
      false,
    );
  });

  it('rejects evidence from another row, without the label, or invented by the model', () => {
    expect(
      accept({ valueId: 'milk', evidence: 'contains milk', sourceText: 'Espresso; 2.00' }),
    ).toBe(false);
    expect(accept({ valueId: 'milk', evidence: 'creamy', sourceText: 'Latte, creamy' })).toBe(
      false,
    );
    expect(accept({ valueId: 'milk', evidence: undefined, sourceText: 'Latte, milk' })).toBe(false);
    // A word that only contains the label is not the label.
    expect(accept({ valueId: 'milk', evidence: 'milkshake', sourceText: 'milkshake' })).toBe(false);
  });

  it('never accepts a negated or doubtful mention, on either side of the label', () => {
    for (const evidence of [
      'gluten-free',
      'free of nuts',
      'nuts: no',
      'Nuts - none',
      'may contain traces of nuts',
      'made in a facility that handles nuts',
      'no milk',
    ]) {
      const valueId = /nuts/i.test(evidence) ? 'nuts' : /milk/i.test(evidence) ? 'milk' : 'gluten';
      expect(accept({ valueId, evidence, sourceText: evidence }), evidence).toBe(false);
    }
    // cspell:disable
    expect(
      accept({
        valueId: 'gluten',
        evidence: 'без глютена',
        sourceText: 'Хлеб без глютена',
        language: 'ru',
      }),
    ).toBe(false);
    expect(
      accept({
        valueId: 'gluten',
        evidence: 'глютен',
        sourceText: 'Хлеб, содержит глютен',
        language: 'ru',
      }),
    ).toBe(true);
    // cspell:enable
  });

  it('reads the source around the label, not only the words the extractor chose (review)', () => {
    // The model picks "nuts" out of "no nuts": the "no" outside its evidence still counts.
    expect(accept({ valueId: 'nuts', evidence: 'nuts', sourceText: 'Satay sauce, no nuts' })).toBe(
      false,
    );
    expect(accept({ valueId: 'milk', evidence: 'milk', sourceText: 'Latte; contains milk' })).toBe(
      true,
    );
    // Table answers: a one-letter or 0 cell, or a "no" mark.
    for (const sourceText of [
      'Nuts: N',
      'nuts | x',
      'Nuts 0',
      'Nuts: Y',
      'nuts \u2717',
      'Nuts: false',
    ]) {
      expect(accept({ valueId: 'nuts', evidence: 'Nuts', sourceText }), sourceText).toBe(false);
    }
    // An empty or dashed cell next to the label states nothing.
    for (const sourceText of ['Pad thai | Nuts: -', 'Pad thai | nuts \u2014', 'Pad thai, nuts:']) {
      expect(accept({ valueId: 'nuts', evidence: 'nuts', sourceText }), sourceText).toBe(false);
    }
    // Evidence word for word in the source, punctuation aside.
    expect(
      accept({ valueId: 'nuts', evidence: 'with nuts inside', sourceText: 'with nuts, inside' }),
    ).toBe(true);
    expect(accept({ valueId: 'nuts', evidence: 'peanut', sourceText: 'peanuts' })).toBe(false);
  });

  it('never accepts none, a bool, an image source, or a language without a marker list', () => {
    expect(accept({ valueId: 'none', evidence: 'none', sourceText: 'none' })).toBe(false);
    expect(accept({ valueId: 'yes', evidence: 'spicy', sourceText: 'spicy', field: SPICY })).toBe(
      false,
    );
    expect(
      accept({
        valueId: 'milk',
        evidence: 'milk',
        sourceText: 'milk',
        sourceRef: { kind: 'image', file: 0 },
      }),
    ).toBe(false);
    expect(accept({ valueId: 'milk', evidence: 'milk', sourceText: 'milk', language: 'ja' })).toBe(
      false,
    );
    expect(accept({ valueId: 'milk', evidence: 'milk', sourceText: 'milk', language: 'it' })).toBe(
      false,
    );
  });

  it('counts only aliases the schema had before the import', () => {
    const before = {
      ...ALLERGENS,
      values: ALLERGENS.values.map((value) => ({ ...value, aliases: [] })),
    };
    expect(
      accept({ valueId: 'nuts', evidence: 'peanuts', sourceText: 'peanuts', field: before }),
    ).toBe(false);
  });
});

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
