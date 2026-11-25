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
import {
  type EffectiveFieldSchema,
  type FieldDefinition,
  LostStrictFieldError,
  lostStrictFields,
} from './events/field-schema';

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
 * Words that undo, doubt or qualify a value (5.5, N10b): "nuts: no", "free of nuts", "may contain
 * traces of nuts", "milk on request". One anywhere in the source row, block or line range sends
 * every strict value of it to the merchant, and every language's list counts whatever the
 * catalog language (a menu is often bilingual). A catalog language not listed here never
 * auto-accepts a strict value.
 */
// cspell:disable
export const NEGATION_MARKERS: Readonly<Record<string, readonly string[]>> = {
  en: [
    'no',
    'not',
    'nor',
    'neither',
    'never',
    'none',
    'nothing',
    'nil',
    'zero',
    'non',
    'false',
    'nope',
    'free',
    'without',
    'lacks',
    'lacking',
    'absent',
    'absence',
    'except',
    'excluding',
    'exclude',
    'excludes',
    'excluded',
    'avoid',
    'avoids',
    'avoided',
    'avoiding',
    'safe',
    'suitable',
    'unknown',
    'unsure',
    'uncertain',
    'unclear',
    'unconfirmed',
    'unverified',
    'removed',
    'remove',
    'removable',
    'omit',
    'omits',
    'omitted',
    'optional',
    'optionally',
    'request',
    'requested',
    'instead',
    'substitute',
    'substituted',
    'replace',
    'replaced',
    'alternative',
    'unless',
    'if',
    'may',
    'might',
    'can',
    'cannot',
    'could',
    'maybe',
    'perhaps',
    'probably',
    'likely',
    'possible',
    'possibly',
    'trace',
    'traces',
    'risk',
    'cross',
    'contamination',
    'contaminated',
    'facility',
    'factory',
    'kitchen',
    'equipment',
    'shared',
    'handles',
    'handled',
    'processed',
    'produced',
    'manufactured',
    'allergy',
    'allergic',
    'intolerance',
    'intolerant',
    'low',
    'reduced',
    'less',
    'little',
    'depending',
    'depends',
    'varies',
    'vary',
    'sometimes',
    'occasionally',
    'usually',
    'formerly',
    'previously',
    'ask',
    'check',
    'dont',
    'doesnt',
    'didnt',
    'isnt',
    'arent',
    'wasnt',
    'werent',
    'hasnt',
    'havent',
    'cant',
    'wont',
  ],
  ru: [
    'без',
    'не',
    'ни',
    'нет',
    'нету',
    'ноль',
    'никогда',
    'ничего',
    'отсутствует',
    'отсутствуют',
    'отсутствие',
    'кроме',
    'исключая',
    'исключено',
    'исключены',
    'может',
    'могут',
    'можно',
    'возможно',
    'возможны',
    'вероятно',
    'следы',
    'следов',
    'следовые',
    'неизвестно',
    'уточняйте',
    'уточните',
    'запросу',
    'просьбе',
    'желанию',
    'убрать',
    'уберем',
    'уберём',
    'заменить',
    'замена',
    'аллергия',
    'опционально',
  ],
  de: [
    'ohne',
    'frei',
    'kein',
    'keine',
    'keinen',
    'keiner',
    'keinem',
    'nicht',
    'nein',
    'nie',
    'niemals',
    'nichts',
    'weder',
    'noch',
    'fehlt',
    'fehlen',
    'kann',
    'können',
    'spuren',
    'möglich',
    'möglicherweise',
    'eventuell',
    'vielleicht',
    'wahrscheinlich',
    'unbekannt',
    'außer',
    'ausgenommen',
    'entfernt',
    'weglassen',
    'wunsch',
    'anfrage',
    'ersatz',
    'ersetzt',
    'allergie',
    'optional',
  ],
  fr: [
    'sans',
    'pas',
    'ne',
    'ni',
    'non',
    'jamais',
    'rien',
    'aucun',
    'aucune',
    'exempt',
    'exempte',
    'absent',
    'absente',
    'absence',
    'inconnu',
    'inconnue',
    'peut',
    'peuvent',
    'possible',
    'éventuellement',
    'probablement',
    'risque',
    'trace',
    'traces',
    'sauf',
    'excepté',
    'hormis',
    'retiré',
    'retirée',
    'enlevé',
    'demande',
    'remplacé',
    'allergie',
    'optionnel',
    'facultatif',
  ],
  es: [
    'sin',
    'no',
    'ni',
    'nunca',
    'jamás',
    'tampoco',
    'nada',
    'libre',
    'exento',
    'exenta',
    'ningún',
    'ninguna',
    'ninguno',
    'ausente',
    'ausencia',
    'desconocido',
    'puede',
    'pueden',
    'posible',
    'posiblemente',
    'probablemente',
    'quizás',
    'quizá',
    'riesgo',
    'traza',
    'trazas',
    'excepto',
    'salvo',
    'menos',
    'retirado',
    'quitar',
    'petición',
    'solicitud',
    'alergia',
    'opcional',
  ],
};

/**
 * Words that state a product has something (5.5): one must open the list the label stands in,
 * in the same clause ("contains milk", "Allergens: milk, nuts"). A label with no such word before
 * it, an empty or dashed table cell next to it, waits for the merchant: the rule accepts only what
 * the source says outright, never what it fails to deny.
 */
export const POSITIVE_MARKERS: Readonly<Record<string, readonly string[]>> = {
  en: [
    'contains',
    'contain',
    'containing',
    'with',
    'includes',
    'include',
    'including',
    'allergens',
    'allergen',
    'ingredients',
  ],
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
};

/** Words that join two items of one list ("milk and nuts"); each must have an item after it. */
const LIST_CONNECTORS: ReadonlySet<string> = /* @__PURE__ */ new Set([
  'and',
  'и',
  'und',
  'et',
  'y',
]);
// cspell:enable

/** Marks that join two items of one list, like a connector word. */
const LIST_JOINERS: ReadonlySet<string> = /* @__PURE__ */ new Set(['/', '&', '+']);

/** How far a one-letter table cell next to a label is looked for on each side (5.5). */
const NEGATION_WINDOW_WORDS = 3;
const WORD_RE = /[\p{L}\p{N}\p{M}]+/gu;
/** A word, a list mark, or a mark that ends a clause (a `.` between digits is a decimal point). */
const TOKEN_RE = /[\p{L}\p{N}\p{M}]+|[,:/&+]|[.;!|()[\]{}\n\r\t]/gu;
const WORD_START_RE = /^[\p{L}\p{N}\p{M}]/u;
const DIGIT_RE = /\d/u;

/**
 * Marks that answer "no", "maybe" or nothing in a table cell, or tick boxes: any of them anywhere in
 * the source part stops every strict value of it (5.5). Dashes of every kind ("Nuts: -",
 * "gluten-free"), question marks, boxes and checks, crosses, no-entry signs, footnote marks.
 */
const REJECT_SYMBOL_RE =
  /[\p{Pd}−➖~≈?¿⁇-⁉❓❔⸮☐-☒✓-✘✅❌❎×⨯⊘⊗⦸∅⃠⛔\u{1f6ab}\u{1f6c7}■-◿⬛⬜⭕*†‡≠¬]/u;
/** An English "n't" or a French "n'": a negation glued to a word by an apostrophe. */
const APOSTROPHE_NEGATION_RE = /n['’ʼ‘`´]t(?![\p{L}\p{N}])|(?<![\p{L}\p{N}])n['’ʼ‘`´]/u;
/** A one-letter or `0` cell next to a label ("Nuts: N", "nuts x", "milk 0") is a grid answer. */
const GRID_CELL_RE = /^(?:\p{L}|0)$/u;

/** Every language's negation markers as word lists (pure, so a bundle that never reads them drops them). */
function negationWords(): readonly string[][] {
  return Object.values(NEGATION_MARKERS)
    .flat()
    .map((marker) => words(marker));
}

function positiveWords(): ReadonlySet<string> {
  return new Set(Object.values(POSITIVE_MARKERS).flat());
}

const ALL_NEGATIONS: readonly string[][] = /* @__PURE__ */ negationWords();
const ALL_POSITIVES: ReadonlySet<string> = /* @__PURE__ */ positiveWords();

/** Text as the evidence rule compares it: NFKC, case-folded, whitespace collapsed. */
export function normalizeText(text: string): string {
  return text.normalize('NFKC').toLocaleLowerCase('und').replace(/\s+/gu, ' ').trim();
}

function words(text: string): string[] {
  return normalizeText(text).match(WORD_RE) ?? [];
}

/** Each place the words of `phrase` stand together in `text`, by word index. */
function phraseAt(text: readonly string[], phrase: readonly string[]): number[] {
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

interface Token {
  text: string;
  isWord: boolean;
  /** Which clause it stands in: a `.`, `;`, `|`, bracket or line break starts a new one. */
  clause: number;
  /** Its index among the words; -1 for a mark. */
  wordIndex: number;
}

/** The source part as words and list marks, each with its clause. */
function tokenize(text: string): Token[] {
  const source = text.normalize('NFKC').toLocaleLowerCase('und');
  const tokens: Token[] = [];
  let clause = 0;
  let wordIndex = 0;
  for (const match of source.matchAll(TOKEN_RE)) {
    const [mark] = match;
    const at = match.index;
    if (WORD_START_RE.test(mark)) {
      tokens.push({ text: mark, isWord: true, clause, wordIndex });
      wordIndex += 1;
    } else if (',:/&+'.includes(mark)) {
      tokens.push({ text: mark, isWord: false, clause, wordIndex: -1 });
    } else if (
      !(mark === '.' && DIGIT_RE.test(source[at - 1] ?? '') && DIGIT_RE.test(source[at + 1] ?? ''))
    ) {
      clause += 1;
    }
  }
  return tokens;
}

interface Span {
  start: number;
  end: number;
}

/**
 * The parts of the source that are this item's, by word index (5.5): from each place its title
 * stands to the next title of another draft item. The whole part when no other title stands in
 * it; none when its own title is missing or overlaps another one (two items it cannot tell apart).
 */
function itemSpans(
  sourceWords: readonly string[],
  title: string,
  otherTitles: readonly string[],
): Span[] {
  const titleWords = words(title);
  const own = phraseAt(sourceWords, titleWords).map((start) => ({
    start,
    end: start + titleWords.length,
  }));
  if (own.length === 0) {
    return [];
  }
  const others = otherTitles.flatMap((other) => {
    const otherWords = words(other);
    return phraseAt(sourceWords, otherWords).map((start) => ({
      start,
      end: start + otherWords.length,
    }));
  });
  if (others.length === 0) {
    return [{ start: 0, end: sourceWords.length }];
  }
  const overlaps = (left: Span, right: Span) => left.start < right.end && right.start < left.end;
  if (own.some((span) => others.some((other) => overlaps(span, other)))) {
    return [];
  }
  const starts = [...own, ...others].map((span) => span.start);
  return own.map((span) => ({
    start: span.end,
    end: Math.min(sourceWords.length, ...starts.filter((start) => start >= span.end)),
  }));
}

/**
 * Where the list that holds the mention `[first, last]` (token indexes) is opened by a word that
 * states it ("contains", "allergens:"), as a word index; `undefined` when the mention is not a
 * plain item of such a list in its clause. The mention must stand alone as an item: nothing
 * glued to it on either side ("oat milk", "milk unknown", "milk: no"), a connector or a list mark
 * between it and the item before, and after it only the clause's end, a comma, or a connector or
 * a list mark followed by another item.
 */
function listOpener(tokens: readonly Token[], first: number, last: number): number | undefined {
  const clause = tokens[first]?.clause;
  const inClause = (index: number) => tokens[index]?.clause === clause;
  for (let index = first; index <= last; index += 1) {
    if (tokens[index]?.isWord !== true || !inClause(index)) {
      return undefined;
    }
  }
  const after = inClause(last + 1) ? tokens[last + 1] : undefined;
  if (after !== undefined && after.text !== ',') {
    const joins = LIST_JOINERS.has(after.text) || LIST_CONNECTORS.has(after.text);
    const item = inClause(last + 2) ? tokens[last + 2] : undefined;
    if (!joins || item === undefined || !item.isWord || LIST_CONNECTORS.has(item.text)) {
      return undefined;
    }
  }
  const before = inClause(first - 1) ? tokens[first - 1] : undefined;
  if (before === undefined) {
    return undefined;
  }
  if (before.isWord && ALL_POSITIVES.has(before.text)) {
    return before.wordIndex;
  }
  if (before.text === ':') {
    const opener = inClause(first - 2) ? tokens[first - 2] : undefined;
    return opener?.isWord === true && ALL_POSITIVES.has(opener.text) ? opener.wordIndex : undefined;
  }
  if (before.text !== ',' && !LIST_JOINERS.has(before.text) && !LIST_CONNECTORS.has(before.text)) {
    return undefined;
  }
  // Back over the items before it to the word that opens the list.
  for (let index = first - 1; inClause(index); index -= 1) {
    const token = tokens[index];
    if (token === undefined) {
      return undefined;
    }
    if (token.isWord && ALL_POSITIVES.has(token.text)) {
      return token.wordIndex;
    }
    if (token.text === ':') {
      const opener = tokens[index - 1];
      return inClause(index - 1) && opener?.isWord === true && ALL_POSITIVES.has(opener.text)
        ? opener.wordIndex
        : undefined;
    }
  }
  return undefined;
}

/** A one-letter or `0` cell within `NEGATION_WINDOW_WORDS` words of the mention, either side. */
function gridCellNear(sourceWords: readonly string[], mention: Span): boolean {
  const near = [
    ...sourceWords.slice(Math.max(0, mention.start - NEGATION_WINDOW_WORDS), mention.start),
    ...sourceWords.slice(mention.end, mention.end + NEGATION_WINDOW_WORDS),
  ];
  return near.some(
    (word) => GRID_CELL_RE.test(word) && !LIST_CONNECTORS.has(word) && !ALL_POSITIVES.has(word),
  );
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
  /** The draft item's title: it must stand in that source part. */
  title: string;
  /**
   * The titles of the other draft items of the same file (not this item's own): where one also
   * stands in the source part, only this item's stretch of it counts.
   */
  otherTitles: readonly string[];
  /** The catalog language. */
  language: string;
}

/**
 * Whether a strict value from an import is accepted without the merchant (5.5). It fails closed:
 * the value is accepted only when the source states it outright and nothing in the source part
 * could deny, doubt or qualify it. All must hold:
 *
 * - it comes from a text layer, the value is a positive enum value (never `none`, a bool or a
 *   number), and the catalog language is one with marker lists;
 * - the item's title stands in the source part, and the evidence stands word for word in this
 *   item's stretch of it (from its title to the next draft item's title);
 * - the evidence holds the value's label or an alias as the schema published them before the
 *   import;
 * - no negation or doubt word of any supported language, no apostrophe negation ("doesn't"), and
 *   no dash, question mark, box, check, cross or footnote mark anywhere in the source part;
 * - every mention of the label in the source part is a plain item of a list a stating word opens
 *   in its clause ("contains milk", "Allergens: wheat, milk"), with no word glued to it ("oat
 *   milk", "milk unknown") and no one-letter or `0` cell within 3 words of it;
 * - one such mention lies inside the evidence, its list opened within this item's stretch.
 *
 * Everything else waits for the merchant. An accepted value never completes a list (R1).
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
  const language = input.language.toLowerCase().split(/[-_]/u)[0] ?? '';
  if (value === undefined || !Object.hasOwn(NEGATION_MARKERS, language)) {
    return false;
  }
  const normalized = sourceText.normalize('NFKC').toLocaleLowerCase('und');
  if (REJECT_SYMBOL_RE.test(normalized) || APOSTROPHE_NEGATION_RE.test(normalized)) {
    return false;
  }
  const tokens = tokenize(sourceText);
  const sourceWords = tokens.filter((token) => token.isWord).map((token) => token.text);
  if (ALL_NEGATIONS.some((marker) => phraseAt(sourceWords, marker).length > 0)) {
    return false;
  }
  const evidenceWords = words(evidence);
  const labels = [value.label, ...value.aliases]
    .map((label) => words(label))
    .filter((label) => label.length > 0);
  const spans = itemSpans(sourceWords, input.title, input.otherTitles);
  const evidenceAt = phraseAt(sourceWords, evidenceWords)
    .map((start) => ({ start, end: start + evidenceWords.length }))
    .flatMap((found) => {
      const span = spans.find((own) => found.start >= own.start && found.end <= own.end);
      return span === undefined ? [] : [{ found, span }];
    });
  // Every mention of the label or an alias, except one inside a longer mention ("nuts" in an
  // alias "tree nuts").
  const mentions = labels.flatMap((label) =>
    phraseAt(sourceWords, label).map((start) => ({ start, end: start + label.length })),
  );
  const standalone = mentions.filter(
    (mention) =>
      !mentions.some(
        (other) =>
          other !== mention &&
          other.start <= mention.start &&
          other.end >= mention.end &&
          other.end - other.start > mention.end - mention.start,
      ),
  );
  const tokenOfWord = tokens.flatMap((token, index) => (token.isWord ? [index] : []));
  let stated = false;
  for (const mention of standalone) {
    const first = tokenOfWord[mention.start];
    const last = tokenOfWord[mention.end - 1];
    if (first === undefined || last === undefined || gridCellNear(sourceWords, mention)) {
      return false;
    }
    const opener = listOpener(tokens, first, last);
    if (opener === undefined) {
      return false;
    }
    const inEvidence = evidenceAt.some(
      ({ found, span }) =>
        mention.start >= found.start && mention.end <= found.end && opener >= span.start,
    );
    stated ||= inEvidence;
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

/**
 * What Apply does with one draft item (5.4). `problem` marks a row Apply refuses as planned, with
 * the code the server's Apply answers for it: `same_product_twice` for a row stating the `d` an
 * earlier row states (skip one of them).
 */
export type ImportAction = ({ kind: 'new'; d: string } | { kind: 'update'; d: string }) & {
  problem?: 'same_product_twice';
};

/** The (title, first topic) a draft item pairs by, case-folded (5.4). */
function keyOf(title: string, topics: readonly string[]): string {
  return `${caseFold(title)}\n${caseFold(topics[0] ?? '')}`;
}

/** Whether two items share the case-folded (title, first topic) an import pairs by (5.4). */
export function sameImportKey(
  left: Pick<DraftItem, 'title' | 'topics'>,
  right: Pick<DraftItem, 'title' | 'topics'>,
): boolean {
  return keyOf(left.title, left.topics) === keyOf(right.title, right.topics);
}

/**
 * Pair the draft with the catalog (5.4, N17): an item that states its id (an Askr CSV) is that
 * product, or a new one under that id; otherwise an exact case-folded title within the same first
 * topic updates the existing item; several draft and several existing items of one (title, topic)
 * pair in order (the n-th draft item with the n-th existing one by `created_at`); the rest are new.
 * A product a draft item claims by its id is never matched by title too, and a new item's `d`
 * never names an existing product or another row's (its occurrence goes up until it is free).
 * A row stating the same id as an earlier row is marked `same_product_twice`.
 */
export async function planImport(
  draft: readonly Pick<DraftItem, 'd' | 'title' | 'topics'>[],
  existing: readonly Pick<CatalogItem, 'd' | 'title' | 'topics' | 'createdAt'>[],
): Promise<ImportAction[]> {
  const ids = new Set(existing.map((item) => item.d));
  const stated = new Set(draft.flatMap((item) => (item.d === undefined ? [] : [item.d])));
  const byKey = new Map<string, string[]>();
  for (const item of [...existing].sort(
    (left, right) => left.createdAt - right.createdAt || (left.d < right.d ? -1 : 1),
  )) {
    if (stated.has(item.d)) {
      continue;
    }
    const key = keyOf(item.title, item.topics);
    byKey.set(key, [...(byKey.get(key) ?? []), item.d]);
  }
  const seen = new Map<string, number>();
  const taken = new Set([...ids, ...stated]);
  const statedBefore = new Set<string>();
  const actions: ImportAction[] = [];
  for (const item of draft) {
    // A stated id decides: that product, or a new one under that id. A second row stating it
    // would write the same product twice: Apply refuses it (`same_product_twice`).
    if (item.d !== undefined) {
      const action: ImportAction = { kind: ids.has(item.d) ? 'update' : 'new', d: item.d };
      actions.push(
        statedBefore.has(item.d) ? { ...action, problem: 'same_product_twice' } : action,
      );
      statedBefore.add(item.d);
      continue;
    }
    const key = keyOf(item.title, item.topics);
    const occurrence = seen.get(key) ?? 0;
    seen.set(key, occurrence + 1);
    const match = byKey.get(key)?.[occurrence];
    if (match !== undefined) {
      actions.push({ kind: 'update', d: match });
      continue;
    }
    const d = await freeImportItemD(item.title, item.topics[0] ?? '', occurrence, taken);
    taken.add(d);
    actions.push({ kind: 'new', d });
  }
  return actions;
}

/** The first `importItemD` from `occurrence` up that no id in `taken` holds. */
async function freeImportItemD(
  title: string,
  topic: string,
  occurrence: number,
  taken: ReadonlySet<string>,
): Promise<string> {
  let free = occurrence;
  let d = await importItemD(title, topic, free);
  while (taken.has(d)) {
    free += 1;
    d = await importItemD(title, topic, free);
  }
  return d;
}

/**
 * A new `d` for draft row `index` the merchant made new by hand (5.4), picked as `planImport`
 * picks one: from the row's occurrence among the earlier draft items of its title and first topic
 * that state no id, up past every id in `taken` (the server passes the plan's and the ones this
 * Apply wrote, never the catalog's, so a re-Apply of the same draft picks the same id).
 */
export async function freshImportItemD(
  draft: readonly Pick<DraftItem, 'd' | 'title' | 'topics'>[],
  index: number,
  taken: ReadonlySet<string>,
): Promise<string> {
  const item = draft[index];
  if (item === undefined) {
    throw new RangeError(`no draft row ${index}`);
  }
  const key = keyOf(item.title, item.topics);
  const occurrence = draft
    .slice(0, index)
    .filter(
      (earlier) => earlier.d === undefined && keyOf(earlier.title, earlier.topics) === key,
    ).length;
  return freeImportItemD(item.title, item.topics[0] ?? '', occurrence, taken);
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
 * A strict field that lost tags on the listing (`droppedAttrNames`) and that the row does not
 * rewrite throws `LostStrictFieldError`: republishing what is left would turn its unknown into a
 * stated list (R2), so that row needs the merchant. A new item needs `draft.price`: the caller
 * refuses a new row without one.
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
  const lostTags = new Set(existing?.droppedAttrNames ?? []);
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
    // A field that lost tags reads as unknown: what is left of it is no current value.
    const current =
      existing === undefined || lostTags.has(attr.name)
        ? []
        : attrsOf(existing.rawAttrs, attr.name);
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
  // "All listed" only means something on a multi-enum of the schema (R1).
  for (const name of decisions.complete ?? []) {
    const values = written.get(name);
    if (
      fields.get(name)?.type === 'multi-enum' &&
      values !== undefined &&
      !values.includes(FIELD_VALUE_ALL_LISTED) &&
      values.length > 0
    ) {
      written.set(name, [...values, FIELD_VALUE_ALL_LISTED]);
    }
  }
  if (existing !== undefined) {
    const lost = lostStrictFields(existing, schema, new Set(written.keys()));
    if (lost.length > 0) {
      throw new LostStrictFieldError(lost);
    }
  }
  const attrs: CatalogAttr[] = [...written].flatMap(([name, values]) =>
    values.map((value) => ({ name, value })),
  );
  // Only the names it writes: the effective schema may hold more names than a listing takes.
  const fieldNames = schema.fields.map((field) => field.name).filter((name) => written.has(name));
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
