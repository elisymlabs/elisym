import type { DraftItem, FieldDefinition, FieldSchemaInput, ImportAction } from '@elisym/askr';
import type { AdminApi } from './api';

/** The storefront's state (2.4, 3): its slug and page, a takedown, held slugs, proven sites. */
export interface StorefrontView {
  slug: string | null;
  url: string | null;
  takenDown: boolean;
  held: { slug: string; releasedAt: number; quarantinedUntil: number | null }[];
  verifiedOrigins: string[];
}

/** The effective schema as the server applies it (4.1). */
export interface SchemaView {
  schema: { fields: FieldDefinition[] };
  hash: string;
  stickyStrictNames: string[];
  undefinedStrict: string[];
}

export interface QrCode {
  id: string;
  label: string;
  createdAt: number;
  archivedAt: number | null;
  opens: number;
  conversations: number;
  /** The printed link: `<server>/q/<id>`. */
  url: string;
}

export interface QrCodesView {
  max: number;
  codes: QrCode[];
}

export interface MediaEntry {
  sha256: string;
  bytes: number;
  width: number;
  height: number;
  createdAt: number;
  url: string;
}

export interface MediaView {
  media: MediaEntry[];
  used: number;
  max: number;
}

export interface UploadResult {
  id: string;
  size: number;
  type: string;
}

/** A draft row as the import runner leaves it (5.3, 5.5). */
export interface DraftRow {
  item: DraftItem;
  /** Strict values that come ticked, by field name: only an Askr CSV's, as written. */
  accepted: Record<string, string[]>;
  source?: string;
}

/**
 * What Apply does with one draft row (5.4). `manual`: the product an earlier Apply of this import
 * wrote for the row when it was made new by hand, listed now; made new by hand again, the row
 * updates it, and no other row is paired with it by title.
 */
export type ImportPlanRow = ImportAction & { manual?: string };

export interface ImportView {
  id: string;
  status: 'queued' | 'running' | 'ready' | 'failed' | 'applied' | 'discarded' | 'expired';
  error: string | null;
  cost: string;
  expiresAt: number;
  /** Imports ahead of this one in the queue. */
  ahead: number;
  /**
   * How the last Apply of a `ready` import stands: its sync still publishing, or ended without
   * publishing everything (apply again). Null before any Apply and on an import not `ready`.
   */
  lastApply: 'running' | 'failed' | null;
  draft: {
    rows: DraftRow[];
    dropped: number;
    files: { index: number; units: number; images: number; error?: string }[];
  } | null;
  plan: ImportPlanRow[];
}

/** One row of Apply (5.4): skipped, matched by hand, and the merchant's strict choices. */
export interface ApplyRow {
  index: number;
  skip?: boolean;
  /** The existing product to update; null: always new. */
  match?: string | null;
  decisions?: {
    strictValues?: Record<string, string[]>;
    complete?: string[];
    conflicts?: Record<string, 'keep' | 'draft'>;
  };
}

export interface TranslationString {
  hash: string;
  text: string;
  machine?: string;
  /** The machine's answer changed a number, so `machine` is the source text kept (7). */
  keptSource?: true;
  override?: string;
}

/** The storefront calls of the admin API (`packages/askr-server/src/admin/api.ts`). */
export const storefrontApi = (api: AdminApi) => ({
  view: () => api.call<StorefrontView>('GET', '/v1/admin/storefront'),
  setSlug: (slug: string) => api.call<StorefrontView>('PUT', '/v1/admin/storefront/slug', { slug }),
  releaseSlug: () => api.call<StorefrontView>('DELETE', '/v1/admin/storefront/slug'),
  verifySite: (origin: string) =>
    api.call<StorefrontView>('POST', '/v1/admin/storefront/verify-site', { origin }),
  schema: () => api.call<SchemaView>('GET', '/v1/admin/schema'),
  publishSchema: (schema: FieldSchemaInput, unstrict: string[]) =>
    api.call<{ id: string }>('PUT', '/v1/admin/schema', { schema, unstrict }),
  unstrict: (names: string[]) =>
    api.call<{ removed: string[] }>('POST', '/v1/admin/schema/unstrict', { names }),
  qrCodes: () => api.call<QrCodesView>('GET', '/v1/admin/qr-codes'),
  createQrCode: (label: string) => api.call<QrCodesView>('POST', '/v1/admin/qr-codes', { label }),
  renameQrCode: (id: string, label: string) =>
    api.call<QrCodesView>('PUT', `/v1/admin/qr-codes/${id}`, { label }),
  archiveQrCode: (id: string, archived: boolean) =>
    api.call<QrCodesView>('POST', `/v1/admin/qr-codes/${id}/${archived ? 'archive' : 'restore'}`),
  media: () => api.call<MediaView>('GET', '/v1/admin/media'),
  uploadMedia: (bytes: Uint8Array) =>
    api.upload<MediaView & { entry: MediaEntry }>('/v1/admin/media', bytes),
  deleteMedia: (sha256: string) => api.call<MediaView>('DELETE', `/v1/admin/media/${sha256}`),
  uploadFile: (bytes: Uint8Array) => api.upload<UploadResult>('/v1/admin/uploads', bytes),
  createImport: (uploads: string[]) =>
    api.call<{ id: string }>('POST', '/v1/admin/imports', { uploads }),
  import: (id: string) => api.call<ImportView>('GET', `/v1/admin/imports/${id}`),
  applyImport: (id: string, rows: ApplyRow[], replace: boolean) =>
    api.call<{ started?: boolean; syncId?: string }>('POST', `/v1/admin/imports/${id}/apply`, {
      rows,
      ...(replace ? { replace: true } : {}),
    }),
  discardImport: (id: string) =>
    api.call<{ status: string }>('POST', `/v1/admin/imports/${id}/discard`),
  translations: (lang: string) =>
    api.call<{ lang: string; strings: TranslationString[] }>(
      'GET',
      `/v1/admin/translations/${lang}`,
    ),
  setTranslation: (lang: string, hash: string, text: string | null) =>
    api.call<{ ok: boolean }>('PUT', `/v1/admin/translations/${lang}`, { hash, text }),
});

export type StorefrontApi = ReturnType<typeof storefrontApi>;
