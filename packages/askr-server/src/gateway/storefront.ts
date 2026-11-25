import { createHmac } from 'node:crypto';
import {
  type CatalogItem,
  type FieldDefinition,
  type FieldReading,
  STOREFRONT_ORIGIN,
} from '@elisym/askr';
import type { StoreCatalog } from '@elisym/askr-agent';
import * as z from 'zod';
import type { SlugLookup } from '../state/storefront';
import type { StoreRecord } from '../state/types';
import {
  DESCRIPTION_TRANSLATED_CHARS,
  contentHash,
  fieldStrings,
  itemStrings,
} from '../translations/strings';
import type { StoreSide } from '../worker/catalog-loader';
import type { GatewayRequest } from './gateway';
import { WindowLimiter, ipKey } from './limits';

/** Items per storefront page and the page's byte cap (2.5). */
export const STOREFRONT_PAGE_ITEMS = 200;
export const STOREFRONT_PAGE_BYTES = 256 * 1024;
/** A product's byte cap; its description is cut to fit (2.5). */
export const STOREFRONT_PRODUCT_BYTES = 128 * 1024;
const CARD_SUMMARY_CHARS = 300;
const MAX_PRODUCT_LINKS = 5;
const REQUESTS_PER_IP_PER_MINUTE = 120;
const REPORTS_PER_IP_PER_HOUR = 5;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const MAX_AGE_SECS = 60;
/** How long a browser may reuse the answer to a preflight. */
const PREFLIGHT_MAX_AGE_SECS = 600;
const MAX_BODY_BYTES = 1024;
const SLUG_PATH_RE = /^\/v1\/storefront\/([a-z0-9-]{1,64})(?:\/(p\/[^/]+|report))?$/;

export const REPORT_REASONS = ['scam', 'illegal', 'impersonation', 'adult', 'other'] as const;
const ReportSchema = z.object({ reason: z.enum(REPORT_REASONS) });

export interface StorefrontApiDeps {
  lookupSlug: (slug: string, now: number) => Promise<SlugLookup | undefined>;
  store: (owner: string) => Promise<StoreRecord | undefined>;
  catalogFor: (owner: string) => StoreCatalog | undefined;
  sideFor: (owner: string) => StoreSide | undefined;
  isUnservable: (owner: string) => boolean;
  report: (owner: string, reason: string, ipHash: string, now: number) => Promise<void>;
  /** The translated storefront languages a store may show: its config's, capped by its plan (7). */
  languagesFor?: (owner: string) => Promise<string[]>;
  /** Translations of content hashes in a language, the merchant's first (7). */
  lookup?: (owner: string, lang: string, hashes: readonly string[]) => Promise<Map<string, string>>;
  /** The URL of one of the store's media files (the logo, 5.6). */
  mediaUrl?: (owner: string, sha256: string) => Promise<string | undefined>;
  /** Keys the reporter's IP hash. */
  secretKey: Uint8Array;
  now?: () => number;
}

const CORS = {
  'access-control-allow-origin': STOREFRONT_ORIGIN,
  vary: 'origin',
};

/**
 * The answer to the browser's preflight: the SPA posts its report as JSON, so the browser
 * asks first. Only the storefront origin, only the route's own method.
 */
function preflight(method: 'GET' | 'POST'): Response {
  return new Response(null, {
    status: 204,
    headers: {
      ...CORS,
      'access-control-allow-methods': method,
      'access-control-allow-headers': 'content-type',
      'access-control-max-age': String(PREFLIGHT_MAX_AGE_SECS),
    },
  });
}

/** A catalog's items in cursor order: sorted once per loaded catalog, which never changes. */
const SORTED = new WeakMap<StoreCatalog, CatalogItem[]>();

function sortedItems(catalog: StoreCatalog): CatalogItem[] {
  const known = SORTED.get(catalog);
  if (known !== undefined) {
    return known;
  }
  const sorted = [...catalog.items.values()].sort(byD);
  SORTED.set(catalog, sorted);
  return sorted;
}

function json(body: unknown, status: number, cache = false): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'cache-control': cache ? `public, max-age=${MAX_AGE_SECS}` : 'no-store',
      'x-content-type-options': 'nosniff',
      ...CORS,
    },
  });
}

/** At most `max` code points, never half a surrogate pair. */
function cut(text: string, max: number): string {
  const points = [...text];
  return points.length <= max ? text : points.slice(0, max).join('');
}

/** Character order of `d`, the cursor's order. */
function byD(left: CatalogItem, right: CatalogItem): number {
  if (left.d === right.d) {
    return 0;
  }
  return left.d < right.d ? -1 : 1;
}

function bytesOf(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/**
 * The fields a card carries (2.2): every strict one, unknown written out, and the `onCard` and
 * `facet` ones with data (the storefront filters on facets).
 */
function cardFields(catalog: StoreCatalog, item: CatalogItem): FieldReading[] {
  const shown = new Set(
    (catalog.schema?.fields ?? [])
      .filter((field) => field.onCard || field.facet)
      .map((field) => field.name),
  );
  return catalog
    .viewOf(item)
    .fields.filter(
      (reading) => reading.strict || (shown.has(reading.name) && reading.state !== 'unknown'),
    );
}

function priceOf(item: CatalogItem) {
  return {
    amount: item.price.amount,
    currency: item.price.currency,
    ...(item.price.frequency === undefined ? {} : { frequency: item.price.frequency }),
    ...(item.priceFrom ? { from: true } : {}),
  };
}

/** A text as the visitor's language has it, or as written (7). */
type Translate = (text: string) => string;
const AS_WRITTEN: Translate = (text) => text;

/** A field reading with its labels in the visitor's language (7); ids and units never change. */
function translatedReading(reading: FieldReading, translate: Translate): FieldReading {
  return {
    ...reading,
    label: translate(reading.label),
    labels:
      reading.type === 'enum' || reading.type === 'multi-enum'
        ? reading.labels.map(translate)
        : reading.labels,
  };
}

/** The summary a card shows: the item's own, else the start of its description (7). */
function cardSummary(item: CatalogItem, translate: Translate): string {
  if (item.summary !== undefined) {
    return cut(translate(item.summary), CARD_SUMMARY_CHARS);
  }
  return cut(translate(cut(item.description, DESCRIPTION_TRANSLATED_CHARS)), CARD_SUMMARY_CHARS);
}

function card(catalog: StoreCatalog, item: CatalogItem, translate: Translate = AS_WRITTEN) {
  const [image] = item.images;
  return {
    d: item.d,
    title: translate(item.title),
    summary: cardSummary(item, translate),
    ...(image === undefined ? {} : { image }),
    price: priceOf(item),
    visibility: item.visibility,
    topics: item.topics.map(translate),
    fields: cardFields(catalog, item).map((reading) => translatedReading(reading, translate)),
  };
}

/** The schema with its labels in the visitor's language (7). */
function translatedSchema(fields: readonly FieldDefinition[], translate: Translate) {
  return fields.map((field) => ({
    ...field,
    label: translate(field.label),
    values: field.values.map((value) => ({ ...value, label: translate(value.label) })),
  }));
}

/** The store header every storefront answer starts with (2.2). */
function header(
  record: StoreRecord,
  catalog: StoreCatalog,
  logo: string | undefined,
  languages: readonly string[],
  lang: string,
) {
  const { config } = catalog;
  const storefront = config.storefront;
  return {
    name: config.name,
    language: config.language,
    /** The catalog's language, then the translated ones the plan allows (7). */
    languages: [config.language, ...languages],
    /** The language this answer is in: the asked one when it is translated, else the catalog's. */
    lang,
    currency: config.currency,
    handoff: storefront?.handoff ?? 'link',
    strictNote: storefront?.strictNote ?? null,
    listTotal: storefront?.listTotal ?? true,
    logo: logo ?? null,
    branding: record.tier?.branding ?? true,
    owner: record.owner,
    assistant: config.assistant,
  };
}

/** A product's own page (2.2): every field with data and every strict one, cut to its byte cap. */
function product(catalog: StoreCatalog, item: CatalogItem, translate: Translate = AS_WRITTEN) {
  const fields = catalog
    .viewOf(item)
    .fields.filter((reading) => reading.strict || reading.state !== 'unknown')
    .map((reading) => translatedReading(reading, translate));
  const ownPage = catalog.pageUrl(item);
  // The first 4 KiB of a description is translated; the rest stays as written (7).
  const head = cut(item.description, DESCRIPTION_TRANSLATED_CHARS);
  const description = `${translate(head)}${item.description.slice(head.length)}`;
  const body = {
    d: item.d,
    title: translate(item.title),
    ...(item.summary === undefined ? {} : { summary: translate(item.summary) }),
    description: '',
    images: item.images,
    price: priceOf(item),
    visibility: item.visibility,
    topics: item.topics.map(translate),
    options: item.options,
    variants: item.variants,
    fields,
    // The merchant's own page, never the storefront itself; other links show their host (2.2).
    ...(ownPage === undefined || ownPage.startsWith(`${STOREFRONT_ORIGIN}/`)
      ? {}
      : { page: ownPage }),
    links: item.links.slice(0, MAX_PRODUCT_LINKS),
    attrs: catalog.viewOf(item).freeAttrs,
  };
  // Room for the description, the `truncated` flag a cut adds counted in.
  const room = STOREFRONT_PRODUCT_BYTES - bytesOf({ ...body, truncated: true });
  if (room <= 2) {
    return { ...body, truncated: description.length > 0 };
  }
  // The longest prefix of the description whose JSON fits the room left.
  const points = [...description];
  let low = 0;
  let high = points.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (bytesOf(points.slice(0, middle).join('')) <= room) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return {
    ...body,
    description: points.slice(0, low).join(''),
    ...(low < points.length ? { truncated: true } : {}),
  };
}

/**
 * The public storefront API (2.5): a store's catalog page by slug, one product, and "Report this
 * page". Read from the worker's cached catalog, no LLM work; readable only by the storefront
 * origin; rate-limited per IP. Undefined for other paths.
 */
export function createStorefrontApi(
  deps: StorefrontApiDeps,
): (input: GatewayRequest) => Promise<Response | undefined> {
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const requestsPerIp = new WindowLimiter(REQUESTS_PER_IP_PER_MINUTE, MINUTE_MS);
  const reportsPerIp = new WindowLimiter(REPORTS_PER_IP_PER_HOUR, HOUR_MS);

  /** The live store behind a slug, or the answer that says why there is none. */
  const resolve = async (
    slug: string,
  ): Promise<{ record: StoreRecord; catalog: StoreCatalog } | Response> => {
    const found = await deps.lookupSlug(slug, now());
    if (found === undefined) {
      return json({ error: 'not_found' }, 404, true);
    }
    if (found.state === 'moved') {
      return json({ moved: found.to }, 200, true);
    }
    if (found.takenDown) {
      return json({ unavailable: true, reason: 'taken_down' }, 410, true);
    }
    const record = await deps.store(found.owner);
    if (record === undefined || record.status !== 'active' || record.tier === undefined) {
      return json({ unavailable: true, reason: 'inactive' }, 410, true);
    }
    const catalog = deps.catalogFor(found.owner);
    if (catalog === undefined) {
      return deps.isUnservable(found.owner)
        ? json({ unavailable: true, reason: 'inactive' }, 410, true)
        : json({ error: 'not_ready' }, 503);
    }
    if (catalog.config.storefront === undefined) {
      return json({ unavailable: true, reason: 'disabled' }, 410, true);
    }
    return { record, catalog };
  };

  /** The logo's media URL, when the config names one (5.6). */
  const logoOf = async (record: StoreRecord, catalog: StoreCatalog) => {
    const sha256 = catalog.config.storefront?.logo;
    return sha256 === undefined ? undefined : deps.mediaUrl?.(record.owner, sha256);
  };

  /** The translator for `lang` over `texts`: only a language the store has, else as written (7). */
  const translatorFor = async (
    owner: string,
    lang: string | null,
    languages: readonly string[],
    texts: readonly string[],
  ): Promise<Translate> => {
    if (lang === null || !languages.includes(lang) || deps.lookup === undefined) {
      return AS_WRITTEN;
    }
    const hashes = [...new Set(texts.map((text) => contentHash(text.trim())))];
    const found = await deps.lookup(owner, lang, hashes);
    return (text) => found.get(contentHash(text.trim())) ?? text;
  };

  const page = async (
    record: StoreRecord,
    catalog: StoreCatalog,
    url: URL,
    logo: string | undefined,
    languages: readonly string[],
  ): Promise<Response> => {
    const cursor = url.searchParams.get('cursor') ?? '';
    const sorted = sortedItems(catalog);
    const after = sorted.filter((item) => item.d > cursor);
    const schemaFields = deps.sideFor(record.owner)?.schema.schema.fields ?? [];
    const candidates = after.slice(0, STOREFRONT_PAGE_ITEMS);
    const asked = url.searchParams.get('lang');
    const translate = await translatorFor(record.owner, asked, languages, [
      ...candidates.flatMap(itemStrings),
      ...schemaFields.flatMap(fieldStrings),
    ]);
    const lang = translate === AS_WRITTEN || asked === null ? catalog.config.language : asked;
    const top = {
      store: header(record, catalog, logo, languages, lang),
      schema: { fields: translatedSchema(schemaFields, translate) },
      total: sorted.length,
    };
    let room = STOREFRONT_PAGE_BYTES - bytesOf(top) - 64;
    const items: ReturnType<typeof card>[] = [];
    for (const item of candidates) {
      const entry = card(catalog, item, translate);
      const size = bytesOf(entry) + 1;
      if (size > room && items.length > 0) {
        break;
      }
      items.push(entry);
      room -= size;
    }
    const last = items.at(-1);
    const more = last !== undefined && after.length > items.length;
    return json({ ...top, items, cursor: more ? last.d : null }, 200, true);
  };

  return async ({ request, clientAddress }) => {
    const url = new URL(request.url);
    const match = SLUG_PATH_RE.exec(url.pathname);
    if (match === null) {
      return undefined;
    }
    const [, slug = '', rest] = match;
    const method = request.method;
    const isReport = rest === 'report';
    if (method === 'OPTIONS') {
      return preflight(isReport ? 'POST' : 'GET');
    }
    if (isReport ? method !== 'POST' : method !== 'GET') {
      return json({ error: 'not_found' }, 404);
    }
    if (!requestsPerIp.hit(ipKey(clientAddress), now() * 1000)) {
      return json({ error: 'rate_limited' }, 429);
    }
    const resolved = await resolve(slug);
    if (resolved instanceof Response) {
      return resolved;
    }
    const { record, catalog } = resolved;
    if (isReport) {
      const text = await request.text();
      let parsed: unknown;
      try {
        parsed = text.length > MAX_BODY_BYTES ? undefined : JSON.parse(text);
      } catch {
        parsed = undefined;
      }
      const report = ReportSchema.safeParse(parsed);
      if (!report.success) {
        return json({ error: 'bad_request' }, 400);
      }
      if (!reportsPerIp.hit(ipKey(clientAddress), now() * 1000)) {
        return json({ error: 'rate_limited' }, 429);
      }
      const ipHash = createHmac('sha256', deps.secretKey)
        .update(`askr-report:${ipKey(clientAddress)}`)
        .digest('hex')
        .slice(0, 32);
      await deps.report(record.owner, report.data.reason, ipHash, now());
      return new Response(null, { status: 204, headers: CORS });
    }
    const logo = await logoOf(record, catalog);
    const languages = (await deps.languagesFor?.(record.owner)) ?? [];
    if (rest === undefined) {
      return page(record, catalog, url, logo, languages);
    }
    let d: string;
    try {
      d = decodeURIComponent(rest.slice('p/'.length));
    } catch {
      return json({ error: 'not_found' }, 404, true);
    }
    const item = catalog.items.get(d);
    if (item === undefined) {
      return json({ error: 'not_found' }, 404, true);
    }
    const asked = url.searchParams.get('lang');
    const translate = await translatorFor(record.owner, asked, languages, [
      ...itemStrings(item),
      ...(catalog.schema?.fields ?? []).flatMap(fieldStrings),
    ]);
    const lang = translate === AS_WRITTEN || asked === null ? catalog.config.language : asked;
    return json(
      {
        store: header(record, catalog, logo, languages, lang),
        product: product(catalog, item, translate),
      },
      200,
      true,
    );
  };
}
