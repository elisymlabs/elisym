import { type Asset, parseAssetAmount } from '@elisym/pay-core';
import Decimal from 'decimal.js-light';
import type { EventTemplate } from 'nostr-tools';
import * as nip19 from 'nostr-tools/nip19';
import * as z from 'zod';
import { parseCaip19 } from '../caip';
import { DELIVERY_METHODS, ELISYM_NETWORK_TAG, KIND_PRODUCT, LIMITS } from '../constants';
import { HEX_PUBKEY_RE, nowSecs } from '../tags';
import {
  ANY_OPTION_VALUE,
  CURRENCY_RE,
  D_TAG_RE,
  ENDPOINT_TYPES,
  FREQUENCIES,
  LISTING_LIMITS,
  PRICE_AMOUNT_RE,
  RESERVED_ATTRS,
  type Product,
  type ProductPrice,
} from './listing';

export {
  ANY_OPTION_VALUE,
  D_TAG_RE,
  LISTING_LIMITS,
  PRICE_AMOUNT_RE,
  RESERVED_ATTRS,
  type EndpointType,
  type ListingAttr,
  type ListingOption,
  type ListingVariant,
  type PriceFrequency,
  type Product,
  type ProductPrice,
  isCatalogD,
  isPurchasable,
  parseProduct,
  productAddress,
} from './listing';

/** USD-pegged coins a `USD` price is paid in at 1:1. */
const USD_STABLE_TOKENS: readonly string[] = ['usdc', 'usdce', 'pathusd'];

const attrSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(LISTING_LIMITS.ATTR_NAME_CHARS)
    .refine((name) => !RESERVED_ATTRS.includes(name), 'reserved attr name'),
  value: z.string().min(1).max(LISTING_LIMITS.ATTR_VALUE_CHARS),
});

const optionSchema = z.object({
  name: z.string().min(1).max(LISTING_LIMITS.ATTR_NAME_CHARS),
  values: z
    .array(z.string().min(1).max(LISTING_LIMITS.ATTR_VALUE_CHARS))
    .min(1)
    .max(LISTING_LIMITS.MAX_OPTION_VALUES),
});

const variantSchema = z.object({
  id: z.string().min(1).max(LISTING_LIMITS.ATTR_VALUE_CHARS),
  price: z.string().regex(PRICE_AMOUNT_RE),
  available: z.boolean(),
  values: z.array(z.string().min(1).max(LISTING_LIMITS.ATTR_VALUE_CHARS)),
});

const ProductFieldsSchema = z.object({
  d: z.string().regex(D_TAG_RE),
  title: z.string().min(1).max(LIMITS.MAX_TAG_VALUE_LENGTH),
  summary: z.string().max(LIMITS.MAX_TAG_VALUE_LENGTH).optional(),
  description: z.string().max(LIMITS.MAX_CONTENT_LENGTH).default(''),
  price: z.object({
    amount: z.string().regex(PRICE_AMOUNT_RE),
    currency: z.string().regex(CURRENCY_RE),
    frequency: z.enum(FREQUENCIES).optional(),
  }),
  images: z
    .array(z.string().url().startsWith('https://').max(LIMITS.MAX_TAG_VALUE_LENGTH))
    .default([]),
  topics: z.array(z.string().min(1).max(LISTING_LIMITS.TOPIC_CHARS)).default([]),
  /** The product page (`r`). */
  url: z.string().startsWith('https://').url().max(LIMITS.MAX_TAG_VALUE_LENGTH).optional(),
  sku: z.string().min(1).max(LISTING_LIMITS.ATTR_VALUE_CHARS).optional(),
  sourceId: z.string().min(1).max(LISTING_LIMITS.ATTR_VALUE_CHARS).optional(),
  attrs: z.array(attrSchema).max(LISTING_LIMITS.MAX_ATTRS).default([]),
  options: z.array(optionSchema).max(LISTING_LIMITS.MAX_OPTIONS).default([]),
  variants: z.array(variantSchema).max(LISTING_LIMITS.MAX_VARIANTS).default([]),
  /**
   * Prices differ over all the product's variants, not only the ones listed.
   * Only `true` adds anything: `price-from` is set anyway when the listed
   * variants differ in price.
   */
  priceFrom: z.boolean().optional(),
  visibility: z.string().min(1).max(32).default('on-sale'),
  delivery: z.enum(DELIVERY_METHODS).optional(),
  listedOnElisym: z.boolean().default(false),
  endpoints: z
    .array(z.object({ type: z.enum(ENDPOINT_TYPES), url: z.string().url().startsWith('https://') }))
    .default([]),
  /** Absent: the listing accepts every coin of the owner's 10133 on one network. */
  accept: z.array(z.string()).default([]),
  createdAt: z.number().int().positive().optional(),
});

/** Whether every price is a plain decimal: a malformed one is already reported, and Decimal would throw. */
function pricesAreNumbers(amount: string, variants: readonly { price: string }[]): boolean {
  return (
    PRICE_AMOUNT_RE.test(amount) && variants.every((variant) => PRICE_AMOUNT_RE.test(variant.price))
  );
}

const ProductInputSchema = ProductFieldsSchema.superRefine((input, context) => {
  const optionNames = input.options.map((option) => option.name);
  if (new Set(optionNames).size !== optionNames.length) {
    context.addIssue({ code: 'custom', path: ['options'], message: 'option names must be unique' });
  }
  const variantIds = input.variants.map((variant) => variant.id);
  if (new Set(variantIds).size !== variantIds.length) {
    context.addIssue({ code: 'custom', path: ['variants'], message: 'variant ids must be unique' });
  }
  // With variants the listing price is the lowest available variant's, or the
  // lowest overall when none is available (then not on sale).
  if (input.variants.length > 0) {
    const available = input.variants.filter((variant) => variant.available);
    const pool = available.length > 0 ? available : input.variants;
    if (pricesAreNumbers(input.price.amount, pool)) {
      const lowest = pool
        .map((variant) => new Decimal(variant.price))
        .reduce((min, price) => (price.lessThan(min) ? price : min));
      if (!new Decimal(input.price.amount).equals(lowest)) {
        context.addIssue({
          code: 'custom',
          path: ['price', 'amount'],
          message: 'the price must be the lowest available variant price',
        });
      }
    }
    if (available.length === 0 && input.visibility === 'on-sale') {
      context.addIssue({
        code: 'custom',
        path: ['visibility'],
        message: 'a listing with no available variant is sold-out',
      });
    }
  }
  input.variants.forEach((variant, variantIndex) => {
    if (variant.values.length !== input.options.length) {
      context.addIssue({
        code: 'custom',
        path: ['variants', variantIndex, 'values'],
        message: 'a variant needs exactly one value per option',
      });
      return;
    }
    variant.values.forEach((value, optionIndex) => {
      const option = input.options[optionIndex];
      if (value !== ANY_OPTION_VALUE && !option?.values.includes(value)) {
        context.addIssue({
          code: 'custom',
          path: ['variants', variantIndex, 'values', optionIndex],
          message: 'a variant value must be one of its option values, or *',
        });
      }
    });
  });
});

export type ProductInput = z.input<typeof ProductInputSchema>;

/**
 * Build a kind 30402 listing, the one schema every writer of an owner catalog
 * emits: a store key S (with `accept`, `delivery`, `endpoint`) and a catalog
 * key K (with `option`, `variant`, `attr`, `r`) alike. The caller signs it with
 * the writer's key.
 */
export function buildProductEvent(input: ProductInput): EventTemplate {
  const product = ProductInputSchema.parse(input);
  for (const caip19 of product.accept) {
    if (!parseCaip19(caip19)) {
      throw new Error(`Not a payable CAIP-19 asset: ${caip19}`);
    }
  }
  const tags: string[][] = [
    ['d', product.d],
    ['title', product.title],
  ];
  if (product.summary !== undefined) {
    tags.push(['summary', product.summary]);
  }
  tags.push(
    product.price.frequency === undefined
      ? ['price', product.price.amount, product.price.currency]
      : ['price', product.price.amount, product.price.currency, product.price.frequency],
  );
  const variantPrices = new Set(
    product.variants.map((variant) => new Decimal(variant.price).toString()),
  );
  if (variantPrices.size > 1 || product.priceFrom === true) {
    tags.push(['price-from', '1']);
  }
  for (const image of product.images) {
    tags.push(['image', image]);
  }
  for (const topic of product.topics) {
    tags.push(['t', topic]);
  }
  if (product.url !== undefined) {
    tags.push(['r', product.url]);
  }
  if (product.sku !== undefined) {
    tags.push(['attr', 'sku', product.sku]);
  }
  if (product.sourceId !== undefined) {
    tags.push(['attr', 'source-id', product.sourceId]);
  }
  for (const attr of product.attrs) {
    tags.push(['attr', attr.name, attr.value]);
  }
  for (const option of product.options) {
    tags.push(['option', option.name, ...option.values]);
  }
  for (const variant of product.variants) {
    tags.push([
      'variant',
      variant.id,
      variant.price,
      variant.available ? '1' : '0',
      ...variant.values,
    ]);
  }
  tags.push(['visibility', product.visibility]);
  if (product.delivery !== undefined) {
    tags.push(['delivery', product.delivery]);
  }
  if (product.listedOnElisym) {
    tags.push(['network', ELISYM_NETWORK_TAG]);
  }
  for (const endpoint of product.endpoints) {
    tags.push(['endpoint', endpoint.type, endpoint.url]);
  }
  for (const caip19 of product.accept) {
    tags.push(['accept', caip19]);
  }
  return {
    kind: KIND_PRODUCT,
    created_at: product.createdAt ?? nowSecs(),
    tags,
    content: product.description,
  };
}

export function encodeProductNaddr(
  product: Pick<Product, 'storePubkey' | 'd'>,
  relays: string[] = [],
): string {
  return nip19.naddrEncode({
    kind: KIND_PRODUCT,
    pubkey: product.storePubkey,
    identifier: product.d,
    relays,
  });
}

export interface ProductPointer {
  storePubkey: string;
  d: string;
  relays: string[];
}

/** Decode a product `naddr`, or `undefined` when it is not one. */
export function decodeProductNaddr(naddr: string): ProductPointer | undefined {
  try {
    const decoded = nip19.decode(naddr);
    if (
      decoded.type !== 'naddr' ||
      decoded.data.kind !== KIND_PRODUCT ||
      !HEX_PUBKEY_RE.test(decoded.data.pubkey) ||
      !D_TAG_RE.test(decoded.data.identifier)
    ) {
      return undefined;
    }
    return {
      storePubkey: decoded.data.pubkey,
      d: decoded.data.identifier,
      relays: decoded.data.relays ?? [],
    };
  } catch {
    return undefined;
  }
}

/**
 * The price in `asset` subunits. Only a one-off `USD` price paid in a USD-pegged
 * coin at 1:1 has one; any other pairing needs a quote (quoted mode), so it is
 * refused here rather than converted at a guessed rate.
 */
export function priceInSubunits(price: ProductPrice, asset: Asset): bigint {
  if (price.frequency !== undefined) {
    throw new Error('A subscription price has no one-off amount');
  }
  if (price.currency !== 'USD' || !USD_STABLE_TOKENS.includes(asset.token)) {
    throw new Error(`A ${price.currency} price cannot be paid in ${asset.symbol} without a quote`);
  }
  // Trailing zeros past the asset's decimals (`49.0000000` in a 6-decimal coin) are the same price.
  return parseAssetAmount(asset, new Decimal(price.amount).toFixed());
}
