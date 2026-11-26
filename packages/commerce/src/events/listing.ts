/**
 * The 30402 listing reader shared by every catalog reader. A leaf module: no
 * payment registry, no `@noble`, so a widget bundle can read listings without
 * pulling in the payout code. `./product` re-exports all of it next to the builder.
 */
import type { NostrEvent } from 'nostr-tools';
import {
  DELIVERY_METHODS,
  type DeliveryMethod,
  ELISYM_NETWORK_TAG,
  KIND_PRODUCT,
  LIMITS,
  PURCHASABLE_VISIBILITIES,
} from '../constants';
import { type Tags, expirationState, tagValue, tagValues, tagsNamed } from '../tags';

export const PRICE_AMOUNT_RE = /^(0|[1-9]\d{0,11})(\.\d{1,18})?$/;
export const CURRENCY_RE = /^[A-Z]{3}$/;
/** The `d` alphabet of a listing: 1-128 of letters, digits, `.`, `_`, `:`, `-`. */
export const D_TAG_RE = /^[A-Za-z0-9._:-]{1,128}$/;
export const FREQUENCIES = ['hour', 'day', 'week', 'month', 'year'] as const;
export const ENDPOINT_TYPES = ['x402', 'mpp'] as const;
/** The wildcard a variant carries for an option it accepts any value of. */
export const ANY_OPTION_VALUE = '*';
/** Reserved `attr` names, read into their own fields. */
export const RESERVED_ATTRS: readonly string[] = ['sku', 'source-id'];

/** Caps on the catalog tags of a listing, in characters as zod counts them. */
export const LISTING_LIMITS = {
  MAX_ATTRS: 30,
  ATTR_NAME_CHARS: 32,
  ATTR_VALUE_CHARS: 128,
  MAX_OPTIONS: 5,
  MAX_OPTION_VALUES: 10,
  MAX_VARIANTS: 100,
  TOPIC_CHARS: 64,
} as const;

export type PriceFrequency = (typeof FREQUENCIES)[number];
export type EndpointType = (typeof ENDPOINT_TYPES)[number];

export interface ProductPrice {
  /** Decimal string, exactly as published: never a float. */
  amount: string;
  /** ISO 4217, e.g. `USD`. */
  currency: string;
  /** Subscriptions only (NIP-99). */
  frequency?: PriceFrequency;
}

export interface ListingAttr {
  name: string;
  value: string;
}

export interface ListingOption {
  name: string;
  values: string[];
}

export interface ListingVariant {
  id: string;
  /** Decimal string in the listing's currency, never a float. */
  price: string;
  available: boolean;
  /** One value per option, in option order; `*` = any value of that option. */
  values: string[];
}

export interface Product {
  /** The listing's author (a store key S or a catalog key K). */
  storePubkey: string;
  d: string;
  title: string;
  summary?: string;
  description: string;
  price: ProductPrice;
  /** `["price-from", "1"]`: the price is the lowest of several. */
  priceFrom: boolean;
  images: string[];
  topics: string[];
  /** Every https `r` tag, in order. */
  links: string[];
  /** Non-reserved attributes. */
  attrs: ListingAttr[];
  sku?: string;
  sourceId?: string;
  options: ListingOption[];
  /** Variants that satisfy the option invariant; any other is dropped, never repaired. */
  variants: ListingVariant[];
  /** The listing carries an `option`, `variant` or `price-from` tag, readable or not. */
  variantTags: boolean;
  /** Gamma Markets visibility; absent means on sale. */
  visibility: string;
  delivery?: DeliveryMethod;
  /** Opted into the elisym aggregator (`["network", "elisym"]`). */
  listedOnElisym: boolean;
  /** HTTP 402 entry points for agents. Never trusted on their own: a challenge must pay a 10133 address. */
  endpoints: { type: EndpointType; url: string }[];
  /** CAIP-19 ids of the assets the store accepts. Addresses come from the owner's 10133 only. */
  accept: string[];
  /** NIP-40 `expiration`, when it has one; a malformed one reads as 0 (lapsed from the start). */
  expiresAt?: number;
  createdAt: number;
}

/** Whether `d` is a `d` the owner catalog takes: the listing alphabet, never `.` or `..`. */
export function isCatalogD(d: string): boolean {
  return D_TAG_RE.test(d) && d !== '.' && d !== '..';
}

function parsePrice(tags: Tags): ProductPrice | undefined {
  const tag = tagsNamed(tags, 'price')[0];
  const amount = tag?.[1];
  const currency = tag?.[2];
  const frequency = tag?.[3];
  if (!amount || !PRICE_AMOUNT_RE.test(amount) || !currency || !CURRENCY_RE.test(currency)) {
    return undefined;
  }
  if (frequency === undefined || frequency === '') {
    return { amount, currency };
  }
  const known = FREQUENCIES.find((candidate) => candidate === frequency);
  return known ? { amount, currency, frequency: known } : undefined;
}

function readAttrs(tags: Tags): { attrs: ListingAttr[]; sku?: string; sourceId?: string } {
  const attrs: ListingAttr[] = [];
  let sku: string | undefined;
  let sourceId: string | undefined;
  for (const tag of tagsNamed(tags, 'attr')) {
    const name = tag[1];
    const value = tag[2];
    if (!name || value === undefined || name.length > LISTING_LIMITS.ATTR_NAME_CHARS) {
      continue;
    }
    if (value.length === 0 || value.length > LISTING_LIMITS.ATTR_VALUE_CHARS) {
      continue;
    }
    if (name === 'sku') {
      sku ??= value;
    } else if (name === 'source-id') {
      sourceId ??= value;
    } else if (attrs.length < LISTING_LIMITS.MAX_ATTRS) {
      attrs.push({ name, value });
    }
  }
  const result: { attrs: ListingAttr[]; sku?: string; sourceId?: string } = { attrs };
  if (sku !== undefined) {
    result.sku = sku;
  }
  if (sourceId !== undefined) {
    result.sourceId = sourceId;
  }
  return result;
}

function readOptions(tags: Tags): ListingOption[] {
  const options: ListingOption[] = [];
  for (const tag of tagsNamed(tags, 'option').slice(0, LISTING_LIMITS.MAX_OPTIONS)) {
    const name = tag[1];
    if (!name || name.length > LISTING_LIMITS.ATTR_NAME_CHARS) {
      continue;
    }
    const values = tag
      .slice(2)
      .filter((value) => value.length > 0 && value.length <= LISTING_LIMITS.ATTR_VALUE_CHARS)
      .slice(0, LISTING_LIMITS.MAX_OPTION_VALUES);
    options.push({ name, values });
  }
  return options;
}

function readVariants(tags: Tags, options: readonly ListingOption[]): ListingVariant[] {
  const variants: ListingVariant[] = [];
  for (const tag of tagsNamed(tags, 'variant').slice(0, LISTING_LIMITS.MAX_VARIANTS)) {
    const [, id, price, availableFlag, ...values] = tag;
    if (
      !id ||
      id.length > LISTING_LIMITS.ATTR_VALUE_CHARS ||
      !price ||
      !PRICE_AMOUNT_RE.test(price)
    ) {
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
    if (consistent) {
      variants.push({ id, price, available: availableFlag === '1', values });
    }
  }
  return variants;
}

function readExpiresAt(tags: Tags): number | undefined {
  const state = expirationState(tags, 0);
  if (state === 'none') {
    return undefined;
  }
  return state === 'malformed' ? 0 : Number(tagValue(tags, 'expiration'));
}

/**
 * Read a kind 30402 listing, or `undefined` when it lacks what a sale needs (a
 * `d`, a title, a price). Unknown extras are ignored, so a plain NIP-99 listing
 * from another client still reads - it just accepts nothing elisym can pay.
 * The caller has checked the signature.
 */
export function parseProduct(
  event: Pick<NostrEvent, 'kind' | 'pubkey' | 'tags' | 'content' | 'created_at'>,
): Product | undefined {
  if (event.kind !== KIND_PRODUCT || event.content.length > LIMITS.MAX_CONTENT_LENGTH) {
    return undefined;
  }
  const tags = event.tags;
  const d = tagValue(tags, 'd');
  const title = tagValue(tags, 'title');
  const price = parsePrice(tags);
  if (d === undefined || !D_TAG_RE.test(d) || !title || !price) {
    return undefined;
  }
  const deliveryValue = tagValue(tags, 'delivery');
  const delivery = DELIVERY_METHODS.find((method) => method === deliveryValue);
  const endpoints: Product['endpoints'] = [];
  for (const tag of tagsNamed(tags, 'endpoint')) {
    const type = ENDPOINT_TYPES.find((candidate) => candidate === tag[1]);
    const url = tag[2];
    if (type && url?.startsWith('https://')) {
      endpoints.push({ type, url });
    }
  }
  const summary = tagValue(tags, 'summary');
  const options = readOptions(tags);
  const { attrs, sku, sourceId } = readAttrs(tags);
  const product: Product = {
    storePubkey: event.pubkey,
    d,
    title,
    description: event.content,
    price,
    priceFrom: tagValues(tags, 'price-from').includes('1'),
    // Only `https:` images, as the builder writes: never a `javascript:` or `data:` URL to render.
    images: tagValues(tags, 'image').filter((image) => image.startsWith('https://')),
    topics: tagValues(tags, 't'),
    links: tagValues(tags, 'r').filter((link) => link.startsWith('https://')),
    attrs,
    options,
    variants: readVariants(tags, options),
    variantTags: tags.some(
      (tag) => tag[0] === 'option' || tag[0] === 'variant' || tag[0] === 'price-from',
    ),
    visibility: tagValue(tags, 'visibility') ?? 'on-sale',
    listedOnElisym: tagValues(tags, 'network').includes(ELISYM_NETWORK_TAG),
    endpoints,
    accept: tagValues(tags, 'accept'),
    createdAt: event.created_at,
  };
  if (summary !== undefined) {
    product.summary = summary;
  }
  if (sku !== undefined) {
    product.sku = sku;
  }
  if (sourceId !== undefined) {
    product.sourceId = sourceId;
  }
  if (delivery !== undefined) {
    product.delivery = delivery;
  }
  const expiresAt = readExpiresAt(tags);
  if (expiresAt !== undefined) {
    product.expiresAt = expiresAt;
  }
  return product;
}

export function isPurchasable(product: Pick<Product, 'visibility'>): boolean {
  return PURCHASABLE_VISIBILITIES.some((visibility) => visibility === product.visibility);
}

/** `30402:<store>:<d>`, the address an order's `item` tag names. */
export function productAddress(product: Pick<Product, 'storePubkey' | 'd'>): string {
  return `${KIND_PRODUCT}:${product.storePubkey}:${product.d}`;
}
