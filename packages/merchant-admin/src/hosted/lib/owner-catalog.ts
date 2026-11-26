/**
 * The store's products as the owner catalog sells them (P4): the store's own
 * drafts (what PayCore edits) beside each product's effective version, by
 * whichever key of the owner wrote it (Askr's key, an agent key, this store).
 * A draft older than another key's newer version is not published: the
 * merchant loads the current version and edits from it (`basedOn`, D6).
 */
import type {
  CatalogEntry,
  CatalogReadOnly,
  CatalogView,
  PendingVersion,
  ProductRecord,
} from './types';

/** Visibilities a buyer can pay for (commerce `PURCHASABLE_VISIBILITIES`). */
const PURCHASABLE: readonly string[] = ['on-sale', 'pre-order'];

/** One product of the store's list. */
export interface CatalogRow {
  d: string;
  /** The store's own draft (its PayCore fields), when it has one. */
  draft: ProductRecord | undefined;
  /** The product's effective version, when the server read one. */
  effective: CatalogEntry | undefined;
  /** The effective version is another key's (edited in Askr or by an agent key). */
  foreign: boolean;
  /**
   * The draft is older than another key's effective version: setup refuses to
   * publish it ("older than the version by <key>") until it is edited from it.
   */
  stale: boolean;
  /** Other keys' versions dated ahead: each replaces whatever is published now, once its date comes. */
  pending: PendingVersion[];
  /** On sale as buyers see it: the effective version's visibility, or the draft's own flag. */
  onSale: boolean;
}

/** Whether `entry` is a version by another key than the store (one the server could attribute). */
export function isForeign(entry: CatalogEntry | undefined): boolean {
  return entry !== undefined && entry.id !== undefined && !entry.own;
}

function rowOnSale(draft: ProductRecord | undefined, effective: CatalogEntry | undefined): boolean {
  if (effective === undefined || effective.id === undefined) {
    return draft?.onSale ?? false;
  }
  if (effective.status === undefined) {
    // The watcher's cache: whether the store offers terms for it now.
    return effective.onSale === true;
  }
  return effective.status === 'listed' && PURCHASABLE.includes(effective.visibility ?? '');
}

/**
 * Every `d` of the drafts (in the server's order) and then of the owner
 * catalog that has no draft; the catalog may be absent (an older server).
 */
export function catalogRows(
  products: readonly ProductRecord[],
  catalog: CatalogView | undefined,
): CatalogRow[] {
  const drafts = new Map(products.map((product) => [product.d, product]));
  const effective = new Map((catalog?.entries ?? []).map((entry) => [entry.d, entry]));
  const ds = [...new Set([...drafts.keys(), ...effective.keys()])];
  return ds.map((d) => {
    const draft = drafts.get(d);
    const entry = effective.get(d);
    const foreign = isForeign(entry);
    return {
      d,
      draft,
      effective: entry,
      foreign,
      stale:
        foreign && draft !== undefined && entry?.id !== undefined && draft.basedOn !== entry.id,
      pending: (catalog?.pending ?? []).filter((version) => version.d === d),
      onSale: rowOnSale(draft, entry),
    };
  });
}

/**
 * The version an edit of `row`'s own draft is made from (`basedOn`): the
 * effective one, unless the draft is older than another key's version (then
 * the draft's own, so setup keeps refusing it until it is loaded from the
 * current one). A product with no draft is based on its effective version
 * only when that is the store's own: a line written over another key's
 * product without loading it is not taken as made from it.
 */
export function basedOnFor(row: CatalogRow | undefined): string | undefined {
  if (row === undefined) {
    return undefined;
  }
  if (row.draft === undefined) {
    return row.foreign ? undefined : row.effective?.id;
  }
  return row.stale ? row.draft.basedOn : (row.effective?.id ?? row.draft.basedOn);
}

/**
 * The PayCore fields of an effective version, as the editor holds them, based
 * on it (`basedOn`). A removed version keeps the draft's texts and comes back
 * off sale; the link is the draft's (a listing has none PayCore reads back).
 */
export function recordFromEffective(
  entry: CatalogEntry,
  draft: ProductRecord | undefined,
): ProductRecord {
  const listed = entry.status === 'listed';
  const price =
    entry.price !== undefined && entry.price.currency === 'USD'
      ? entry.price.amount
      : (entry.priceUsd ?? draft?.priceUsd ?? '');
  return {
    d: entry.d,
    title: listed ? (entry.title ?? '') : (draft?.title ?? entry.title ?? ''),
    description: listed ? (entry.description ?? '') : (draft?.description ?? ''),
    ...(listed && entry.summary !== undefined ? { summary: entry.summary } : {}),
    ...(!listed && draft?.summary !== undefined ? { summary: draft.summary } : {}),
    ...(draft?.url === undefined ? {} : { url: draft.url }),
    priceUsd: price,
    // A removed product (deleted, hidden) comes back off sale: putting it on sale again is the merchant's choice.
    onSale: listed && PURCHASABLE.includes(entry.visibility ?? ''),
    ...(entry.id === undefined ? {} : { basedOn: entry.id }),
    updatedAt: draft?.updatedAt ?? 0,
  };
}

/** Whether the read-only fields hold anything worth naming. */
export function hasReadOnly(readOnly: CatalogReadOnly | undefined): readOnly is CatalogReadOnly {
  return (
    readOnly !== undefined &&
    (readOnly.images.length > 0 ||
      readOnly.topics.length > 0 ||
      readOnly.links.length > 0 ||
      readOnly.attrs.length > 0 ||
      readOnly.sku !== undefined ||
      readOnly.sourceId !== undefined ||
      readOnly.options > 0 ||
      readOnly.variants > 0 ||
      readOnly.priceFrom)
  );
}

/** A key, shortened for a sentence (the full one is in the title). */
export function shortKey(key: string): string {
  return key.length > 16 ? `${key.slice(0, 8)}...${key.slice(-8)}` : key;
}

/** The refusal setup gives a draft older than another key's version (merchant-node `planListings`), in the page's words. */
export function staleText(d: string, author: string | undefined): string {
  return `Your PayCore copy of ${d} is older than the version by ${shortKey(author ?? '')}, so it is not published. Load the current version and edit it from there.`;
}

/** The warning of a version another key dated ahead. */
export function pendingText(version: PendingVersion): string {
  const date = new Date(version.createdAt * 1000).toISOString().replace('.000Z', 'Z');
  return `A pending version by ${shortKey(version.author)} dated ${date} will replace this.`;
}

/** D2: who sets the prices PayCore sells at once the store sells the owner catalog. */
export const PRICE_AUTHORITY =
  "Your store sells your owner key's whole catalog: products and prices set in Askr, by an agent key or by a self-host key count as much as the ones you set here. Each of those keys sets the prices buyers pay through PayCore.";

export const EDITED_ELSEWHERE = 'Edited in Askr';
export const LOAD_CURRENT = 'Load current version';
export const KEPT_FIELDS =
  'Images, topics, attributes, options and variants come from the current version and are kept as they are: edit them where they were made.';
