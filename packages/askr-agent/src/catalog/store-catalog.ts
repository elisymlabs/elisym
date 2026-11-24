import {
  type CatalogItem,
  type EffectiveFieldSchema,
  type FieldReading,
  type Policy,
  RESERVED_ATTRS,
  type SchemaView,
  type StoreConfig,
  type StorePrivateConfig,
  applySchema,
  productPageUrl,
} from '@elisym/askr';
import Decimal from 'decimal.js-light';
import { stripInvisible } from '../fence';

export const AVAILABILITY = ['in_stock', 'pre_order', 'sold_out'] as const;
export type Availability = (typeof AVAILABILITY)[number];

/** In stock: on sale and, when it has variants, at least one available. */
export function availabilityOf(item: CatalogItem): Availability {
  if (item.visibility === 'sold-out') {
    return 'sold_out';
  }
  if (item.visibility === 'pre-order') {
    return 'pre_order';
  }
  if (item.variants.length > 0 && !item.variants.some((variant) => variant.available)) {
    return 'sold_out';
  }
  return 'in_stock';
}

/** Non-reserved attributes, the first `limit` of them. */
export function topAttrs(item: CatalogItem, limit: number): { name: string; value: string }[] {
  return item.attrs.filter((attr) => !RESERVED_ATTRS.includes(attr.name)).slice(0, limit);
}

const TOKEN_RE = /[\p{L}\p{N}]+/gu;

export function tokenize(text: string): string[] {
  // Catalog text and queries are normalized alike: an invisible soft hyphen never splits a term.
  return (stripInvisible(text.normalize('NFKC')).toLowerCase().match(TOKEN_RE) ?? []).filter(
    (token) => token.length > 1,
  );
}

/** What a catalog knows beyond its events: the store's field schema and storefront (4.2, 2.3). */
export interface StoreCatalogOptions {
  /** The effective field schema; readers map ids to labels and gate strict fields with it. */
  schema?: EffectiveFieldSchema;
  /** `https://askr.elisym.network/s/<slug>` when the storefront is live. */
  storefrontBase?: string;
}

/**
 * One field as a line for the model: labels, never ids; a partial list says so (4.3).
 * `unknown` and `none` are written out, so a missing value never reads as "no".
 */
export function fieldValueText(reading: FieldReading): string {
  if (reading.state === 'unknown') {
    return 'unknown';
  }
  if (reading.state === 'none') {
    return 'none';
  }
  const unit = reading.unit === undefined ? '' : ` ${reading.unit}`;
  const listed = `${reading.labels.join(', ')}${unit}`;
  return reading.complete ? listed : `${listed}; others not specified`;
}

/** Display order of fields on a line: `onCard` first, strict first among them (4.4). */
function fieldRank(reading: FieldReading, onCard: boolean): number {
  return (onCard ? 0 : 2) + (reading.strict ? 0 : 1);
}

interface IndexedItem {
  item: CatalogItem;
  terms: Map<string, number>;
  length: number;
}

const BM25_K1 = 1.2;
const BM25_B = 0.75;

/**
 * One store's catalog as the agent sees it: products in the store's currency
 * only (5.3), its policies, its config. Read-only; rebuilt when the relay data
 * changes.
 */
export class StoreCatalog {
  readonly items: ReadonlyMap<string, CatalogItem>;
  readonly policies: readonly Policy[];
  /** Listings dropped for another currency: the admin flags them (5.3). */
  readonly otherCurrency: readonly string[];
  private readonly indexed: IndexedItem[];
  private readonly documentFrequency = new Map<string, number>();
  private readonly averageLength: number;
  private readonly views = new Map<string, SchemaView>();
  readonly schema: EffectiveFieldSchema | undefined;
  readonly storefrontBase: string | undefined;

  constructor(
    readonly config: StoreConfig,
    readonly privateConfig: StorePrivateConfig | undefined,
    items: readonly CatalogItem[],
    policies: readonly Policy[],
    options: StoreCatalogOptions = {},
  ) {
    // An empty schema is no schema: the store reads exactly as before (N13).
    this.schema =
      options.schema !== undefined && options.schema.fields.length > 0 ? options.schema : undefined;
    this.storefrontBase = options.storefrontBase?.replace(/\/+$/, '');
    const byD = new Map<string, CatalogItem>();
    const otherCurrency: string[] = [];
    for (const item of items) {
      if (item.price.currency !== config.currency) {
        otherCurrency.push(item.d);
        continue;
      }
      byD.set(item.d, item);
    }
    this.items = byD;
    this.otherCurrency = otherCurrency;
    this.policies = policies;
    for (const item of byD.values()) {
      this.views.set(item.d, this.readItem(item));
    }
    this.indexed = [...byD.values()].map((item) => {
      const view = this.viewOf(item);
      const tokens = tokenize(
        [
          item.title,
          item.summary ?? '',
          item.description,
          item.topics.join(' '),
          // Labels, never ids: visitors search for "milk", not "dairy-1" (4.2).
          view.fields
            .filter((reading) => reading.state === 'values')
            .map((reading) => `${reading.label} ${reading.labels.join(' ')}`)
            .join(' '),
          view.freeAttrs
            .filter((attr) => !RESERVED_ATTRS.includes(attr.name))
            .map((attr) => `${attr.name} ${attr.value}`)
            .join(' '),
          item.options.map((option) => `${option.name} ${option.values.join(' ')}`).join(' '),
        ].join(' '),
      );
      const terms = new Map<string, number>();
      for (const token of tokens) {
        terms.set(token, (terms.get(token) ?? 0) + 1);
      }
      for (const term of terms.keys()) {
        this.documentFrequency.set(term, (this.documentFrequency.get(term) ?? 0) + 1);
      }
      return { item, terms, length: tokens.length };
    });
    const totalLength = this.indexed.reduce((sum, entry) => sum + entry.length, 0);
    this.averageLength = this.indexed.length > 0 ? totalLength / this.indexed.length : 0;
  }

  /** BM25 score of each item for `query`; items with no matching term score 0. */
  scores(query: string): Map<string, number> {
    const queryTerms = [...new Set(tokenize(query))];
    const documents = this.indexed.length;
    const result = new Map<string, number>();
    for (const entry of this.indexed) {
      let score = 0;
      for (const term of queryTerms) {
        const frequency = entry.terms.get(term) ?? 0;
        if (frequency === 0) {
          continue;
        }
        const containing = this.documentFrequency.get(term) ?? 0;
        const idf = Math.log(1 + (documents - containing + 0.5) / (containing + 0.5));
        const norm =
          frequency +
          BM25_K1 * (1 - BM25_B + (BM25_B * entry.length) / Math.max(this.averageLength, 1));
        score += (idf * frequency * (BM25_K1 + 1)) / norm;
      }
      result.set(entry.item.d, score);
    }
    return result;
  }

  /** An item's attrs read through the store's schema (4.2). */
  viewOf(item: CatalogItem): SchemaView {
    return this.views.get(item.d) ?? this.readItem(item);
  }

  /** Without a schema a store reads exactly as before: no fields, `item.attrs` (N13). */
  private readItem(item: CatalogItem): SchemaView {
    return this.schema === undefined
      ? { fields: [], freeAttrs: item.attrs }
      : applySchema(item, this.schema);
  }

  /** Whether the store declares any strict field (4.3). */
  hasStrictFields(): boolean {
    return this.schema?.fields.some((field) => field.strict) ?? false;
  }

  /**
   * The first `limit` attributes of an item as `name: value` pairs for the model: schema
   * fields with data (`onCard` first, strict first among them, labels not ids), then free
   * attrs. `strict: false` leaves strict fields out for lines that list them on their own.
   */
  attrLines(
    item: CatalogItem,
    limit: number,
    options: { strict?: boolean } = {},
  ): { name: string; value: string }[] {
    const withStrict = options.strict ?? true;
    const view = this.viewOf(item);
    const onCard = new Set(
      (this.schema?.fields ?? []).filter((field) => field.onCard).map((field) => field.name),
    );
    const fields = view.fields
      .map((reading, index) => ({ reading, index }))
      .filter(({ reading }) => reading.state !== 'unknown' && (withStrict || !reading.strict))
      .sort(
        (left, right) =>
          fieldRank(left.reading, onCard.has(left.reading.name)) -
            fieldRank(right.reading, onCard.has(right.reading.name)) || left.index - right.index,
      )
      .map(({ reading }) => ({ name: reading.label, value: fieldValueText(reading) }));
    const free = view.freeAttrs.filter((attr) => !RESERVED_ATTRS.includes(attr.name));
    return [...fields, ...free].slice(0, limit);
  }

  /** The product page link: the store's own origins (K12), else the hosted storefront (2.3). */
  pageUrl(item: CatalogItem): string | undefined {
    return productPageUrl(item, {
      origins: [...this.config.origins, ...this.config.linkOrigins],
      ...(this.storefrontBase === undefined ? {} : { storefrontBase: this.storefrontBase }),
    });
  }

  /** Item whose page is `url` (to resolve "this one" from the visitor's page, 4.2). */
  itemForPage(url: string | undefined): CatalogItem | undefined {
    if (url === undefined) {
      return undefined;
    }
    let target: string;
    try {
      const parsed = new URL(url);
      target = `${parsed.origin}${parsed.pathname.replace(/\/$/, '')}`;
    } catch {
      return undefined;
    }
    const onStorefront = this.storefrontItem(target);
    if (onStorefront !== undefined) {
      return onStorefront;
    }
    for (const item of this.items.values()) {
      const page = this.pageUrl(item);
      if (page === undefined) {
        continue;
      }
      const parsedPage = new URL(page);
      if (`${parsedPage.origin}${parsedPage.pathname.replace(/\/$/, '')}` === target) {
        return item;
      }
    }
    return undefined;
  }

  /** The item of a storefront product URL (`<base>/p/<encoded d>`), even when it also has its own page. */
  private storefrontItem(target: string): CatalogItem | undefined {
    if (this.storefrontBase === undefined) {
      return undefined;
    }
    let base: string;
    try {
      const parsed = new URL(this.storefrontBase);
      base = `${parsed.origin}${parsed.pathname.replace(/\/$/, '')}/p/`;
    } catch {
      return undefined;
    }
    if (!target.startsWith(base)) {
      return undefined;
    }
    const segment = target.slice(base.length);
    if (segment.length === 0 || segment.includes('/')) {
      return undefined;
    }
    try {
      return this.items.get(decodeURIComponent(segment));
    } catch {
      return undefined;
    }
  }
}

/** Compare listing prices exactly; subscriptions only with the same frequency (5.2). */
export function priceOf(item: CatalogItem): Decimal {
  return new Decimal(item.price.amount);
}
