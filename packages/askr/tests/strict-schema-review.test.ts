import { describe, expect, it } from 'vitest';
import { FIELD_SCHEMA_D_TAG, KIND_FIELD_SCHEMA, LIMITS } from '../src/constants';
import type { CatalogAttr, CatalogItem } from '../src/events/catalog-item';
import {
  type FieldReading,
  type FieldSchemaInput,
  applySchema,
  attrProblems,
  buildFieldSchemaEvent,
  canonicalFieldSchema,
  effectiveFieldSchema,
  matchFieldFilter,
  parseFieldSchema,
  readFieldSchemaJson,
} from '../src/events/field-schema';

function rawSchema(content: unknown) {
  return {
    kind: KIND_FIELD_SCHEMA,
    tags: [['d', FIELD_SCHEMA_D_TAG]],
    content: JSON.stringify(content),
  };
}

function parsed(fields: unknown[]) {
  const schema = parseFieldSchema(rawSchema({ v: 1, fields }));
  if (schema === undefined) {
    throw new Error('schema did not parse');
  }
  return effectiveFieldSchema(schema);
}

function item(
  attrs: CatalogAttr[],
  dropped: string[] = [],
): Pick<CatalogItem, 'rawAttrs' | 'droppedAttrNames'> {
  return { rawAttrs: attrs, droppedAttrNames: dropped };
}

const attr = (name: string, value: string): CatalogAttr => ({ name, value });

function readOne(fields: unknown[], attrs: CatalogAttr[], dropped: string[] = []): FieldReading {
  const [reading] = applySchema(item(attrs, dropped), parsed(fields)).fields;
  if (reading === undefined) {
    throw new Error('no field');
  }
  return reading;
}

const ALLERGENS = {
  name: 'allergens',
  label: 'Allergens',
  type: 'multi-enum',
  values: [
    { id: 'milk', label: 'Milk' },
    { id: 'nuts', label: 'Nuts' },
  ],
  strict: true,
};

describe('a degraded strict field reads every value as unknown (4.1)', () => {
  const UNKNOWN_TYPE = { name: 'allergens', label: 'Allergens', type: 'colour', strict: true };
  const NO_VALUES = {
    name: 'allergens',
    label: 'Allergens',
    type: 'multi-enum',
    values: [{ id: 'none', label: 'None' }],
    strict: true,
  };

  it('flags a strict unknown type and a strict enum with no usable value', () => {
    expect(parsed([UNKNOWN_TYPE]).fields[0]).toMatchObject({ type: 'text', degraded: true });
    expect(parsed([NO_VALUES]).fields[0]).toMatchObject({ type: 'text', degraded: true });
    // Not strict: an unknown type is still flagged (a sticky name may make it strict), an
    // empty enum is dropped.
    expect(parsed([{ ...UNKNOWN_TYPE, strict: false }]).fields[0]).toMatchObject({
      type: 'text',
      strict: false,
      degraded: true,
    });
    expect(parsed([{ ...NO_VALUES, strict: false }]).fields).toEqual([]);
  });

  it('reads a non-strict unknown type made strict by a sticky name as unknown, not as text', () => {
    const schema = parseFieldSchema(
      rawSchema({ v: 1, fields: [{ ...UNKNOWN_TYPE, strict: false }] }),
    );
    const [reading] = applySchema(
      item([attr('allergens', 'milk')]),
      effectiveFieldSchema(schema, ['allergens']),
    ).fields;
    expect(reading).toMatchObject({ strict: true, state: 'unknown', complete: false });
    // Without the sticky name it is plain text.
    expect(
      readOne([{ ...UNKNOWN_TYPE, strict: false }], [attr('allergens', 'milk')]),
    ).toMatchObject({ state: 'values', values: ['milk'] });
  });

  it('reads none, a list with all-listed, or a single value as unknown, never as a list', () => {
    for (const shape of [UNKNOWN_TYPE, NO_VALUES]) {
      for (const values of [['none'], ['milk', 'all-listed'], ['milk'], ['anything at all']]) {
        const reading = readOne(
          [shape],
          values.map((value) => attr('allergens', value)),
        );
        expect(reading.state, values.join()).toBe('unknown');
        expect(reading.complete).toBe(false);
        expect(matchFieldFilter(reading, { none: ['nuts'] })).toBe('unconfirmed');
      }
    }
  });

  it('keeps the flag through the canonical JSON the server hands on', () => {
    const schema = parsed([UNKNOWN_TYPE, ALLERGENS]);
    const again = parseFieldSchema(rawSchema(JSON.parse(canonicalFieldSchema(schema))));
    expect(again?.fields[0]?.degraded).toBe(true);
    expect(again?.fields[1]?.degraded).toBeUndefined();
    // The server's JSON objects themselves, as the gateway sends them.
    const viaServer = readFieldSchemaJson(
      JSON.parse(JSON.stringify({ v: 1, fields: schema.fields })),
    );
    expect(viaServer?.fields[0]?.degraded).toBe(true);
    // The flag holds whatever `strict` is: a sticky name may make the field strict later.
    expect(parsed([{ ...ALLERGENS, strict: false, degraded: true }]).fields[0]?.degraded).toBe(
      true,
    );
    expect(parsed([{ ...ALLERGENS, degraded: true }]).fields[0]?.degraded).toBe(true);
  });

  it('lets no writer put a value in it', () => {
    expect(attrProblems(parsed([UNKNOWN_TYPE]), [attr('allergens', 'milk')])).toEqual([
      'Allergens (allergens) is strict but its definition cannot be read: publish the field schema again',
    ]);
  });

  it('reads a reserved id in strict text as unknown, plain text otherwise', () => {
    const text = { name: 'note', label: 'Note', type: 'text', strict: true };
    expect(readOne([text], [attr('note', 'none')]).state).toBe('unknown');
    expect(readOne([text], [attr('note', 'all-listed'), attr('note', 'x')]).state).toBe('unknown');
    expect(readOne([text], [attr('note', 'hand made')])).toMatchObject({
      state: 'values',
      values: ['hand made'],
      complete: true,
    });
    expect(readOne([{ ...text, strict: false }], [attr('note', 'none')]).values).toEqual(['none']);
  });
});

describe('a name given twice (4.1)', () => {
  it('stays strict when any of them is, and unknown unless both are the same strict field', () => {
    const loose = { ...ALLERGENS, strict: false };
    const first = parsed([loose, ALLERGENS]).fields;
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ strict: true, degraded: true });
    expect(parsed([ALLERGENS, loose]).fields[0]).toMatchObject({ strict: true, degraded: true });
    expect(parsed([ALLERGENS, ALLERGENS]).fields[0]?.degraded).toBeUndefined();
    expect(parsed([ALLERGENS, { ...ALLERGENS, label: 'Other' }]).fields[0]?.degraded).toBe(true);
    // Two non-strict ones: the first stands, degraded when they differ (a sticky name may make
    // it strict), plain when they are the same.
    expect(parsed([loose, { ...loose, label: 'Second' }]).fields[0]).toMatchObject({
      label: 'Allergens',
      strict: false,
      degraded: true,
    });
    expect(parsed([loose, loose]).fields[0]?.degraded).toBeUndefined();
  });

  it('reads a conflicting non-strict duplicate made strict by a sticky name as unknown', () => {
    const loose = { ...ALLERGENS, strict: false };
    const schema = parseFieldSchema(rawSchema({ v: 1, fields: [loose, { ...loose, label: 'B' }] }));
    const [reading] = applySchema(
      item([attr('allergens', 'milk')]),
      effectiveFieldSchema(schema, ['allergens']),
    ).fields;
    expect(reading?.state).toBe('unknown');
  });

  it('counts a case, width or edge-space variant as the same name', () => {
    for (const variant of ['Allergens', 'ＡＬＬＥＲＧＥＮＳ', 'allergens ']) {
      const fields = parsed([ALLERGENS, { ...ALLERGENS, name: variant }]).fields;
      expect(fields, variant).toHaveLength(1);
      expect(fields[0], variant).toMatchObject({ name: 'allergens', strict: true, degraded: true });
    }
    const loose = { ...ALLERGENS, strict: false };
    expect(parsed([loose, { ...loose, name: 'Allergens' }]).fields).toHaveLength(1);
    expect(parsed([loose, { ...loose, name: 'Allergens' }]).fields[0]?.degraded).toBe(true);
  });

  it('is refused at build time in any case', () => {
    expect(() =>
      buildFieldSchemaEvent({
        fields: [
          { name: 'allergens', label: 'A', type: 'text' },
          { name: 'Allergens', label: 'B', type: 'text' },
        ],
      }),
    ).toThrow(/ignoring case/);
    expect(() =>
      buildFieldSchemaEvent({
        fields: [
          { name: 'allergens', label: 'A', type: 'text' },
          { name: 'allergens ', label: 'B', type: 'text' },
        ],
      }),
    ).toThrow(/ignoring case/);
  });
});

describe('attrProblems with case-variant field names', () => {
  it('checks a variant attr against the first field of its folded name', () => {
    const schema = {
      fields: [
        { ...ALLERGENS, type: 'multi-enum' as const, retired: [], facet: false, onCard: false },
        {
          name: 'Allergens',
          label: 'Second',
          type: 'text' as const,
          values: [],
          retired: [],
          facet: false,
          onCard: false,
          strict: false,
        },
      ],
    };
    expect(attrProblems(schema, [attr('ALLERGENS', 'x')])).toContain(
      '"ALLERGENS" is the field Allergens (allergens) in another case: use "allergens"',
    );
  });
});

describe('a free attr never shadows a field in another case', () => {
  const schema = parsed([ALLERGENS]);

  it('is reported to a writer', () => {
    expect(attrProblems(schema, [attr('Allergens', 'none'), attr('Allergens', 'x')])).toEqual([
      '"Allergens" is the field Allergens (allergens) in another case: use "allergens"',
    ]);
    expect(attrProblems(schema, [attr('ALLERGENS', 'none')])).toHaveLength(1);
    expect(attrProblems(schema, [attr('ａｌｌｅｒｇｅｎｓ', 'none')])).toEqual([
      '"ａｌｌｅｒｇｅｎｓ" is the field Allergens (allergens) in another case: use "allergens"',
    ]);
    expect(attrProblems(schema, [attr('allergens ', 'none')])).toEqual([
      '"allergens " is the field Allergens (allergens) in another case: use "allergens"',
    ]);
    expect(attrProblems(schema, [attr('origin', 'x')])).toEqual([]);
  });

  it('is left out of the free attrs a reader shows', () => {
    const view = applySchema(item([attr('Allergens', 'none'), attr('origin', 'x')]), schema);
    expect(view.freeAttrs).toEqual([attr('origin', 'x')]);
    const spaced = applySchema(item([attr('allergens ', 'none'), attr('origin', 'x')]), schema);
    expect(spaced.freeAttrs).toEqual([attr('origin', 'x')]);
    expect(view.fields[0]?.state).toBe('unknown');
  });
});

describe('attr names count UTF-16 units, as every other length (4.1)', () => {
  const astral = `${'a'.repeat(31)}\u{1f600}`;

  it('refuses at build time and drops on read a name over 32 units', () => {
    expect(astral.length).toBe(33);
    expect(() =>
      buildFieldSchemaEvent({ fields: [{ name: astral, label: 'A', type: 'text' }] }),
    ).toThrow();
    expect(parsed([{ name: astral, label: 'A', type: 'text' }]).fields).toEqual([]);
    const fits = `${'a'.repeat(30)}\u{1f600}`;
    expect(parsed([{ name: fits, label: 'A', type: 'text' }]).fields[0]?.name).toBe(fits);
    expect(() =>
      buildFieldSchemaEvent({ fields: [{ name: fits, label: 'A', type: 'text' }] }),
    ).not.toThrow();
  });

  it('still refuses a leading space or a line break', () => {
    for (const name of [' a', 'a\nb', 'a b']) {
      expect(parsed([{ name, label: 'A', type: 'text' }]).fields, name).toEqual([]);
      expect(() =>
        buildFieldSchemaEvent({ fields: [{ name, label: 'A', type: 'text' }] }),
      ).toThrow();
    }
  });
});

describe('building a schema (4.1)', () => {
  it('refuses values on a non-enum field and repeated value ids', () => {
    expect(() =>
      buildFieldSchemaEvent({
        fields: [{ name: 'a', label: 'A', type: 'text', values: [{ id: 'x', label: 'X' }] }],
      }),
    ).toThrow('only enum fields have values');
    expect(() =>
      buildFieldSchemaEvent({
        fields: [
          {
            name: 'a',
            label: 'A',
            type: 'enum',
            values: [
              { id: 'x', label: 'X' },
              { id: 'x', label: 'Y' },
            ],
          },
        ],
      }),
    ).toThrow('value ids must be unique');
  });

  it('refuses content over the byte cap', () => {
    const big: FieldSchemaInput = {
      fields: Array.from({ length: 30 }, (_, fieldIndex) => ({
        name: `f${fieldIndex}`,
        label: 'L'.repeat(64),
        type: 'enum' as const,
        values: Array.from({ length: 40 }, (_, valueIndex) => ({
          id: `v${valueIndex}`,
          label: 'V'.repeat(64),
        })),
      })),
    };
    expect(() => buildFieldSchemaEvent(big)).toThrow('too large');
    expect(() => buildFieldSchemaEvent({ fields: (big.fields ?? []).slice(0, 2) })).not.toThrow();
  });

  it('writes retired ids into the content', () => {
    const event = buildFieldSchemaEvent({
      fields: [
        {
          name: 'a',
          label: 'A',
          type: 'enum',
          values: [{ id: 'x', label: 'X' }],
          retired: ['old'],
        },
      ],
    });
    expect(JSON.parse(event.content).fields[0].retired).toEqual(['old']);
    expect(parseFieldSchema(event)?.fields[0]?.retired).toEqual(['old']);
  });
});

describe('reading a schema field by field (4.1)', () => {
  it('cuts aliases to the cap', () => {
    const aliases = Array.from({ length: 8 }, (_, index) => `alias${index}`);
    const [field] = parsed([
      { name: 'a', label: 'A', type: 'enum', values: [{ id: 'x', label: 'X', aliases }] },
    ]).fields;
    expect(field?.values[0]?.aliases).toEqual(aliases.slice(0, LIMITS.MAX_FIELD_ALIASES));
  });

  it('takes strict only from a boolean true', () => {
    for (const strict of ['true', 1, 'yes', null]) {
      expect(
        parsed([{ name: 'a', label: 'A', type: 'text', strict }]).fields[0]?.strict,
        String(strict),
      ).toBe(false);
    }
    expect(parsed([{ name: 'a', label: 'A', type: 'text', strict: true }]).fields[0]?.strict).toBe(
      true,
    );
  });

  it('keeps the first of repeated value ids', () => {
    const [field] = parsed([
      {
        name: 'a',
        label: 'A',
        type: 'enum',
        values: [
          { id: 'x', label: 'First' },
          { id: 'x', label: 'Second' },
          { id: 'y', label: 'Y' },
        ],
      },
    ]).fields;
    expect(field?.values.map((value) => value.label)).toEqual(['First', 'Y']);
  });

  it('reads at most the field cap', () => {
    const fields = Array.from({ length: LIMITS.MAX_SCHEMA_FIELDS + 1 }, (_, index) => ({
      name: `f${index}`,
      label: 'F',
      type: 'text',
    }));
    expect(parsed(fields).fields).toHaveLength(LIMITS.MAX_SCHEMA_FIELDS);
  });
});

describe('reading values on a product (4.2, 4.3)', () => {
  const DATE = { name: 'd', label: 'D', type: 'date', strict: true };
  const BOOL = { name: 'b', label: 'B', type: 'bool', strict: true };
  const ENUM = {
    name: 'e',
    label: 'E',
    type: 'enum',
    values: [
      { id: 'x', label: 'X' },
      { id: 'y', label: 'Y' },
    ],
    strict: true,
  };

  it('refuses a date that does not exist', () => {
    expect(readOne([DATE], [attr('d', '2026-02-30')]).state).toBe('unknown');
    expect(readOne([DATE], [attr('d', '2026-02-28')]).values).toEqual(['2026-02-28']);
    expect(readOne([DATE], [attr('d', '2026-2-28')]).state).toBe('unknown');
    expect(attrProblems(parsed([DATE]), [attr('d', '2026-02-30')])).toHaveLength(1);
    expect(attrProblems(parsed([DATE]), [attr('d', '2024-02-29')])).toEqual([]);
  });

  it('reads a dropped tag as unknown only on a strict field', () => {
    const loose = { ...ALLERGENS, strict: false };
    expect(readOne([ALLERGENS], [attr('allergens', 'milk')], ['allergens']).state).toBe('unknown');
    expect(readOne([loose], [attr('allergens', 'milk')], ['allergens'])).toMatchObject({
      state: 'values',
      values: ['milk'],
    });
  });

  it('reads an enum: none alone, and on a strict one any doubt as unknown', () => {
    expect(readOne([ENUM], [attr('e', 'none')]).state).toBe('none');
    expect(readOne([ENUM], [attr('e', 'x'), attr('e', 'y')]).state).toBe('unknown');
    expect(readOne([ENUM], [attr('e', 'z')]).state).toBe('unknown');
    expect(readOne([ENUM], [attr('e', 'x'), attr('e', 'z')]).state).toBe('unknown');
    expect(readOne([ENUM], [attr('e', 'x')])).toMatchObject({ state: 'values', values: ['x'] });
    // Not strict: the first known value stands.
    expect(readOne([{ ...ENUM, strict: false }], [attr('e', 'z'), attr('e', 'y')]).values).toEqual([
      'y',
    ]);
  });

  it('reads a strict scalar with two values or a bad one as unknown', () => {
    expect(readOne([BOOL], [attr('b', 'yes'), attr('b', 'maybe')]).state).toBe('unknown');
    expect(readOne([BOOL], [attr('b', 'maybe')]).state).toBe('unknown');
    expect(readOne([BOOL], [attr('b', 'yes')]).values).toEqual(['yes']);
    expect(
      readOne([{ ...BOOL, strict: false }], [attr('b', 'yes'), attr('b', 'maybe')]).values,
    ).toEqual(['yes']);
  });

  it('lets a writer give a scalar one value only', () => {
    expect(attrProblems(parsed([BOOL]), [attr('b', 'yes'), attr('b', 'no')])).toEqual([
      'B (b) takes one value, not yes, no',
    ]);
  });
});

describe('field filters, each bound (4.4)', () => {
  function reading(overrides: Partial<FieldReading>): FieldReading {
    return {
      name: 'f',
      label: 'F',
      type: 'multi-enum',
      strict: true,
      state: 'values',
      values: [],
      labels: [],
      complete: true,
      ...overrides,
    };
  }

  it('fails an any filter on explicit none', () => {
    expect(matchFieldFilter(reading({ state: 'none' }), { any: ['milk'] })).toBe('fail');
  });

  it('checks the state for is, and the dates', () => {
    const odd = reading({ type: 'bool', state: 'none', values: ['yes'] });
    expect(matchFieldFilter(odd, { is: 'yes' })).toBe('fail');
    expect(matchFieldFilter(reading({ type: 'bool', values: ['yes'] }), { is: 'yes' })).toBe(
      'match',
    );
    const oddDate = reading({ type: 'date', state: 'none', values: ['2026-05-01'] });
    expect(matchFieldFilter(oddDate, { from: '2026-01-01' })).toBe('fail');
  });

  it('takes number bounds inclusive', () => {
    const ten = reading({ type: 'number', values: ['10'] });
    expect(matchFieldFilter(ten, { max: '10' })).toBe('match');
    expect(matchFieldFilter(ten, { max: '9.99' })).toBe('fail');
    expect(matchFieldFilter(ten, { min: '10' })).toBe('match');
    expect(matchFieldFilter(ten, { min: '10.01' })).toBe('fail');
  });

  it('takes date bounds inclusive', () => {
    const may = reading({ type: 'date', values: ['2026-05-01'] });
    expect(matchFieldFilter(may, { to: '2026-05-01' })).toBe('match');
    expect(matchFieldFilter(may, { to: '2026-04-30' })).toBe('fail');
    expect(matchFieldFilter(may, { from: '2026-05-01' })).toBe('match');
    expect(matchFieldFilter(may, { from: '2026-05-02' })).toBe('fail');
  });
});

describe('sticky strict names compare folded (round 3 F4)', () => {
  const schemaOf = (fields: unknown[]) => {
    const schema = parseFieldSchema(rawSchema({ v: 1, fields }));
    if (schema === undefined) {
      throw new Error('schema did not parse');
    }
    return schema;
  };

  it('a sticky name in another case makes the field strict, never a second undefined one', () => {
    const effective = effectiveFieldSchema(schemaOf([{ ...ALLERGENS, strict: false }]), [
      'Allergens',
    ]);
    expect(effective.fields.map((field) => [field.name, field.strict])).toEqual([
      ['allergens', true],
    ]);
    expect(effective.undefinedStrict).toEqual([]);
  });

  it('a field named in another case than its sticky name is that field, never a second one', () => {
    const effective = effectiveFieldSchema(
      schemaOf([{ ...ALLERGENS, name: 'Allergens', strict: false }]),
      ['allergens'],
    );
    expect(effective.fields.map((field) => [field.name, field.strict])).toEqual([
      ['Allergens', true],
    ]);
    expect(effective.undefinedStrict).toEqual([]);
  });

  it('case variants of one sticky name with no definition are one undefined field', () => {
    const effective = effectiveFieldSchema(undefined, ['Halal', 'halal', 'kosher']);
    expect(effective.undefinedStrict).toEqual(['Halal', 'kosher']);
    expect(effective.fields.map((field) => field.name)).toEqual(['Halal', 'kosher']);
  });

  it('a field made strict by a folded sticky name reads unknown values as not specified', () => {
    const effective = effectiveFieldSchema(schemaOf([{ ...ALLERGENS, strict: false }]), [
      'ALLERGENS',
    ]);
    const [reading] = applySchema(item([attr('allergens', 'soy')]), effective).fields;
    expect(reading?.strict).toBe(true);
    expect(reading?.state).not.toBe('values');
  });
});
