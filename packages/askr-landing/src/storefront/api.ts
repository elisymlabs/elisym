import {
  ASKR_API_BASE,
  type CatalogOption,
  type CatalogVariant,
  type FieldDefinition,
  type FieldReading,
} from '@elisym/askr';

/** Where the storefront is: `/s/<slug>` or `/s/<slug>/p/<encoded d>` (2.1, m2). */
export type Route =
  | { kind: 'catalog'; slug: string }
  | { kind: 'product'; slug: string; d: string }
  | { kind: 'none' };

const SLUG_RE = /^[a-z0-9-]{1,64}$/;

export function routeOf(pathname: string): Route {
  const [, first, slug, third, encoded, ...rest] = pathname.replace(/\/+$/, '').split('/');
  if (first !== 's' || slug === undefined || !SLUG_RE.test(slug)) {
    return { kind: 'none' };
  }
  if (third === undefined) {
    return { kind: 'catalog', slug };
  }
  if (third !== 'p' || encoded === undefined || encoded === '' || rest.length > 0) {
    return { kind: 'none' };
  }
  try {
    return { kind: 'product', slug, d: decodeURIComponent(encoded) };
  } catch {
    return { kind: 'none' };
  }
}

/**
 * A `d` of `.` or `..` is a dot segment in a path (`/s/x/p/..` is `/s/x`; `%2E` is a dot too), so
 * such a product has no page of its own to link to (2.2).
 */
const DOT_SEGMENT_RE = /^\.\.?$/;

/** A product's page on the storefront, or none for a `d` no path can carry. */
export function productPath(slug: string, d: string): string | undefined {
  return DOT_SEGMENT_RE.test(d) ? undefined : `/s/${slug}/p/${encodeURIComponent(d)}`;
}

export interface StoreHeader {
  name: string;
  language: string;
  languages: string[];
  lang: string;
  currency: string;
  handoff: 'link' | 'cart' | 'list';
  strictNote: string | null;
  listTotal: boolean;
  logo: string | null;
  branding: boolean;
  owner: string;
  assistant: string;
}

export interface Price {
  amount: string;
  currency: string;
  frequency?: string;
  from?: true;
}

export interface Card {
  d: string;
  title: string;
  summary: string;
  image?: string;
  price: Price;
  visibility: 'on-sale' | 'pre-order' | 'sold-out';
  topics: string[];
  fields: FieldReading[];
}

export interface CatalogPage {
  store: StoreHeader;
  schema: { fields: FieldDefinition[] };
  total: number;
  items: Card[];
  cursor: string | null;
}

export interface Product {
  d: string;
  title: string;
  summary?: string;
  description: string;
  images: string[];
  price: Price;
  visibility: Card['visibility'];
  topics: string[];
  options: CatalogOption[];
  variants: CatalogVariant[];
  fields: FieldReading[];
  page?: string;
  links: string[];
  truncated?: true;
}

/** What a storefront answer said (2.5): a page, a moved slug, a reason it is down, or nothing. */
export type Answer<T> =
  | { kind: 'ok'; body: T }
  | { kind: 'moved'; to: string }
  | { kind: 'unavailable'; reason: string }
  | { kind: 'missing' }
  | { kind: 'error' };

async function get<T>(path: string, fetcher: typeof fetch): Promise<Answer<T>> {
  let response: Response;
  try {
    response = await fetcher(`${ASKR_API_BASE}${path}`, { credentials: 'omit' });
  } catch {
    return { kind: 'error' };
  }
  // A server without the storefront yet answers 404: "not available yet" (m4).
  if (response.status === 404) {
    return { kind: 'missing' };
  }
  let body: T;
  try {
    body = await response.json();
  } catch {
    return { kind: 'error' };
  }
  const record = typeof body === 'object' && body !== null ? body : {};
  const moved: unknown = Reflect.get(record, 'moved');
  if (typeof moved === 'string' && SLUG_RE.test(moved)) {
    return { kind: 'moved', to: moved };
  }
  if (Reflect.get(record, 'unavailable') === true) {
    const reason: unknown = Reflect.get(record, 'reason');
    return { kind: 'unavailable', reason: typeof reason === 'string' ? reason : 'inactive' };
  }
  return response.ok ? { kind: 'ok', body } : { kind: 'error' };
}

export function fetchPage(
  slug: string,
  lang: string | undefined,
  cursor: string | undefined,
  fetcher: typeof fetch = fetch,
): Promise<Answer<CatalogPage>> {
  const query = new URLSearchParams();
  if (lang !== undefined) {
    query.set('lang', lang);
  }
  if (cursor !== undefined) {
    query.set('cursor', cursor);
  }
  const search = query.toString();
  return get<CatalogPage>(`/v1/storefront/${slug}${search === '' ? '' : `?${search}`}`, fetcher);
}

export function fetchProduct(
  slug: string,
  d: string,
  lang: string | undefined,
  fetcher: typeof fetch = fetch,
): Promise<Answer<{ store: StoreHeader; product: Product }>> {
  const search = lang === undefined ? '' : `?lang=${encodeURIComponent(lang)}`;
  return get(`/v1/storefront/${slug}/p/${encodeURIComponent(d)}${search}`, fetcher);
}

/** The reasons "Report this page" offers (2.6); their words are in `strings.ts`. */
export const REPORT_REASONS = ['scam', 'impersonation', 'illegal', 'adult', 'other'] as const;

export type ReportReason = (typeof REPORT_REASONS)[number];

/** "Report this page" (2.6): a reason only, nothing else is sent. */
export async function report(
  slug: string,
  reason: ReportReason,
  fetcher: typeof fetch = fetch,
): Promise<boolean> {
  try {
    const response = await fetcher(`${ASKR_API_BASE}/v1/storefront/${slug}/report`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason }),
      credentials: 'omit',
    });
    return response.ok;
  } catch {
    return false;
  }
}
