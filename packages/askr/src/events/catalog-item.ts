import { type ProductPrice, nowSecs, parseProduct, tagsNamed, tagValues } from '@elisym/commerce';
import Decimal from 'decimal.js-light';
import type { EventTemplate, NostrEvent } from 'nostr-tools';
import * as z from 'zod';
import {
  ANY_OPTION_VALUE,
  LIMITS,
  RESERVED_ATTRS,
  VISIBILITIES,
  type Visibility,
} from '../constants';

const KIND_PRODUCT = 30402;
/** The `d` pattern `parseProduct` accepts; anything else is dropped by every reader. */
export const D_TAG_RE = /^[A-Za-z0-9._:-]{1,128}$/;
/** A price amount as the catalog schema takes it: a plain decimal, no sign or exponent. */
export const PRICE_AMOUNT_RE = /^(0|[1-9]\d{0,11})(\.\d{1,18})?$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const FREQUENCIES = ['hour', 'day', 'week', 'month', 'year'] as const;
/**
 * Schema names a writer may pass: the schema's own fields plus the sticky strict names it lacks
 * (4.1), which add one placeholder each to the effective schema. A writer needs only the names
 * its attrs use, at most one per attr tag.
 */
const MAX_FIELD_NAMES = LIMITS.MAX_SCHEMA_FIELDS + LIMITS.MAX_ATTR_TAGS;

export interface CatalogAttr {
  name: string;
  value: string;
}

export interface CatalogOption {
  name: string;
  values: string[];
}

export interface CatalogVariant {
  id: string;
  /** Decimal string in the listing's currency, never a float. */
  price: string;
  available: boolean;
  /** One value per option, in option order; `*` = any value of that option. */
  values: string[];
}

export interface CatalogItem {
  author: string;
  d: string;
  /** `30402:<author>:<d>`. */
  address: string;
  title: string;
  summary?: string;
  description: string;
  price: ProductPrice;
  priceFrom: boolean;
  images: string[];
  topics: string[];
  /** Every https `r` tag in order; the product page is the first on an allowed origin (K12). */
  links: string[];
  /** Non-reserved attributes, filterable: the first 30 readable ones, as every reader had them. */
  attrs: CatalogAttr[];
  /**
   * Every readable non-reserved attr tag up to `LIMITS.MAX_ATTR_TAGS`, in order. Read by
   * `applySchema` (strict fields must not be cut first-come) and copied by every writer that
   * reads a listing and publishes it again (`preservedAttrs`), so no tag past the 30th is lost.
   */
  rawAttrs: CatalogAttr[];
  /**
   * Names with at least one tag left out of `rawAttrs` (empty, over length, or past
   * `LIMITS.MAX_ATTR_TAGS`). A strict field named here reads as unknown: part of its data is gone.
   */
  droppedAttrNames: string[];
  sku?: string;
  sourceId?: string;
  options: CatalogOption[];
  variants: CatalogVariant[];
  visibility: Exclude<Visibility, 'hidden'>;
  createdAt: number;
}

/** `30402:<author>:<d>`. */
export function catalogAddress(author: string, d: string): string {
  return `${KIND_PRODUCT}:${author}:${d}`;
}

/** Split `kind:pubkey:d` on the first two colons only: `d` may contain `:`. */
export function parseAddress(
  address: string,
): { kind: number; author: string; d: string } | undefined {
  const firstColon = address.indexOf(':');
  const secondColon = address.indexOf(':', firstColon + 1);
  if (firstColon <= 0 || secondColon <= firstColon + 1) {
    return undefined;
  }
  const kind = Number(address.slice(0, firstColon));
  const author = address.slice(firstColon + 1, secondColon);
  const d = address.slice(secondColon + 1);
  if (!Number.isSafeInteger(kind) || !/^[0-9a-f]{64}$/.test(author) || !D_TAG_RE.test(d)) {
    return undefined;
  }
  return { kind, author, d };
}

function isVisibility(value: string): value is Visibility {
  return VISIBILITIES.some((visibility) => visibility === value);
}

function readOptions(tags: NostrEvent['tags']): CatalogOption[] {
  const options: CatalogOption[] = [];
  for (const tag of tagsNamed(tags, 'option').slice(0, LIMITS.MAX_OPTIONS)) {
    const name = tag[1];
    if (!name || name.length > LIMITS.ATTR_NAME_CHARS) {
      continue;
    }
    const values = tag
      .slice(2)
      .filter((value) => value.length > 0 && value.length <= LIMITS.ATTR_VALUE_CHARS)
      .slice(0, LIMITS.MAX_OPTION_VALUES);
    options.push({ name, values });
  }
  return options;
}

/**
 * Variants that satisfy the 2.1 invariant: one value per option, each in that
 * option's values or `*`. Anything else is dropped, never repaired.
 */
function readVariants(tags: NostrEvent['tags'], options: CatalogOption[]): CatalogVariant[] {
  const variants: CatalogVariant[] = [];
  for (const tag of tagsNamed(tags, 'variant').slice(0, LIMITS.MAX_VARIANTS)) {
    const [, id, price, availableFlag, ...values] = tag;
    if (!id || id.length > LIMITS.ATTR_VALUE_CHARS || !price || !PRICE_AMOUNT_RE.test(price)) {
      continue;
    }
    if (availableFlag !== '0' && availableFlag !== '1') {
      continue;
    }
    if (values.length !== options.length) {
      continue;
    }
    const consistent = values.every((value, index) => {
      const option = options[index];
      return value === ANY_OPTION_VALUE || (option !== undefined && option.values.includes(value));
    });
    if (!consistent) {
      continue;
    }
    variants.push({ id, price, available: availableFlag === '1', values });
  }
  return variants;
}

/**
 * Read a 30402 listing for Askr, or `undefined` when it is not shown:
 * unreadable by `parseProduct`, `hidden`, an unknown visibility, or expired.
 * A catalog key K never publishes payment tags (1.1), so a listing that
 * carries `accept` is dropped too. The caller has checked the signature and
 * that the author is authorized.
 */
export interface ParseCatalogItemOptions {
  now?: number;
}

export function parseCatalogItem(
  event: Pick<NostrEvent, 'kind' | 'pubkey' | 'tags' | 'content' | 'created_at'>,
  parseOptions: ParseCatalogItemOptions = {},
): CatalogItem | undefined {
  const now = parseOptions.now ?? nowSecs();
  const product = parseProduct(event);
  if (!product) {
    return undefined;
  }
  if (product.accept.length > 0) {
    return undefined;
  }
  const expiration = tagsNamed(event.tags, 'expiration');
  if (expiration.length > 0) {
    const value = expiration[0]?.[1] ?? '';
    if (expiration.length > 1 || !/^\d{1,12}$/.test(value) || Number(value) <= now) {
      return undefined;
    }
  }
  if (!isVisibility(product.visibility) || product.visibility === 'hidden') {
    return undefined;
  }
  const attrs: CatalogAttr[] = [];
  const rawAttrs: CatalogAttr[] = [];
  const dropped = new Set<string>();
  let sku: string | undefined;
  let sourceId: string | undefined;
  for (const tag of tagsNamed(event.tags, 'attr')) {
    const name = tag[1];
    const value = tag[2];
    if (!name || name.length > LIMITS.ATTR_NAME_CHARS) {
      continue;
    }
    if (value === undefined || value.length === 0 || value.length > LIMITS.ATTR_VALUE_CHARS) {
      dropped.add(name);
      continue;
    }
    if (name === 'sku') {
      sku ??= value;
    } else if (name === 'source-id') {
      sourceId ??= value;
    } else {
      if (attrs.length < LIMITS.MAX_ATTRS) {
        attrs.push({ name, value });
      }
      if (rawAttrs.length < LIMITS.MAX_ATTR_TAGS) {
        rawAttrs.push({ name, value });
      } else {
        dropped.add(name);
      }
    }
  }
  const options = readOptions(event.tags);
  const item: CatalogItem = {
    author: event.pubkey,
    d: product.d,
    address: catalogAddress(event.pubkey, product.d),
    title: product.title,
    description: product.description,
    price: product.price,
    priceFrom: tagValues(event.tags, 'price-from').includes('1'),
    images: product.images.slice(0, LIMITS.MAX_IMAGES),
    topics: product.topics.slice(0, LIMITS.MAX_TOPICS),
    links: tagValues(event.tags, 'r').filter((link) => link.startsWith('https://')),
    attrs,
    rawAttrs,
    droppedAttrNames: [...dropped].filter((name) => !RESERVED_ATTRS.includes(name)),
    options,
    variants: readVariants(event.tags, options),
    visibility: product.visibility,
    createdAt: event.created_at,
  };
  if (product.summary !== undefined) {
    item.summary = product.summary;
  }
  if (sku !== undefined) {
    item.sku = sku;
  }
  if (sourceId !== undefined) {
    item.sourceId = sourceId;
  }
  return item;
}

/** Where a product page may point: the store's own origins, else its hosted storefront. */
export interface PageLinkTargets {
  /** The store's allowed origins (`origins` and `linkOrigins`). */
  origins: readonly string[];
  /** `https://askr.elisym.network/s/<slug>` when the storefront is live (2.3). */
  storefrontBase?: string;
}

/**
 * The product page: the first `r` link on one of the allowed origins (K12), else the
 * product's page on the hosted storefront when there is one, else none (2.3).
 */
export function productPageUrl(
  item: Pick<CatalogItem, 'links' | 'd'>,
  targets: PageLinkTargets,
): string | undefined {
  for (const link of item.links) {
    try {
      if (targets.origins.includes(new URL(link).origin)) {
        return link;
      }
    } catch {
      continue;
    }
  }
  return targets.storefrontBase === undefined
    ? undefined
    : storefrontProductUrl(targets.storefrontBase, item.d);
}

/** A product's page on the hosted storefront: the `d` tag is one encoded path segment (m2). */
export function storefrontProductUrl(storefrontBase: string, d: string): string {
  return `${storefrontBase.replace(/\/+$/, '')}/p/${encodeURIComponent(d)}`;
}

const attrSchema = /* @__PURE__ */ z.object({
  name: z
    .string()
    .min(1)
    .max(LIMITS.ATTR_NAME_CHARS)
    .refine((name) => !RESERVED_ATTRS.includes(name), 'reserved attr name'),
  value: z.string().min(1).max(LIMITS.ATTR_VALUE_CHARS),
});

const optionSchema = /* @__PURE__ */ z.object({
  name: z.string().min(1).max(LIMITS.ATTR_NAME_CHARS),
  values: z
    .array(z.string().min(1).max(LIMITS.ATTR_VALUE_CHARS))
    .min(1)
    .max(LIMITS.MAX_OPTION_VALUES),
});

const variantSchema = /* @__PURE__ */ z.object({
  id: z.string().min(1).max(LIMITS.ATTR_VALUE_CHARS),
  price: z.string().regex(PRICE_AMOUNT_RE),
  available: z.boolean(),
  values: z.array(z.string().min(1).max(LIMITS.ATTR_VALUE_CHARS)),
});

/**
 * The product input's fields, without the rules across them. For deriving
 * another schema (zod refuses `.omit` on a refined object); a product is
 * always checked with `CatalogItemInputSchema`.
 */
export const CatalogItemFieldsSchema = /* @__PURE__ */ z.object({
  d: z.string().regex(D_TAG_RE),
  title: z.string().min(1).max(LIMITS.TAG_VALUE_CHARS),
  summary: z.string().max(LIMITS.TAG_VALUE_CHARS).optional(),
  description: z.string().max(LIMITS.DESCRIPTION_CHARS).default(''),
  price: z.object({
    amount: z.string().regex(PRICE_AMOUNT_RE),
    currency: z.string().regex(CURRENCY_RE),
    frequency: z.enum(FREQUENCIES).optional(),
  }),
  images: z
    .array(z.string().startsWith('https://').url().max(LIMITS.TAG_VALUE_CHARS))
    .max(LIMITS.MAX_IMAGES)
    .default([]),
  topics: z.array(z.string().min(1).max(LIMITS.TOPIC_CHARS)).max(LIMITS.MAX_TOPICS).default([]),
  url: z.string().startsWith('https://').url().max(LIMITS.TAG_VALUE_CHARS).optional(),
  sku: z.string().min(1).max(LIMITS.ATTR_VALUE_CHARS).optional(),
  sourceId: z.string().min(1).max(LIMITS.ATTR_VALUE_CHARS).optional(),
  /**
   * New or edited attrs. Names not in `fieldNames` are free attrs, at most `LIMITS.MAX_ATTRS`;
   * schema field values (one tag per multi-enum value) may take the room up to
   * `LIMITS.MAX_ATTR_TAGS`.
   */
  attrs: z.array(attrSchema).max(LIMITS.MAX_ATTR_TAGS).default([]),
  /** The store schema's field names, so their tags do not count as free attrs. */
  fieldNames: z
    .array(z.string().min(1).max(LIMITS.ATTR_NAME_CHARS))
    .max(MAX_FIELD_NAMES)
    .optional(),
  /**
   * Attr tags copied verbatim from the listing being republished (its `rawAttrs`), for the
   * names the writer did not touch. Each must be in `preservedSource`, so a writer cannot pass
   * new free attrs over the cap through here. A name is rewritten whole (in `attrs` only) or
   * kept whole: a name in both lists must hold, across them, exactly its tags in the source.
   */
  preservedAttrs: z.array(attrSchema).max(LIMITS.MAX_ATTR_TAGS).optional(),
  /** The `rawAttrs` of the listing `preservedAttrs` were copied from. */
  preservedSource: z
    .array(z.object({ name: z.string(), value: z.string() }))
    .max(LIMITS.MAX_ATTR_TAGS)
    .optional(),
  options: z.array(optionSchema).max(LIMITS.MAX_OPTIONS).default([]),
  variants: z.array(variantSchema).max(LIMITS.MAX_VARIANTS).default([]),
  visibility: z.enum(VISIBILITIES).default('on-sale'),
  /**
   * Prices differ over all the product's variants, not only the ones listed
   * (a connector that had to cut the variant of the other price, 7.4). Only
   * `true` adds anything: `price-from` is set anyway when the listed variants
   * differ, and `false` never takes it away.
   */
  priceFrom: z.boolean().optional(),
  createdAt: z.number().int().positive().optional(),
});

export const CatalogItemInputSchema = /* @__PURE__ */ CatalogItemFieldsSchema.superRefine(
  (input, context) => {
    const fieldNames = new Set(input.fieldNames ?? []);
    const freeAttrs = input.attrs.filter((attr) => !fieldNames.has(attr.name));
    if (freeAttrs.length > LIMITS.MAX_ATTRS) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['attrs'],
        message: `at most ${LIMITS.MAX_ATTRS} attributes outside the field schema`,
      });
    }
    const preservedAttrs = input.preservedAttrs ?? [];
    if (input.attrs.length + preservedAttrs.length > LIMITS.MAX_ATTR_TAGS) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['preservedAttrs'],
        message: `at most ${LIMITS.MAX_ATTR_TAGS} attribute tags in all`,
      });
    }
    // A name in both lists is a listing's tags written back as they were, split at the 30th:
    // together they must be exactly that name's tags in the source, never old and new mixed.
    const written = new Set(input.attrs.map((attr) => attr.name));
    const straddling = new Set(
      preservedAttrs.filter((attr) => written.has(attr.name)).map((attr) => attr.name),
    );
    for (const name of straddling) {
      const valuesOf = (attrs: readonly CatalogAttr[]) =>
        attrs
          .filter((attr) => attr.name === name)
          .map((attr) => attr.value)
          .sort();
      const together = valuesOf([...input.attrs, ...preservedAttrs]);
      const source = valuesOf(input.preservedSource ?? []);
      if (JSON.stringify(together) !== JSON.stringify(source)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['preservedAttrs'],
          message: `"${name}" mixes new values with preserved ones: write it whole or keep it whole`,
        });
      }
    }
    if (preservedAttrs.length > 0) {
      if (input.preservedSource === undefined) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['preservedSource'],
          message: 'preserved attributes need the listing they were copied from',
        });
      } else {
        const available = new Map<string, number>();
        for (const attr of input.preservedSource) {
          const key = attrKey(attr);
          available.set(key, (available.get(key) ?? 0) + 1);
        }
        preservedAttrs.forEach((attr, index) => {
          const key = attrKey(attr);
          const left = available.get(key) ?? 0;
          if (left === 0) {
            context.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['preservedAttrs', index],
              message: 'a preserved attribute must be one the source listing has',
            });
            return;
          }
          available.set(key, left - 1);
        });
      }
    }
    const optionNames = input.options.map((option) => option.name);
    if (new Set(optionNames).size !== optionNames.length) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['options'],
        message: 'option names must be unique',
      });
    }
    const variantIds = input.variants.map((variant) => variant.id);
    if (new Set(variantIds).size !== variantIds.length) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['variants'],
        message: 'variant ids must be unique',
      });
    }
    // 2.1: with variants, the listing price is the lowest available variant's,
    // or the lowest overall when none is available (then not on-sale: sold-out,
    // pre-order or hidden).
    if (input.variants.length > 0) {
      const available = input.variants.filter((variant) => variant.available);
      const pool = available.length > 0 ? available : input.variants;
      // Compared only when every price is a number: a malformed one is already
      // reported, and Decimal would throw out of safeParse (zod runs these rules
      // after a field fails its pattern).
      const pricesAreNumbers =
        PRICE_AMOUNT_RE.test(input.price.amount) &&
        pool.every((variant) => PRICE_AMOUNT_RE.test(variant.price));
      if (pricesAreNumbers) {
        const lowest = pool
          .map((variant) => new Decimal(variant.price))
          .reduce((min, price) => (price.lessThan(min) ? price : min));
        if (!new Decimal(input.price.amount).equals(lowest)) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['price', 'amount'],
            message: 'the price must be the lowest available variant price',
          });
        }
      }
      // Only on-sale is wrong with nothing available: hidden and pre-order stay allowed.
      if (available.length === 0 && input.visibility === 'on-sale') {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['visibility'],
          message: 'a listing with no available variant is sold-out',
        });
      }
    }
    input.variants.forEach((variant, variantIndex) => {
      if (variant.values.length !== input.options.length) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['variants', variantIndex, 'values'],
          message: 'a variant needs exactly one value per option',
        });
        return;
      }
      variant.values.forEach((value, optionIndex) => {
        const option = input.options[optionIndex];
        if (value !== ANY_OPTION_VALUE && !option?.values.includes(value)) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['variants', variantIndex, 'values', optionIndex],
            message: 'a variant value must be one of its option values, or *',
          });
        }
      });
    });
  },
);

export type CatalogItemInput = z.input<typeof CatalogItemInputSchema>;

function attrKey(attr: CatalogAttr): string {
  return JSON.stringify([attr.name, attr.value]);
}

/**
 * Build an Askr 30402 listing: no payment tags, ever. The caller signs it
 * with an authorized catalog key K.
 */
export function buildCatalogItemEvent(input: CatalogItemInput): EventTemplate {
  const item = CatalogItemInputSchema.parse(input);
  const tags: string[][] = [
    ['d', item.d],
    ['title', item.title],
  ];
  if (item.summary !== undefined) {
    tags.push(['summary', item.summary]);
  }
  tags.push(
    item.price.frequency === undefined
      ? ['price', item.price.amount, item.price.currency]
      : ['price', item.price.amount, item.price.currency, item.price.frequency],
  );
  // "from $X" when variants differ in price (2.1): derived from the listed variants, or
  // stated by a caller that listed only some of them (an explicit `priceFrom: true`).
  const variantPrices = new Set(
    item.variants.map((variant) => new Decimal(variant.price).toString()),
  );
  if (variantPrices.size > 1 || item.priceFrom === true) {
    tags.push(['price-from', '1']);
  }
  for (const image of item.images) {
    tags.push(['image', image]);
  }
  for (const topic of item.topics) {
    tags.push(['t', topic]);
  }
  if (item.url !== undefined) {
    tags.push(['r', item.url]);
  }
  if (item.sku !== undefined) {
    tags.push(['attr', 'sku', item.sku]);
  }
  if (item.sourceId !== undefined) {
    tags.push(['attr', 'source-id', item.sourceId]);
  }
  for (const attr of [...item.attrs, ...(item.preservedAttrs ?? [])]) {
    tags.push(['attr', attr.name, attr.value]);
  }
  for (const option of item.options) {
    tags.push(['option', option.name, ...option.values]);
  }
  for (const variant of item.variants) {
    tags.push([
      'variant',
      variant.id,
      variant.price,
      variant.available ? '1' : '0',
      ...variant.values,
    ]);
  }
  tags.push(['visibility', item.visibility]);
  return {
    kind: KIND_PRODUCT,
    created_at: item.createdAt ?? nowSecs(),
    tags,
    content: item.description,
  };
}

/**
 * The single variant a card pick determines, or none (7.4): exactly one kept
 * variant matches the picked values, and it has no `*`. A product with one
 * variant needs no pick, unless the pick contradicts it.
 */
export function determinedVariant(
  item: Pick<CatalogItem, 'options' | 'variants'>,
  pick: Readonly<Record<string, string>>,
): CatalogVariant | undefined {
  // One variant needs no pick, but a pick that names a different value than it
  // has (an option value no variant uses) determines nothing.
  const candidates =
    item.variants.length === 1
      ? item.variants.filter((variant) =>
          item.options.every((option, index) => {
            const picked = pick[option.name];
            return picked === undefined || picked === variant.values[index];
          }),
        )
      : item.variants.filter((variant) =>
          item.options.every((option, index) => {
            const picked = pick[option.name];
            const value = variant.values[index];
            return picked !== undefined && (value === picked || value === ANY_OPTION_VALUE);
          }),
        );
  const [only] = candidates;
  if (candidates.length !== 1 || !only || only.values.includes(ANY_OPTION_VALUE)) {
    return undefined;
  }
  return only;
}
