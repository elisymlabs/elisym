import * as z from 'zod';
import { sha256Hex } from './admin-auth';
import { FIELD_VALUE_ALL_LISTED, LIMITS, RESERVED_FIELD_VALUE_IDS } from './constants';
import {
  type CatalogAttr,
  type CatalogItem,
  type CatalogItemInput,
  D_TAG_RE,
  PRICE_AMOUNT_RE,
} from './events/catalog-item';
import type { EffectiveFieldSchema, FieldDefinition } from './events/field-schema';

/** New items from an import get this `d` prefix (5.4). */
export const IMPORT_D_PREFIX = 'imp-';

/** Where a draft item came from (5.3): the evidence rule reads only that part of the file (5.5). */
export type SourceRef =
  /** A CSV or XLSX row. */
  | { kind: 'row'; file: number; sheet?: string; row: number }
  /** A text block of a PDF page with a text layer. */
  | { kind: 'block'; file: number; page: number; block: number }
  /** A line range of pasted text, `to` inclusive. */
  | { kind: 'lines'; file: number; from: number; to: number }
  /** A photo or a scanned page: no text layer, never auto-accepted. */
  | { kind: 'image'; file: number; page?: number };

const INDEX = /* @__PURE__ */ z.number().int().min(0).max(1_000_000);

export const SourceRefSchema = /* @__PURE__ */ z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('row'),
    file: INDEX,
    sheet: z.string().max(64).optional(),
    row: INDEX,
  }),
  z.object({ kind: z.literal('block'), file: INDEX, page: INDEX, block: INDEX }),
  z.object({ kind: z.literal('lines'), file: INDEX, from: INDEX, to: INDEX }),
  z.object({ kind: z.literal('image'), file: INDEX, page: INDEX.optional() }),
]);

/** One attribute the extractor read, with the text it read it from (5.3, 5.5). */
export interface DraftAttr {
  name: string;
  values: string[];
  /** The words of the source the values came from, copied as written. */
  evidence?: string;
  /** 0..1, the extractor's own. */
  confidence?: number;
}

/** One product as the extractor read it (5.3). Fields it did not read are left out. */
export interface DraftItem {
  /** The product's own id, when the source states it (an Askr CSV): it decides the match. */
  d?: string;
  title: string;
  description?: string;
  /** A plain decimal in the store currency. */
  price?: string;
  topics: string[];
  attrs: DraftAttr[];
  sourceRef: SourceRef;
  confidence?: number;
}

const CONFIDENCE = /* @__PURE__ */ z.number().min(0).max(1).optional();

export const DraftAttrSchema = /* @__PURE__ */ z.object({
  name: z.string().min(1).max(LIMITS.ATTR_NAME_CHARS),
  values: z.array(z.string().min(1).max(LIMITS.ATTR_VALUE_CHARS)).max(LIMITS.MAX_FIELD_VALUES),
  evidence: z.string().max(1_000).optional(),
  confidence: CONFIDENCE,
});

export const DraftItemSchema = /* @__PURE__ */ z.object({
  d: z.string().regex(D_TAG_RE).optional(),
  title: z.string().min(1).max(LIMITS.TAG_VALUE_CHARS),
  description: z.string().max(LIMITS.DESCRIPTION_CHARS).optional(),
  price: z.string().regex(PRICE_AMOUNT_RE).optional(),
  topics: z.array(z.string().min(1).max(LIMITS.TOPIC_CHARS)).max(LIMITS.MAX_TOPICS).default([]),
  attrs: z.array(DraftAttrSchema).max(LIMITS.MAX_ATTR_TAGS).default([]),
  sourceRef: SourceRefSchema,
  confidence: CONFIDENCE,
});

/**
 * Words that undo or doubt the label next to them (5.5, N10b): "nuts: no", "free of nuts",
 * "may contain traces of nuts". One anywhere in the source row, block or line range sends every
 * strict value of it to the merchant. A catalog language not listed here never auto-accepts a
 * strict value: a missing word would read a "no" as a "yes".
 */
export const NEGATION_MARKERS: Readonly<Record<string, readonly string[]>> = {
  en: [
    'no',
    'not',
    'false',
    'nope',
    'none',
    'free',
    'without',
    'zero',
    'nil',
    'non',
    'except',
    'excluding',
    'may',
    'might',
    'can',
    'could',
    'possible',
    'possibly',
    'trace',
    'traces',
    'facility',
    'shared',
  ],
  // cspell:disable
  ru: [
    'без',
    'не',
    'нет',
    'ноль',
    'кроме',
    'исключая',
    'может',
    'могут',
    'возможно',
    'возможны',
    'следы',
    'следов',
  ],
  de: [
    'ohne',
    'frei',
    'kein',
    'keine',
    'keinen',
    'keiner',
    'nicht',
    'kann',
    'können',
    'spuren',
    'möglich',
    'außer',
  ],
  fr: [
    'sans',
    'pas',
    'non',
    'aucun',
    'aucune',
    'exempt',
    'exempte',
    'peut',
    'peuvent',
    'trace',
    'traces',
    'sauf',
  ],
  es: [
    'sin',
    'no',
    'libre',
    'exento',
    'exenta',
    'ningún',
    'ninguna',
    'ninguno',
    'puede',
    'pueden',
    'traza',
    'trazas',
    'excepto',
  ],
  // cspell:enable
};

/**
 * Words that state a product has something (5.5): one must stand before the label in the same
 * source part ("contains milk", "Allergens: milk, nuts"). A label with no such word before it, an
 * empty or dashed table cell next to it, waits for the merchant: the rule accepts only what the
 * source says outright, never what it fails to deny.
 */
export const POSITIVE_MARKERS: Readonly<Record<string, readonly string[]>> = {
  en: [
    'contains',
    'contain',
    'containing',
    'with',
    'includes',
    'including',
    'allergens',
    'allergen',
    'ingredients',
  ],
  // cspell:disable
  ru: [
    'содержит',
    'содержат',
    'с',
    'со',
    'состав',
    'аллергены',
    'аллерген',
    'включает',
    'ингредиенты',
  ],
  de: ['enthält', 'enthalten', 'mit', 'allergene', 'allergen', 'zutaten', 'beinhaltet'],
  fr: ['contient', 'contiennent', 'avec', 'allergènes', 'allergène', 'ingrédients'],
  es: ['contiene', 'contienen', 'con', 'alérgenos', 'alérgeno', 'ingredientes', 'incluye'],
  // cspell:enable
};

/** How far a table cell next to a label is looked for on each side (5.5). */
const NEGATION_WINDOW_WORDS = 3;
const WORD_RE = /[\p{L}\p{N}]+/gu;

/** Text as the evidence rule compares it: NFKC, case-folded, whitespace collapsed. */
export function normalizeText(text: string): string {
  return text.normalize('NFKC').toLocaleLowerCase('und').replace(/\s+/gu, ' ').trim();
}

function words(text: string): string[] {
  return normalizeText(text).match(WORD_RE) ?? [];
}

/** Each place the words of `phrase` stand together in `text`, by word index. */
function phraseAt(text: string[], phrase: string[]): number[] {
  const found: number[] = [];
  if (phrase.length === 0) {
    return found;
  }
  for (let start = 0; start + phrase.length <= text.length; start += 1) {
    if (phrase.every((word, offset) => text[start + offset] === word)) {
      found.push(start);
    }
  }
  return found;
}

export interface StrictEvidence {
  /** The value's field in the effective schema published before this import (N10a). */
  field: FieldDefinition;
  valueId: string;
  /** The extractor's evidence for it. */
  evidence: string | undefined;
  sourceRef: SourceRef;
  /** The text of exactly that row, block or line range: never the whole file. */
  sourceText: string | undefined;
  /** The catalog language. */
  language: string;
}

/** Marks a table cell uses for "no" or "not this one": any of them in the source stops it (5.5). */
const NEGATION_SYMBOL_RE = /[\u2717\u2718\u274c\u2715\u2716\u00d7\u2298\u2205\u20e0\u{1f6ab}]/u;
/** A one-letter or `0` cell next to a label ("Nuts: N", "nuts x", "milk 0") is a grid answer. */
const GRID_CELL_RE = /^(?:\p{L}|0)$/u;

/**
 * Whether a strict value from an import is accepted without the merchant (5.5): it comes from a
 * text layer; its evidence stands word for word in that row, block or line range only; the
 * evidence holds the value's label or an alias as the store's schema published them before the
 * import; the value is a positive enum value (never `none`, never a bool or number); the language
 * has marker lists and spaces between words; a word that states it ("contains", "allergens")
 * stands before the label in the same source part; and nothing in that part doubts or
 * undoes it: no negation or doubt word anywhere in it, no "no" mark of a table, no one-letter or
 * `0` cell within 3 words of the label. The checks read the source itself, never only the words
 * the extractor chose. Everything else waits for the merchant. An accepted value never completes
 * a list (R1).
 */
export function autoAcceptStrict(input: StrictEvidence): boolean {
  const { field, valueId, evidence, sourceRef, sourceText } = input;
  if (sourceRef.kind === 'image' || evidence === undefined || sourceText === undefined) {
    return false;
  }
  if (field.type !== 'enum' && field.type !== 'multi-enum') {
    return false;
  }
  if (RESERVED_FIELD_VALUE_IDS.includes(valueId)) {
    return false;
  }
  const value = field.values.find((entry) => entry.id === valueId);
  const language = input.language.toLowerCase().split('-')[0] ?? '';
  const markers = NEGATION_MARKERS[language];
  const positives = POSITIVE_MARKERS[language];
  if (value === undefined || markers === undefined || positives === undefined) {
    return false;
  }
  const sourceWords = words(sourceText);
  const evidenceWords = words(evidence);
  if (evidenceWords.length === 0 || phraseAt(sourceWords, evidenceWords).length === 0) {
    return false;
  }
  if (NEGATION_SYMBOL_RE.test(sourceText.normalize('NFKC'))) {
    return false;
  }
  if (markers.some((marker) => phraseAt(sourceWords, words(marker)).length > 0)) {
    return false;
  }
  const labels = [value.label, ...value.aliases].map((label) => words(label));
  if (!labels.some((label) => phraseAt(evidenceWords, label).length > 0)) {
    return false;
  }
  // Around every place the label stands in the source, not only inside the evidence: no table
  // cell next to any of them, and one of them stated outright by a word before it.
  const positivePhrases = positives.map((marker) => words(marker));
  let stated = false;
  for (const label of labels) {
    for (const start of phraseAt(sourceWords, label)) {
      const near = [
        ...sourceWords.slice(Math.max(0, start - NEGATION_WINDOW_WORDS), start),
        ...sourceWords.slice(start + label.length, start + label.length + NEGATION_WINDOW_WORDS),
      ];
      if (near.some((word) => GRID_CELL_RE.test(word))) {
        return false;
      }
      const before = sourceWords.slice(0, start);
      if (positivePhrases.some((phrase) => phraseAt(before, phrase).length > 0)) {
        stated = true;
      }
    }
  }
  return stated;
}

/** Case-folded for matching titles (5.4). */
export function caseFold(text: string): string {
  return text.normalize('NFKC').toLocaleLowerCase('und').trim();
}

/**
 * The `d` of a new item (5.4): `imp-` and 12 hex of sha256 over the case-folded title, its first
 * topic and its occurrence among draft items with that same title and topic. Any script works,
 * and two identical rows get two items.
 */
export async function importItemD(
  title: string,
  topic: string,
  occurrence: number,
): Promise<string> {
  const hash = await sha256Hex(`${caseFold(title)}\n${caseFold(topic)}\n${occurrence}`);
  return `${IMPORT_D_PREFIX}${hash.slice(0, 12)}`;
}

/** What Apply does with one draft item (5.4). */
export type ImportAction = { kind: 'new'; d: string } | { kind: 'update'; d: string };

/**
 * Pair the draft with the catalog (5.4, N17): an item that states its id (an Askr CSV) is that
 * product, or a new one under that id; otherwise an exact case-folded title within the same first
 * topic updates the existing item; several draft and several existing items of one (title, topic)
 * pair in order (the n-th draft item with the n-th existing one by `created_at`); the rest are new.
 */
export async function planImport(
  draft: readonly Pick<DraftItem, 'd' | 'title' | 'topics'>[],
  existing: readonly Pick<CatalogItem, 'd' | 'title' | 'topics' | 'createdAt'>[],
): Promise<ImportAction[]> {
  const keyOf = (title: string, topics: readonly string[]) =>
    `${caseFold(title)}\n${caseFold(topics[0] ?? '')}`;
  const byKey = new Map<string, string[]>();
  for (const item of [...existing].sort(
    (left, right) => left.createdAt - right.createdAt || (left.d < right.d ? -1 : 1),
  )) {
    const key = keyOf(item.title, item.topics);
    byKey.set(key, [...(byKey.get(key) ?? []), item.d]);
  }
  const seen = new Map<string, number>();
  const ids = new Set(existing.map((item) => item.d));
  const actions: ImportAction[] = [];
  for (const item of draft) {
    // A stated id decides: that product, or a new one under that id.
    if (item.d !== undefined) {
      actions.push({ kind: ids.has(item.d) ? 'update' : 'new', d: item.d });
      continue;
    }
    const key = keyOf(item.title, item.topics);
    const occurrence = seen.get(key) ?? 0;
    seen.set(key, occurrence + 1);
    const match = byKey.get(key)?.[occurrence];
    actions.push(
      match === undefined
        ? { kind: 'new', d: await importItemD(item.title, item.topics[0] ?? '', occurrence) }
        : { kind: 'update', d: match },
    );
  }
  return actions;
}

/** The merchant's choices for one row of the review screen (5.4, 5.5). */
export interface RowDecisions {
  /**
   * Strict values to write, by field name: the auto-accepted ones and those the merchant
   * confirmed. A strict field not named here is not written by this row.
   */
  strictValues?: Readonly<Record<string, readonly string[]>>;
  /** Strict fields the merchant marked "this list is complete" (R1). */
  complete?: readonly string[];
  /** Where an existing strict value and the draft differ: keep (default) or take the draft's. */
  conflicts?: Readonly<Record<string, 'keep' | 'draft'>>;
}

const attrsOf = (attrs: readonly CatalogAttr[], name: string) =>
  attrs.filter((attr) => attr.name === name).map((attr) => attr.value);

const sameSet = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((value) => right.includes(value));

/**
 * The listing Apply writes for one draft row (5.4): for an update, only the fields the draft sets
 * change (title, description, price unless the item has variants, topics, and each attr name it
 * sets); images, links, variants, options, sku, visibility and other attrs stay, the attrs past
 * the 30th included (`preservedAttrs`). Strict fields take only the values `decisions` names;
 * an existing strict value the draft disagrees with stays unless the merchant chose the draft;
 * a changed strict list loses its "all listed" mark unless the merchant ticked it again (S1).
 * A new item needs `draft.price`: the caller refuses a new row without one.
 */
export function mergeDraftItem(input: {
  draft: DraftItem;
  action: ImportAction;
  existing?: CatalogItem;
  currency: string;
  schema: EffectiveFieldSchema;
  decisions?: RowDecisions;
}): CatalogItemInput {
  const { draft, existing, schema } = input;
  const decisions = input.decisions ?? {};
  const fields = new Map(schema.fields.map((field) => [field.name, field]));
  const written = new Map<string, string[]>();
  for (const attr of draft.attrs) {
    const field = fields.get(attr.name);
    if (field === undefined) {
      written.set(attr.name, [...new Set(attr.values)]);
      continue;
    }
    if (!field.strict) {
      written.set(attr.name, [...new Set(attr.values)]);
      continue;
    }
    const chosen = decisions.strictValues?.[attr.name];
    if (chosen === undefined || chosen.length === 0) {
      continue;
    }
    const values = [...new Set(chosen)].filter((value) => value !== FIELD_VALUE_ALL_LISTED);
    const current = existing === undefined ? [] : attrsOf(existing.rawAttrs, attr.name);
    const currentValues = current.filter((value) => value !== FIELD_VALUE_ALL_LISTED);
    if (existing !== undefined && currentValues.length > 0 && !sameSet(currentValues, values)) {
      if ((decisions.conflicts?.[attr.name] ?? 'keep') === 'keep') {
        continue;
      }
    }
    if (existing !== undefined && sameSet(currentValues, values)) {
      // No change: the merchant's "all listed" stays as it was (S1).
      written.set(attr.name, current);
      continue;
    }
    written.set(attr.name, values);
  }
  for (const name of decisions.complete ?? []) {
    const values = written.get(name);
    if (values !== undefined && !values.includes(FIELD_VALUE_ALL_LISTED) && values.length > 0) {
      written.set(name, [...values, FIELD_VALUE_ALL_LISTED]);
    }
  }
  const attrs: CatalogAttr[] = [...written].flatMap(([name, values]) =>
    values.map((value) => ({ name, value })),
  );
  const fieldNames = schema.fields.map((field) => field.name);
  if (existing === undefined) {
    return {
      d: input.action.d,
      title: draft.title,
      description: draft.description ?? '',
      price: { amount: draft.price ?? '0', currency: input.currency },
      images: [],
      topics: draft.topics,
      attrs,
      fieldNames,
      options: [],
      variants: [],
      visibility: 'on-sale',
    };
  }
  const preserved = existing.rawAttrs.filter((attr) => !written.has(attr.name));
  const result: CatalogItemInput = {
    d: existing.d,
    title: draft.title,
    description: draft.description ?? existing.description,
    price: {
      amount:
        existing.variants.length > 0 || draft.price === undefined
          ? existing.price.amount
          : draft.price,
      currency: existing.price.currency,
      ...(existing.price.frequency === undefined ? {} : { frequency: existing.price.frequency }),
    },
    images: existing.images,
    topics: draft.topics.length > 0 ? draft.topics : existing.topics,
    attrs,
    fieldNames,
    preservedAttrs: preserved,
    preservedSource: existing.rawAttrs,
    options: existing.options,
    variants: existing.variants,
    visibility: existing.visibility,
  };
  if (existing.summary !== undefined) {
    result.summary = existing.summary;
  }
  const [url] = existing.links;
  if (url !== undefined) {
    result.url = url;
  }
  if (existing.sku !== undefined) {
    result.sku = existing.sku;
  }
  if (existing.sourceId !== undefined) {
    result.sourceId = existing.sourceId;
  }
  if (existing.priceFrom) {
    result.priceFrom = true;
  }
  return result;
}
