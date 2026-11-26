import {
  type PaytoAsset,
  type ProductPrice,
  buildProductEvent,
  encodeProductNaddr,
  isCatalogD,
  listingPayability,
  nowSecs,
  parseProduct,
} from '@elisym/commerce';
import Decimal from 'decimal.js-light';
import type { EventTemplate, NostrEvent } from 'nostr-tools';
import * as z from 'zod';
import {
  ANY_OPTION_VALUE,
  ASKR_RELAYS,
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

/** How a listing is bought through PayCore's checkout, when it can be. */
export interface CatalogPayable {
  /** The selling store's `naddr` for the listing's `d`, with the Askr relay as its hint. */
  naddr: string;
  network: 'mainnet' | 'devnet';
}

export interface CatalogItem {
  /** The writer whose version is the owner catalog's word on `d`. */
  author: string;
  d: string;
  /**
   * `30402:<selling store or author>:<d>`: the address the assistant names and
   * the widget resolves by the owner and `d` (owner catalog).
   */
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
  /** Non-reserved attributes, filterable. */
  attrs: CatalogAttr[];
  sku?: string;
  sourceId?: string;
  options: CatalogOption[];
  variants: CatalogVariant[];
  visibility: Exclude<Visibility, 'hidden'>;
  createdAt: number;
  /** Set only when PayCore can sell the listing (`isPayableListing`) through a store of the owner. */
  payable?: CatalogPayable;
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

export interface ParseCatalogItemOptions {
  now?: number;
  /**
   * The owner's selling store (`sellingStore`): the store that sells every
   * payable owner-catalog listing, whoever wrote it. The item's address names
   * it.
   */
  sellingStore?: string;
  /**
   * The owner's PayCore store keys (an active 30490). With no selling store (no
   * store declares the catalog capability yet), a listing one of them wrote is
   * still sold through that store, as an older checkout sells only a store's
   * own listings.
   */
  storeKeys?: ReadonlySet<string>;
  /** The coins of the owner's newest 10133 (`paytoAssets`): what a payable listing is paid in. */
  assets?: readonly PaytoAsset[];
}

/** The store that sells `author`'s listing, or none. */
function sellerOf(author: string, options: ParseCatalogItemOptions): string | undefined {
  if (options.sellingStore !== undefined) {
    return options.sellingStore;
  }
  return options.storeKeys?.has(author) === true ? author : undefined;
}

/**
 * Read a 30402 listing for Askr, or `undefined` when it is not shown:
 * unreadable by `parseProduct`, a `d` outside the owner catalog, `hidden`, an
 * unknown visibility, or expired. Any writer's listing reads alike, payment
 * tags or not: whether it can be bought is `isPayableListing` over the
 * owner's coins, never who wrote it. The caller has resolved the listing as
 * the owner catalog's word on its `d` (`ownerListing`), which checks the
 * signature and that the author writes the owner's catalog.
 */
export function parseCatalogItem(
  event: Pick<NostrEvent, 'kind' | 'pubkey' | 'tags' | 'content' | 'created_at'>,
  parseOptions: ParseCatalogItemOptions = {},
): CatalogItem | undefined {
  const now = parseOptions.now ?? nowSecs();
  const product = parseProduct(event);
  if (!product || !isCatalogD(product.d)) {
    return undefined;
  }
  if (product.expiresAt !== undefined && product.expiresAt <= now) {
    return undefined;
  }
  if (!isVisibility(product.visibility) || product.visibility === 'hidden') {
    return undefined;
  }
  const seller = sellerOf(event.pubkey, parseOptions);
  const item: CatalogItem = {
    author: event.pubkey,
    d: product.d,
    address: catalogAddress(parseOptions.sellingStore ?? event.pubkey, product.d),
    title: product.title,
    description: product.description,
    price: product.price,
    priceFrom: product.priceFrom,
    images: product.images.slice(0, LIMITS.MAX_IMAGES),
    topics: product.topics.slice(0, LIMITS.MAX_TOPICS),
    links: product.links,
    attrs: product.attrs,
    options: product.options,
    variants: product.variants,
    visibility: product.visibility,
    createdAt: event.created_at,
  };
  if (product.summary !== undefined) {
    item.summary = product.summary;
  }
  if (product.sku !== undefined) {
    item.sku = product.sku;
  }
  if (product.sourceId !== undefined) {
    item.sourceId = product.sourceId;
  }
  if (seller !== undefined) {
    const payability = listingPayability(product, parseOptions.assets ?? [], now);
    if (payability.payable) {
      item.payable = {
        naddr: encodeProductNaddr({ storePubkey: seller, d: product.d }, [...ASKR_RELAYS]),
        network: payability.network,
      };
    }
  }
  return item;
}

/** The product page: the first `r` link on one of the allowed origins (K12), or none. */
export function productPageUrl(
  item: Pick<CatalogItem, 'links'>,
  allowedOrigins: readonly string[],
): string | undefined {
  for (const link of item.links) {
    try {
      if (allowedOrigins.includes(new URL(link).origin)) {
        return link;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

const attrSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(LIMITS.ATTR_NAME_CHARS)
    .refine((name) => !RESERVED_ATTRS.includes(name), 'reserved attr name'),
  value: z.string().min(1).max(LIMITS.ATTR_VALUE_CHARS),
});

const optionSchema = z.object({
  name: z.string().min(1).max(LIMITS.ATTR_NAME_CHARS),
  values: z
    .array(z.string().min(1).max(LIMITS.ATTR_VALUE_CHARS))
    .min(1)
    .max(LIMITS.MAX_OPTION_VALUES),
});

const variantSchema = z.object({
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
export const CatalogItemFieldsSchema = z.object({
  d: z
    .string()
    .regex(D_TAG_RE)
    .refine((d) => isCatalogD(d), 'a product ID cannot be . or ..'),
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
  attrs: z.array(attrSchema).max(LIMITS.MAX_ATTRS).default([]),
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

export const CatalogItemInputSchema = CatalogItemFieldsSchema.superRefine((input, context) => {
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
});

export type CatalogItemInput = z.input<typeof CatalogItemInputSchema>;

/**
 * Build an Askr 30402 listing: the owner catalog's one listing schema
 * (commerce's `buildProductEvent`) within Askr's own caps. No payment tags:
 * the listing is paid in the owner's 10133 coins. The caller signs it with a
 * key the owner authorizes to write its catalog.
 */
export function buildCatalogItemEvent(input: CatalogItemInput): EventTemplate {
  const item = CatalogItemInputSchema.parse(input);
  return buildProductEvent({
    d: item.d,
    title: item.title,
    ...(item.summary === undefined ? {} : { summary: item.summary }),
    description: item.description,
    price: item.price,
    images: item.images,
    topics: item.topics,
    ...(item.url === undefined ? {} : { url: item.url }),
    ...(item.sku === undefined ? {} : { sku: item.sku }),
    ...(item.sourceId === undefined ? {} : { sourceId: item.sourceId }),
    attrs: item.attrs,
    options: item.options,
    variants: item.variants,
    ...(item.priceFrom === undefined ? {} : { priceFrom: item.priceFrom }),
    visibility: item.visibility,
    createdAt: item.createdAt ?? nowSecs(),
  });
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
