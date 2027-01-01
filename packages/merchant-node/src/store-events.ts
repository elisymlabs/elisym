import { createHash } from 'node:crypto';
import {
  KIND_INBOX_RELAYS,
  KIND_PRODUCT,
  KIND_STORE_AUTH,
  type ListingAttr,
  type ListingOption,
  type ListingVariant,
  type ProductInput,
  assertNotRevoked,
  buildPaytoEvent,
  buildProductEvent,
  buildStoreAuthEvent,
  buildStoreProfileEvent,
  encodeProductNaddr,
  parseCaip19,
  parseProduct,
  priceInSubunits,
  splitNip05,
} from '@elisym/commerce';
import Decimal from 'decimal.js-light';
import { type EventTemplate, type NostrEvent, finalizeEvent, getPublicKey } from 'nostr-tools/pure';
import type { Product } from './products';
import type { ListingTerms, PayoutTerms } from './terms';

/** The nostr.json name commerce reads the owner key from. */
const NOSTR_JSON_OWNER_NAME = 'owner';

/** A stopped product's listing visibility: buyers refuse it. */
const SOLD_OUT = 'sold-out';
const ON_SALE = 'on-sale';

export interface StoreConfig {
  /** Store profile name. */
  name: string;
  /** `_@shop.example`: the domain that vouches for the store (level A), or none (level C). */
  nip05?: string;
  /** One payout per accepted coin: CAIP-19 id and the owner's wallet address. */
  payouts: { caip19: string; address: string; signature?: string }[];
  /** The store's inbox relays (kind 10050): where it reads orders and replies. */
  inboxRelays: string[];
}

export interface StoreKeys {
  storeSecretKey: Uint8Array;
  ownerSecretKey: Uint8Array;
}

/** The product fields a listing is built from. */
export type ListedProduct = Pick<
  Product,
  'd' | 'title' | 'description' | 'summary' | 'url' | 'priceUsd' | 'onSale'
>;

/**
 * What the domain's `/.well-known/nostr.json` serves for this store: built from
 * the public keys alone, so `check` reports the domain without the owner's
 * secret. The store cannot take the name `owner`, which names the owner key.
 * It gives level A only under the domain-wide name `_` (nip05 `_@domain` or a
 * bare domain); a named nip05 such as `shop@domain` stays level C.
 */
export function storeNostrJson(
  config: Pick<StoreConfig, 'nip05'>,
  storePubkey: string,
  ownerPubkey: string,
): { names: Record<string, string> } {
  const local = config.nip05 === undefined ? '_' : (splitNip05(config.nip05)?.local ?? '_');
  if (local === NOSTR_JSON_OWNER_NAME) {
    throw new Error(
      `The store's nip05 name cannot be "${NOSTR_JSON_OWNER_NAME}": it names the owner`,
    );
  }
  return { names: { [local]: storePubkey, [NOSTR_JSON_OWNER_NAME]: ownerPubkey } };
}

/** A product's coins at its price in each: the listing side of its terms. */
export function listingTerms(
  product: Pick<Product, 'priceUsd'>,
  payouts: StoreConfig['payouts'],
): ListingTerms[] {
  const price = { amount: product.priceUsd, currency: 'USD' };
  return payouts.map((payout) => {
    const caip19 = parseCaip19(payout.caip19);
    if (caip19 === undefined) {
      throw new Error(`Not a payable CAIP-19 asset: ${payout.caip19}`);
    }
    return { caip19: caip19.id, amount: priceInSubunits(price, caip19.asset).toString() };
  });
}

/** Payouts (the configured ones, or the ones a recorded payout list held) as the payout side of terms. */
export function payoutTerms(
  payouts: readonly { caip19: string; address: string }[],
): PayoutTerms[] {
  return payouts.flatMap((payout) => {
    const caip19 = parseCaip19(payout.caip19);
    return caip19 === undefined ? [] : [{ caip19: caip19.id, payout: payout.address }];
  });
}

/**
 * What a listing keeps of the owner catalog's effective version of its `d` (P2):
 * only `image`, `t`, `attr`, `option`, `variant`, `price-from` and `r` - the
 * fields PayCore does not edit. Never its `expiration`, a second `d`, its
 * `visibility` (`hidden` included) or its `accept`: those are the writer's own.
 */
export interface CopiedListingTags {
  images: string[];
  topics: string[];
  links: string[];
  attrs: ListingAttr[];
  sku?: string;
  sourceId?: string;
  options: ListingOption[];
  variants: ListingVariant[];
  priceFrom: boolean;
  /** The base version's price, to tell a price change (which drops `price-from`). */
  basePrice?: { amount: string; currency: string };
}

const NO_COPIED_TAGS: CopiedListingTags = {
  images: [],
  topics: [],
  links: [],
  attrs: [],
  options: [],
  variants: [],
  priceFrom: false,
};

/** The tags a listing copies from `base`, the effective version (any writer's): none from a tombstone or an unreadable one. */
export function copiedListingTags(base: NostrEvent | undefined): CopiedListingTags {
  if (base === undefined || base.kind !== KIND_PRODUCT) {
    return NO_COPIED_TAGS;
  }
  const parsed = parseProduct(base);
  if (parsed === undefined) {
    return NO_COPIED_TAGS;
  }
  return {
    images: parsed.images,
    topics: parsed.topics,
    links: parsed.links,
    attrs: parsed.attrs,
    ...(parsed.sku === undefined ? {} : { sku: parsed.sku }),
    ...(parsed.sourceId === undefined ? {} : { sourceId: parsed.sourceId }),
    options: parsed.options,
    variants: parsed.variants,
    priceFrom: parsed.priceFrom,
    basePrice: { amount: parsed.price.amount, currency: parsed.price.currency },
  };
}

/** Whether `copied` carries anything at all: a listing with nothing copied hashes as before. */
export function copiesAnything(copied: CopiedListingTags): boolean {
  return (
    copied.images.length > 0 ||
    copied.topics.length > 0 ||
    copied.links.length > 0 ||
    copied.attrs.length > 0 ||
    copied.sku !== undefined ||
    copied.sourceId !== undefined ||
    copied.options.length > 0 ||
    copied.variants.length > 0 ||
    copied.priceFrom
  );
}

/** Whether `priceUsd` is the base version's price (a USD price equal as a number). */
function samePrice(priceUsd: string, basePrice: CopiedListingTags['basePrice']): boolean {
  return (
    basePrice !== undefined &&
    basePrice.currency === 'USD' &&
    new Decimal(basePrice.amount).equals(new Decimal(priceUsd))
  );
}

/**
 * The content of a product's listing, never its date: sha256 of its `d`, text,
 * price, visibility, page link, the tags it copies from the effective version
 * (`copiedListingTags`) and - on sale only - its coins. A sold-out listing
 * still carries coins (a listing needs one) but offers nothing, so a coin
 * change does not republish it.
 */
export function listingHash(
  product: ListedProduct,
  payouts: StoreConfig['payouts'],
  copied: CopiedListingTags = NO_COPIED_TAGS,
): string {
  const content = [
    product.d,
    product.title,
    product.summary ?? null,
    product.description,
    product.priceUsd,
    'USD',
    product.onSale ? ON_SALE : SOLD_OUT,
    product.onSale ? payouts.map((payout) => payout.caip19) : [],
    // Only when set: a node upgrade leaves the hash of a listing without a link as it was.
    ...(product.url === undefined ? [] : [product.url]),
    // Only when something is copied: likewise for a listing the store alone writes.
    ...(copiesAnything(copied) ? [{ ...copied, basePrice: null }] : []),
  ];
  return createHash('sha256').update(JSON.stringify(content), 'utf8').digest('hex');
}

/**
 * The product's PayCore fields alone, without its coins (D6): what tells
 * whether the merchant's own input changed since the node's last write of it.
 */
export function productInputHash(product: ListedProduct): string {
  const content = [
    product.d,
    product.title,
    product.summary ?? null,
    product.description,
    new Decimal(product.priceUsd).toString(),
    product.onSale,
    product.url ?? null,
  ];
  return createHash('sha256').update(JSON.stringify(content), 'utf8').digest('hex');
}

/**
 * The product's fields as a listing input: its PayCore fields from the
 * product, the rest copied from the effective version (`copied`). A price
 * change drops `price-from`; with copied variants the price must stay the
 * lowest available variant's (the variant invariant), else this throws.
 */
export function listingInput(
  product: ListedProduct,
  payouts: StoreConfig['payouts'],
  createdAt: number,
  copied: CopiedListingTags = NO_COPIED_TAGS,
): ProductInput {
  const links = [
    ...(product.url === undefined ? [] : [product.url]),
    ...copied.links.filter((link) => link !== product.url),
  ];
  const [url] = links;
  const priceFrom = copied.priceFrom && samePrice(product.priceUsd, copied.basePrice);
  return {
    d: product.d,
    title: product.title,
    description: product.description,
    ...(product.summary === undefined ? {} : { summary: product.summary }),
    price: { amount: product.priceUsd, currency: 'USD' },
    images: copied.images,
    topics: copied.topics,
    ...(url === undefined ? {} : { url }),
    ...(copied.sku === undefined ? {} : { sku: copied.sku }),
    ...(copied.sourceId === undefined ? {} : { sourceId: copied.sourceId }),
    attrs: copied.attrs,
    options: copied.options,
    variants: copied.variants,
    ...(priceFrom ? { priceFrom: true } : {}),
    visibility: product.onSale ? ON_SALE : SOLD_OUT,
    accept: payouts.map((payout) => payout.caip19),
    createdAt,
  };
}

/** Why a product cannot be listed over the copied tags (the variant invariant), or `undefined`. */
export function listingProblem(
  product: ListedProduct,
  payouts: StoreConfig['payouts'],
  copied: CopiedListingTags,
): string | undefined {
  try {
    buildProductEvent(listingInput(product, payouts, 1, copied));
    return undefined;
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    if (text.includes('lowest available variant price')) {
      return `products/${product.d}: the price must be the lowest available variant price of the catalog's variants`;
    }
    if (text.includes('no available variant')) {
      return `products/${product.d}: no variant of the catalog's version is available: set "onSale: false"`;
    }
    return `products/${product.d}: ${text.split('\n')[0] ?? text}`;
  }
}

/**
 * A product's listing (kind 30402), signed by the store key at `createdAt`,
 * starting from the effective version's copied tags (`copiedListingTags`). A
 * product `url` becomes the first `r` tag: the page a shopping assistant links to.
 */
export function buildListingEvent(
  product: ListedProduct,
  payouts: StoreConfig['payouts'],
  storeSecretKey: Uint8Array,
  createdAt: number,
  copied: CopiedListingTags = NO_COPIED_TAGS,
): NostrEvent {
  const template = buildProductEvent(listingInput(product, payouts, createdAt, copied));
  const builtLinks = new Set(
    template.tags.filter((tag) => tag[0] === 'r').map((tag) => tag[1] ?? ''),
  );
  for (const link of copied.links) {
    if (!builtLinks.has(link) && link !== product.url) {
      template.tags.push(['r', link]);
      builtLinks.add(link);
    }
  }
  return finalizeEvent(template, storeSecretKey);
}

/** The naddr a page embeds for product `d`, with relay hints. */
export function productNaddr(storePubkey: string, d: string, hints: readonly string[]): string {
  return encodeProductNaddr({ storePubkey, d }, [...hints]);
}

/**
 * The store-wide events the store key signs at `createdAt`: the profile, then
 * the inbox list (kind 10050).
 */
export function buildStoreSignedEvents(
  config: Pick<StoreConfig, 'name' | 'nip05' | 'inboxRelays'>,
  storeSecretKey: Uint8Array,
  ownerPubkey: string,
  createdAt: number,
  /** Declare protocol-fee support in the store profile (see `setup`): only a node that can judge splits. */
  feeSupport: boolean,
  /** Declare that the store sells its owner's catalog (`['catalog', '1']`): behind the D11 rollout switch. */
  catalog = false,
): NostrEvent[] {
  return [
    finalizeEvent(
      buildStoreProfileEvent({
        name: config.name,
        ownerPubkey,
        createdAt,
        fee: feeSupport,
        // Every node from 0.11 accepts both Tempo memo forms for every order.
        memoMarker: true,
        ...(catalog ? { catalog: true } : {}),
        ...(config.nip05 === undefined ? {} : { nip05: config.nip05 }),
      }),
      storeSecretKey,
    ),
    finalizeEvent(
      {
        kind: KIND_INBOX_RELAYS,
        created_at: createdAt,
        tags: config.inboxRelays.map((relay) => ['relay', relay]),
        content: '',
      },
      storeSecretKey,
    ),
  ];
}

/**
 * The store-wide events the owner key signs, unsigned: the payout list (kind
 * 10133, dated `paytoCreatedAt`) and the store's authorization (kind 30490, at
 * `createdAt`) in `auth.mode`, naming `auth.operator` when given.
 */
export function ownerEventTemplates(
  config: Pick<StoreConfig, 'payouts'>,
  ownerPubkey: string,
  storePubkey: string,
  paytoCreatedAt: number,
  createdAt: number,
  auth: { mode: 'self-host' | 'hosted'; operator?: string },
): { payoutList: EventTemplate; authorization: EventTemplate } {
  return {
    payoutList: buildPaytoEvent({ ownerPubkey, accept: config.payouts, createdAt: paytoCreatedAt }),
    authorization: buildStoreAuthEvent({
      storePubkey,
      mode: auth.mode,
      ...(auth.operator === undefined ? {} : { operator: auth.operator }),
      createdAt,
    }),
  };
}

/**
 * The store-wide events, signed: the owner's payout list (dated `paytoCreatedAt`),
 * then the profile, inbox list (store key) and authorization (owner key), at `createdAt`.
 */
export function buildStoreWideEvents(
  config: StoreConfig,
  keys: StoreKeys,
  createdAt: number,
  paytoCreatedAt: number,
  /** Declare protocol-fee support in the store profile (see `setup`): only a node that can judge splits. */
  feeSupport = false,
  options: {
    /**
     * The owner's 30490 for the store and its deletions as the relays serve
     * them (setup's catalog read): a store the owner revoked is never
     * authorized again (D10). Setup always passes it.
     */
    authority?: readonly NostrEvent[];
    /** Declare that the store sells the owner catalog (`['catalog', '1']`, D11): off until the rollout. */
    catalog?: boolean;
  } = {},
): { payoutList: NostrEvent; others: NostrEvent[] } {
  const storePubkey = getPublicKey(keys.storeSecretKey);
  const ownerPubkey = getPublicKey(keys.ownerSecretKey);
  const catalog = options.catalog === true;
  if (options.authority !== undefined) {
    assertNotRevoked(options.authority, ownerPubkey, storePubkey, KIND_STORE_AUTH);
  }
  const owned = ownerEventTemplates(config, ownerPubkey, storePubkey, paytoCreatedAt, createdAt, {
    mode: 'self-host',
  });
  return {
    payoutList: finalizeEvent(owned.payoutList, keys.ownerSecretKey),
    others: [
      ...buildStoreSignedEvents(
        config,
        keys.storeSecretKey,
        ownerPubkey,
        createdAt,
        feeSupport,
        catalog,
      ),
      finalizeEvent(owned.authorization, keys.ownerSecretKey),
    ],
  };
}
