import { describe, expect, it } from 'vitest';
import {
  type FieldDefinition,
  FieldSchemaInputSchema,
  effectiveFieldSchema,
} from '../src/events/field-schema';
import {
  NEGATION_MARKERS,
  POSITIVE_MARKERS,
  type SourceRef,
  autoAcceptStrict,
} from '../src/import';

// cspell:disable
const SCHEMA = effectiveFieldSchema(
  FieldSchemaInputSchema.parse({
    fields: [
      {
        name: 'allergens',
        label: 'Allergens',
        type: 'multi-enum',
        strict: true,
        values: [
          { id: 'milk', label: 'Milk', aliases: ['Milch', 'leche', 'молоко', 'молока', 'lait'] },
          { id: 'wheat', label: 'Wheat', aliases: ['Weizen', 'trigo', 'пшеница', 'blé'] },
          { id: 'nuts', label: 'Nuts', aliases: ['tree nuts'] },
          { id: 'egg', label: 'Egg', aliases: ['oeuf'] },
        ],
      },
      {
        name: 'course',
        label: 'Course',
        type: 'enum',
        strict: true,
        values: [{ id: 'main', label: 'Main' }],
      },
      { name: 'spicy', label: 'Spicy', type: 'bool', strict: true },
      { name: 'weight', label: 'Weight', type: 'number', strict: true },
    ],
  }),
);
// cspell:enable
const field = (name: string): FieldDefinition => {
  const found = SCHEMA.fields.find((entry) => entry.name === name);
  if (found === undefined) {
    throw new Error(`no field ${name}`);
  }
  return found;
};
const ALLERGENS = field('allergens');
const ROW: SourceRef = { kind: 'row', file: 0, row: 1 };
/** U+2014, written by code point: the repo keeps that character out of its sources. */
const EM_DASH = String.fromCodePoint(0x2014);

interface Case {
  /** The source part after the item's title "Dish." (its own clause). */
  text: string;
  valueId?: string;
  /** Defaults to `text`. */
  evidence?: string;
  language?: string;
  title?: string;
  otherTitles?: string[];
  /** The whole source part, when the test sets it (no "Dish." before it). */
  sourceText?: string;
  sourceRef?: SourceRef;
  field?: FieldDefinition;
}

function accept(input: Case): boolean {
  return autoAcceptStrict({
    field: input.field ?? ALLERGENS,
    valueId: input.valueId ?? 'milk',
    evidence: input.evidence ?? input.text,
    sourceRef: input.sourceRef ?? ROW,
    sourceText: input.sourceText ?? `Dish. ${input.text}`,
    title: input.title ?? 'Dish',
    otherTitles: input.otherTitles ?? [],
    language: input.language ?? 'en',
  });
}

describe('the evidence rule accepts only what the source states outright (5.5)', () => {
  it('accepts a plain stated list in every supported language', () => {
    expect(accept({ text: 'Contains: milk, wheat' })).toBe(true);
    expect(accept({ text: 'Contains: milk, wheat', valueId: 'wheat' })).toBe(true);
    expect(accept({ text: 'Allergens: wheat, milk' })).toBe(true);
    expect(accept({ text: 'Contains wheat and milk' })).toBe(true);
    // cspell:disable
    expect(accept({ text: 'Enthält Weizen und Milch', language: 'de' })).toBe(true);
    expect(accept({ text: 'Contiene trigo y leche', language: 'es' })).toBe(true);
    expect(accept({ text: 'Состав: пшеница и молоко', language: 'ru' })).toBe(true);
    expect(accept({ text: 'Contient blé et lait', language: 'fr' })).toBe(true);
    // cspell:enable
  });

  it('refuses every denied, doubted or qualified value the review found', () => {
    // cspell:disable
    const refused: Case[] = [
      { text: 'Contains neither milk nor nuts' },
      { text: 'Allergens: wheat. Milk: absent' },
      { text: "Contains wheat. Doesn't include any added milk" },
      { text: 'Contains wheat. Doesn’t include any added milk' },
      { text: 'We never use milk' },
      { text: 'Safe for those who avoid milk' },
      { text: 'Contains milk unknown' },
      { text: 'Contains milk removed on request' },
      { text: 'Allergene: Weizen, Milch: nein', language: 'de' },
      { text: 'Enthält weder Milch noch Weizen', language: 'de' },
      { text: 'Contiene trigo, ni leche', language: 'es' },
      { text: 'Contiene trigo. Leche tampoco', language: 'es' },
      { text: 'Con trigo, nunca leche', language: 'es' },
      { text: 'Аллергены: пшеница. Молоко отсутствует', language: 'ru' },
      { text: 'Состав: пшеница, ни молока', language: 'ru' },
      { text: 'Состав: молока нету', language: 'ru' },
      { text: 'Contient ni lait ni oeuf', language: 'fr' },
      { text: 'Allergènes: lait absent', language: 'fr' },
      { text: 'Allergens: wheat, milk: -' },
      { text: 'Allergens: wheat, milk: –' },
      { text: `Allergens: wheat, milk: ${EM_DASH}` },
      { text: 'Allergens: ☐ milk ☑ wheat' },
      { text: 'Contains milk ⛔' },
      { text: 'Contains milk ❎' },
      { text: 'Contains milk?' },
      // Another language than the catalog's: a bilingual menu.
      { text: 'Allergene: Weizen; milk: no', language: 'de' },
      { text: 'Contains almond milk' },
      { text: 'Contains oat milk' },
      { text: 'Contains coconut milk' },
      { text: 'Contains wheat, oat milk' },
    ];
    // cspell:enable
    for (const entry of refused) {
      expect(accept(entry), entry.text).toBe(false);
    }
  });

  it('refuses another item’s value in the same source part (title rule)', () => {
    const sourceText = 'Pasta: contains milk. Salad: fresh greens';
    expect(
      accept({
        text: '',
        sourceText,
        evidence: 'contains milk',
        title: 'Salad',
        otherTitles: ['Pasta'],
      }),
    ).toBe(false);
    expect(
      accept({
        text: '',
        sourceText,
        evidence: 'contains milk',
        title: 'Pasta',
        otherTitles: ['Salad'],
      }),
    ).toBe(true);
    // The title must stand in the source part at all.
    expect(accept({ text: 'Contains milk', sourceText: 'Contains milk', title: 'Pasta' })).toBe(
      false,
    );
    // Evidence after the next item's title is not this item's.
    expect(
      accept({
        text: '',
        sourceText: 'Salad. Contains milk. Pasta',
        evidence: 'contains milk',
        title: 'Pasta',
        otherTitles: ['Salad'],
      }),
    ).toBe(false);
    expect(
      accept({
        text: '',
        sourceText: 'Salad. Contains milk. Pasta',
        evidence: 'contains milk',
        title: 'Salad',
        otherTitles: ['Pasta'],
      }),
    ).toBe(true);
    // A title only another title's words hold is two items it cannot tell apart.
    expect(
      accept({
        text: '',
        sourceText: 'Cheese cake, contains milk',
        evidence: 'contains milk',
        title: 'Cake',
        otherTitles: ['Cheese cake'],
      }),
    ).toBe(false);
    // Another title not in this source part changes nothing.
    expect(accept({ text: 'Contains milk', otherTitles: ['Salad'] })).toBe(true);
  });

  it('needs the list opened within this item’s stretch, not before its title', () => {
    const sourceText = 'Pasta contains wheat, Salad, milk';
    expect(
      accept({ text: '', sourceText, evidence: 'milk', title: 'Salad', otherTitles: ['Pasta'] }),
    ).toBe(false);
    expect(
      accept({
        text: '',
        sourceText: 'Pasta, wheat. Salad contains milk',
        evidence: 'milk',
        title: 'Salad',
        otherTitles: ['Pasta'],
      }),
    ).toBe(true);
  });
});

describe('each check of the evidence rule on its own (5.5)', () => {
  it('never accepts from an image, whatever it says', () => {
    expect(accept({ text: 'Contains milk', sourceRef: { kind: 'image', file: 0 } })).toBe(false);
    expect(accept({ text: 'Contains milk', sourceRef: { kind: 'image', file: 0, page: 1 } })).toBe(
      false,
    );
    expect(
      accept({ text: 'Contains milk', sourceRef: { kind: 'lines', file: 0, from: 1, to: 2 } }),
    ).toBe(true);
  });

  it('accepts a single enum but never a bool or a number field', () => {
    expect(accept({ text: 'With main', field: field('course'), valueId: 'main' })).toBe(true);
    const asBool: FieldDefinition = { ...field('course'), type: 'bool' };
    const asNumber: FieldDefinition = { ...field('course'), type: 'number' };
    const asText: FieldDefinition = { ...field('course'), type: 'text' };
    for (const shape of [asBool, asNumber, asText]) {
      expect(accept({ text: 'With main', field: shape, valueId: 'main' }), shape.type).toBe(false);
    }
    expect(accept({ text: 'With yes', field: field('spicy'), valueId: 'yes' })).toBe(false);
  });

  it('never accepts a reserved id, even one a hand-made field lists', () => {
    const reserved: FieldDefinition = {
      ...ALLERGENS,
      values: [{ id: 'all-listed', label: 'Milk', aliases: [] }],
    };
    const plain: FieldDefinition = {
      ...ALLERGENS,
      values: [{ id: 'dairy', label: 'Milk', aliases: [] }],
    };
    expect(accept({ text: 'Contains milk', field: plain, valueId: 'dairy' })).toBe(true);
    expect(accept({ text: 'Contains milk', field: reserved, valueId: 'all-listed' })).toBe(false);
    expect(accept({ text: 'Contains milk', valueId: 'cheese' })).toBe(false);
  });

  it('takes the language without its region, and refuses one with no marker list', () => {
    // cspell:disable
    for (const language of ['de-AT', 'de_AT', 'DE', 'de']) {
      expect(accept({ text: 'Enthält Milch', language }), language).toBe(true);
    }
    // cspell:enable
    for (const language of ['it', 'ja', 'xx-de', '', 'constructor', 'toString']) {
      expect(accept({ text: 'Contains milk', language }), language).toBe(false);
    }
  });

  it('needs the evidence word for word in the source, and not empty', () => {
    expect(accept({ text: 'Includes milk', evidence: 'includes milk' })).toBe(true);
    expect(accept({ text: 'Includes milk', evidence: 'contains milk' })).toBe(false);
    expect(accept({ text: 'Includes milk', evidence: '' })).toBe(false);
    expect(accept({ text: 'Includes milk', evidence: ' !! ' })).toBe(false);
    expect(
      autoAcceptStrict({
        field: ALLERGENS,
        valueId: 'milk',
        evidence: 'milk',
        sourceRef: ROW,
        sourceText: undefined,
        title: 'Dish',
        otherTitles: [],
        language: 'en',
      }),
    ).toBe(false);
    expect(
      autoAcceptStrict({
        field: ALLERGENS,
        valueId: 'milk',
        evidence: undefined,
        sourceRef: ROW,
        sourceText: 'Dish. Contains milk',
        title: 'Dish',
        otherTitles: [],
        language: 'en',
      }),
    ).toBe(false);
  });

  it('needs the label or an alias in the evidence itself', () => {
    expect(accept({ text: 'Contains milk', evidence: 'contains' })).toBe(false);
    expect(accept({ text: 'Contains milk', evidence: 'milk' })).toBe(true);
    // A multi-word alias holds the label: the shorter one inside it is not a second mention.
    expect(accept({ text: 'Contains tree nuts', valueId: 'nuts' })).toBe(true);
    // The evidence must hold a whole mention, not part of a longer one.
    expect(accept({ text: 'Contains tree nuts', valueId: 'nuts', evidence: 'nuts' })).toBe(false);
    // A label and an alias that read the same are one mention, not two hiding each other.
    const twice: FieldDefinition = {
      ...ALLERGENS,
      values: [{ id: 'milk', label: 'Milk', aliases: ['MILK'] }],
    };
    expect(accept({ text: 'Contains milk', field: twice })).toBe(true);
  });

  it('looks for a refusing symbol in the whole source part, far from the label', () => {
    expect(accept({ text: 'Contains milk. Served warm' })).toBe(true);
    for (const symbol of [
      '-',
      '‐',
      '–',
      EM_DASH,
      '−',
      '~',
      '?',
      '¿',
      '☐',
      '☑',
      '☒',
      '✓',
      '✔',
      '✗',
      '✘',
      '✅',
      '❌',
      '❎',
      '×',
      '⊘',
      '∅',
      '⛔',
      '\u{1f6ab}',
      '○',
      '●',
      '*',
      '†',
      '¬',
      '≠',
    ]) {
      expect(accept({ text: `Contains milk. Served warm ${symbol}` }), symbol).toBe(false);
    }
  });

  it('reads an apostrophe negation anywhere in the source part', () => {
    expect(accept({ text: 'Contains milk. Isn’t it warm' })).toBe(false);
    expect(accept({ text: "Contains milk. Isn't it warm" })).toBe(false);
    // cspell:disable-next-line
    expect(accept({ text: "Contains milk. Voici notre plat du jour, il n'y en a" })).toBe(false);
    expect(accept({ text: "Contains milk. Served warm, grandma's recipe" })).toBe(true);
  });

  it('refuses on each negation or doubt marker of every language alone, whatever the catalog language', () => {
    for (const [language, markers] of Object.entries(NEGATION_MARKERS)) {
      expect(accept({ text: 'Contains milk. Served warm', language }), language).toBe(true);
      for (const marker of markers) {
        for (const catalogLanguage of [language, language === 'en' ? 'de' : 'en']) {
          expect(
            accept({
              text: `Contains milk. Served warm ${marker}`,
              evidence: 'contains milk',
              language: catalogLanguage,
            }),
            `${language} ${marker} in ${catalogLanguage}`,
          ).toBe(false);
        }
      }
    }
  });

  it('accepts after each stating word of every language, and only after one', () => {
    for (const [language, positives] of Object.entries(POSITIVE_MARKERS)) {
      for (const positive of positives) {
        expect(accept({ text: `${positive} milk`, language }), `${language} ${positive}`).toBe(
          true,
        );
        expect(
          accept({ text: `${positive}: milk, wheat`, language }),
          `${language} ${positive}:`,
        ).toBe(true);
      }
    }
    expect(accept({ text: 'Milk contains' })).toBe(false);
    expect(accept({ text: 'Milk, wheat' })).toBe(false);
    expect(accept({ text: 'Recipe: milk' })).toBe(false);
    // Stated in another clause is not stated here.
    expect(accept({ text: 'Contains wheat. Milk', evidence: 'milk' })).toBe(false);
    expect(accept({ text: 'Contains wheat; milk', evidence: 'milk' })).toBe(false);
    expect(accept({ text: 'Contains wheat | milk', evidence: 'milk' })).toBe(false);
    expect(accept({ text: 'Contains wheat (milk)', evidence: 'milk' })).toBe(false);
  });

  it('takes a decimal point as no clause break', () => {
    expect(accept({ text: '', sourceText: 'Dish 4.50 contains milk', evidence: 'milk' })).toBe(
      true,
    );
    expect(accept({ text: '', sourceText: 'Contains 4. Dish milk', evidence: 'milk' })).toBe(false);
    // The list goes on past a decimal number.
    expect(accept({ text: 'Contains: wheat 2.5, milk', evidence: 'milk' })).toBe(true);
    // A point with a digit on one side only still ends the clause.
    expect(accept({ text: 'Contains: wheat 4., milk', evidence: 'milk' })).toBe(false);
    expect(accept({ text: 'Contains: wheat.2, milk', evidence: 'milk' })).toBe(false);
  });

  it('needs every mention of the label to be a plain item of a stated list', () => {
    expect(accept({ text: 'Contains milk. Milk', evidence: 'contains milk' })).toBe(false);
    expect(
      accept({ text: 'Contains milk, wheat. Allergens: milk', evidence: 'contains milk' }),
    ).toBe(true);
    // Glued words on either side.
    expect(accept({ text: 'Contains milk powder' })).toBe(false);
    expect(accept({ text: 'Contains wheat, whole milk' })).toBe(false);
    expect(accept({ text: 'Contains milk: yes' })).toBe(false);
    // A connector or a list mark needs another item after it.
    for (const joiner of ['and', 'und', 'et', 'y', '/', '&', '+']) {
      expect(accept({ text: `Contains wheat ${joiner} milk` }), joiner).toBe(true);
      expect(accept({ text: `Contains milk ${joiner} wheat` }), joiner).toBe(true);
      expect(accept({ text: `Contains milk ${joiner}` }), joiner).toBe(false);
      expect(accept({ text: `Contains milk ${joiner} and` }), joiner).toBe(false);
    }
    // A trailing comma closes the item; a colon makes it a key.
    expect(accept({ text: 'Contains milk,' })).toBe(true);
    expect(accept({ text: 'Contains wheat, flour: milk' })).toBe(false);
    expect(accept({ text: 'Contains wheat, x: y, milk' })).toBe(false);
    expect(accept({ text: 'Contains wheat, flour: sugar, milk', evidence: 'milk' })).toBe(false);
    expect(accept({ text: 'Contains: wheat, sugar, milk', evidence: 'milk' })).toBe(true);
    // An "or" doubts which.
    expect(accept({ text: 'Contains milk or wheat' })).toBe(false);
    // A two-word alias split by a mark is no plain mention: the merchant decides.
    expect(accept({ text: 'Contains tree, nuts', valueId: 'nuts' })).toBe(false);
    expect(accept({ text: 'Contains tree: nuts', valueId: 'nuts' })).toBe(false);
  });

  it('refuses a one-letter or 0 cell within three words of the label, either side', () => {
    expect(accept({ text: 'Contains milk, wheat 0' })).toBe(false);
    expect(accept({ text: 'Contains milk, wheat 10' })).toBe(true);
    expect(accept({ text: 'Contains milk, wheat n' })).toBe(false);
    expect(accept({ text: 'Contains milk, wheat, eggs n' })).toBe(false);
    // Four words away: out of the window.
    expect(accept({ text: 'Contains milk, wheat, eggs, oats n' })).toBe(true);
    expect(accept({ text: '', sourceText: 'Dish x contains milk', evidence: 'milk' })).toBe(false);
    expect(accept({ text: '', sourceText: 'Dish x one contains milk', evidence: 'milk' })).toBe(
      false,
    );
    expect(accept({ text: '', sourceText: 'Dish x one two contains milk', evidence: 'milk' })).toBe(
      true,
    );
    // Connectors and stating words of one letter are no cells.
    // cspell:disable-next-line
    expect(accept({ text: 'с молоко', language: 'ru' })).toBe(true);
    expect(accept({ text: 'Contiene trigo y leche', language: 'es', evidence: 'leche' })).toBe(
      true,
    );
  });
});
