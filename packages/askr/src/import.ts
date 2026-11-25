import * as z from 'zod';
import { sha256Hex } from './admin-auth';
import { FIELD_VALUE_ALL_LISTED, LIMITS } from './constants';
import {
  type CatalogAttr,
  type CatalogItem,
  type CatalogItemInput,
  D_TAG_RE,
  PRICE_AMOUNT_RE,
} from './events/catalog-item';
import {
  type EffectiveFieldSchema,
  LostStrictFieldError,
  lostStrictFields,
} from './events/field-schema';

/** New items from an import get this `d` prefix (5.4). */
export const IMPORT_D_PREFIX = 'imp-';

/** Where a draft item came from (5.3): the review screen shows that part of the file (5.5). */
export type SourceRef =
  /** A CSV or XLSX row. */
  | { kind: 'row'; file: number; sheet?: string; row: number }
  /** A text block of a PDF page with a text layer. */
  | { kind: 'block'; file: number; page: number; block: number }
  /** A line range of pasted text, `to` inclusive. */
  | { kind: 'lines'; file: number; from: number; to: number }
  /** A photo or a scanned page: no text layer. */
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
 * The `d` of draft row `index` of import `importId` that the plan pairs with a product but the
 * merchant made new by hand (5.4): `imp-` and 12 hex of sha256 over the import id and the row
 * index. It belongs to that row of that import alone, so a product listed under it is this row's
 * earlier write (an Apply retried after a failed or partial publish), never another product.
 */
export async function manualImportItemD(importId: string, index: number): Promise<string> {
  const hash = await sha256Hex(`${importId}:${index}`);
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

/** The merchant's choices for one row of the review screen (5.4, 5.5). */
export interface RowDecisions {
  /**
   * Strict values to write, by field name: those the merchant ticked (an Askr CSV's come ticked).
   * A strict field not named here is not written by this row.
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
