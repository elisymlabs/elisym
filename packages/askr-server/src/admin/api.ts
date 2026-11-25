import {
  ASKR_RELAYS,
  CONNECTOR_PLATFORMS,
  type CatalogItem,
  type CatalogItemInput,
  type CatalogAttr,
  CatalogItemInputSchema,
  DraftItemSchema,
  FieldSchemaInputSchema,
  attrProblems,
  buildFieldSchemaEvent,
  D_TAG_RE,
  KIND_CATALOG_AUTH,
  CONFIG_D_TAG,
  KIND_CONFIG,
  LIMITS,
  PolicyInputSchema,
  SHOPIFY_POLICY_SLUGS,
  type SyncDiff,
  type StoreConfig,
  type SyncRelayClient,
  decryptPrivateConfig,
  type ImportAction,
  LostStrictFieldError,
  manualImportItemD,
  mergeDraftItem,
  parseConfig,
  planImport,
  removePolicy,
  setPolicy,
  syncCatalog,
} from '@elisym/askr';
import type { StoreCatalog } from '@elisym/askr-agent';
import { HEX_PUBKEY_RE, KIND_PRODUCT } from '@elisym/commerce';
import type { NostrEvent } from 'nostr-tools';
import { decode } from 'nostr-tools/nip19';
import { finalizeEvent, verifyEvent } from 'nostr-tools/pure';
import * as z from 'zod';
import { BILLING_OFF, type BillingService } from '../billing/service';
import { type FreeTier, publicBaseOf } from '../config';
import { livePolicies } from '../connectors/policies';
import { type ConnectorService, shopIdentity } from '../connectors/service';
import { SYNC_HOLD_SECS, SYNC_RENEW_MS } from '../constants';
import type { Queryable } from '../db/db';
import type { GatewayRequest } from '../gateway/gateway';
import { BINARY_PATHS } from '../gateway/http';
import { WindowLimiter, ipKey } from '../gateway/limits';
import { type CatalogListings, catalogListings } from '../imports/listings';
import { isPartialDraft } from '../imports/runner';
import type { EncodedMedia, MediaDirectory } from '../media/media';
import { MAX_PENDING_UPLOAD_BYTES, sniffUpload } from '../media/uploads';
import { ParserBusyError } from '../parser/pool';
import type { BlobStore } from '../state/blobs';
import { budgetReached } from '../state/budget';
import type { ImportApplyState, ImportDirectory } from '../state/imports';
import { randomId } from '../state/pg-state';
import { type StorefrontDirectory, storefrontBaseOf } from '../state/storefront';
import { type CatalogSyncEnd, proofOrigins, type StoreDirectory } from '../state/stores';
import type { TranslationDirectory } from '../state/translations';
import type { StoreRecord } from '../state/types';
import { catalogStrings } from '../translations/strings';
import type { StoreSide } from '../worker/catalog-loader';
import { keepRetired, readSchema, schemaDatedAt, schemaFilters } from '../worker/schema';
import { AUTH_WINDOW_SECS, checkNip98 } from './nip98';

export const ADMIN_PREFIX = '/v1/admin/';
const KIND_DELETION = 5;
/** New stores one client address may create per hour (the onboarding needs one). */
const NEW_STORES_PER_IP_PER_HOUR = 5;
const HOUR_MS = 60 * 60 * 1000;
/** Owner key replacements one client address may try per hour (K21): each reads shop sites. */
const RECOVERIES_PER_IP_PER_HOUR = 10;
const MAX_EVENTS_PER_REQUEST = 20;
const MAX_EVENT_BYTES = 64 * 1024;
/**
 * `GET /v1/admin/store/events` answers with at most this much event JSON:
 * well above a store's settings and authorizations, far below what one
 * request may post (20 events of 64 KiB).
 */
export const MAX_READ_BACK_BYTES = 1024 * 1024;
/** A stored event may be dated at most this far ahead (clock skew of the signer). */
const MAX_AHEAD_SECS = 10 * 60;
const POLICY_PATH_RE = /^\/v1\/admin\/policies\/([a-z0-9-]{1,64})$/;
/** The writes refused while the Shopify app's delegate manages a store (askr-shopify 5.3). */
const MANAGED_BY_DELEGATE_ROUTES: ReadonlySet<string> = new Set([
  'POST /v1/admin/store/events',
  'POST /v1/admin/store/assistant/rotate',
  'PUT /v1/admin/connector',
  'DELETE /v1/admin/connector',
  'POST /v1/admin/connector/preview',
  'POST /v1/admin/connector/enable',
  'POST /v1/admin/connector/disable',
  'POST /v1/admin/catalog',
]);

const RecoverRequestSchema = z.object({
  from: z.string().max(100),
  dryRun: z.boolean().optional(),
});

/** A shop's address as the connector compares it (origin and path), https only. */
function httpsShopIdentity(url: string): string | undefined {
  return url.startsWith('https://') ? shopIdentity(url) : undefined;
}

/** An owner key as hex, from hex or an npub; undefined for anything else. */
function ownerKeyOf(value: string): string | undefined {
  const trimmed = value.trim();
  if (HEX_PUBKEY_RE.test(trimmed.toLowerCase())) {
    return trimmed.toLowerCase();
  }
  try {
    const decoded = decode(trimmed);
    return decoded.type === 'npub' ? decoded.data : undefined;
  } catch {
    return undefined;
  }
}

const EventSchema = z.object({
  id: z.string(),
  pubkey: z.string(),
  created_at: z.number().int(),
  kind: z.number().int(),
  tags: z.array(z.array(z.string())),
  content: z.string(),
  sig: z.string(),
});

const EventsRequestSchema = z.object({
  events: z.array(EventSchema).min(1).max(MAX_EVENTS_PER_REQUEST),
});

/** A bound on `hide`; the 8 MB body cap usually ends a long list first. */
const MAX_HIDE = 100_000;

/**
 * `replace` (default): `items` is the whole catalog. `upsert`: `items` are the
 * new and changed products and `hide` the removed ones; every other product
 * stays as it is, so the admin sends only what changed.
 */
const CatalogRequestSchema = z.object({
  items: z.array(z.unknown()),
  dryRun: z.boolean().optional(),
  mode: z.enum(['replace', 'upsert']).optional(),
  hide: z.array(z.string().regex(D_TAG_RE)).max(MAX_HIDE).optional(),
});

/** An item with the server's field names (4.2), or none: a client's own list is never taken. */
function withFieldNames(item: unknown, fieldNames: string[] | undefined): unknown {
  if (typeof item !== 'object' || item === null) {
    return item;
  }
  const record: Record<string, unknown> = { ...item };
  delete record.fieldNames;
  if (fieldNames !== undefined) {
    record.fieldNames = fieldNames;
  }
  return record;
}

/**
 * Every product ID K lists on the relay, hidden ones included (a replace
 * counts hidden products too): a valid `d` whose newest signed version,
 * however dated, is not deleted (NIP-09) at or after it. The admin reads the
 * same IDs (`readCatalog`) and removes the ones its draft does not hold.
 */
async function listedOnRelay(client: SyncRelayClient, key: string): Promise<Set<string>> {
  const events = await client.query(ASKR_RELAYS, {
    kinds: [KIND_PRODUCT, KIND_DELETION],
    authors: [key],
  });
  const genuine = events.filter((event) => event.pubkey === key && verifyEvent(event));
  const newest = new Map<string, number>();
  for (const event of genuine) {
    const d = event.tags.find((tag) => tag[0] === 'd')?.[1];
    if (event.kind === KIND_PRODUCT && d !== undefined && D_TAG_RE.test(d)) {
      newest.set(d, Math.max(newest.get(d) ?? -1, event.created_at));
    }
  }
  const deletedAt = new Map<string, number>();
  const prefix = `${KIND_PRODUCT}:${key}:`;
  for (const event of genuine) {
    if (event.kind !== KIND_DELETION) {
      continue;
    }
    for (const tag of event.tags) {
      if (tag[0] === 'a' && tag[1]?.startsWith(prefix)) {
        const d = tag[1].slice(prefix.length);
        deletedAt.set(d, Math.max(deletedAt.get(d) ?? -1, event.created_at));
      }
    }
  }
  return new Set([...newest].flatMap(([d, at]) => ((deletedAt.get(d) ?? -1) >= at ? [] : [d])));
}

const PolicyRequestSchema = z.object({ title: z.string(), body: z.string() });

/** An address the operator can write to: one @, a dot in the domain, no spaces, at most 254 chars. */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const MAX_EMAIL_LENGTH = 254;
const EmailSchema = z
  .string()
  .trim()
  .max(MAX_EMAIL_LENGTH)
  .regex(EMAIL_RE)
  .transform((email) => email.toLowerCase());
/** `PUT /v1/admin/store/contact`: null clears it. */
const ContactRequestSchema = z.object({ email: EmailSchema.nullable() });
/** `POST /v1/admin/store`: onboarding may give the contact email at once. */
const CreateRequestSchema = z.object({ email: EmailSchema.optional() });
/** Free is chosen here; a paid plan starts a checkout (`POST /v1/admin/billing/checkout`, 6.1). */
const PlanRequestSchema = z.object({ plan: z.literal('free') });

/** What a started catalog sync tells its caller: its id once it started, and how it ended. */
interface SyncHooks {
  /** Runs in the transaction that records the sync as started. */
  started: (syncId: string, tx: Queryable) => Promise<void>;
  ended: (state: 'done' | 'failed') => Promise<void>;
}

/** What `POST /v1/admin/store/plan` did, beside the view it answers with (6.1). */
export type Activation = 'activated' | 'already_active';

const ConnectorRequestSchema = z.object({
  platform: z.enum(CONNECTOR_PLATFORMS),
  url: z.string().url().max(2048),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .optional(),
  importPolicies: z.boolean().optional(),
});

/** The storefront's state and the worker's view of each store's schema (2, 4.1). */
export interface StorefrontAccess {
  directory: StorefrontDirectory;
  /** A loaded store's effective schema and authorized catalog key; undefined until loaded. */
  sideFor: (owner: string) => StoreSide | undefined;
  /** Reload a store: its schema state or slug changed. */
  reloadStore: (owner: string) => void;
  /** A loaded store's catalog: what uses a media file (5.6). */
  catalogFor: (owner: string) => StoreCatalog | undefined;
  media: MediaDirectory;
  /**
   * Re-encode an uploaded image in the parser child (5.6, 5.7); undefined: not an image. Throws
   * `ParserBusyError` when every child is busy and the queue is full (answered 503 `busy`).
   */
  encodeMedia: (bytes: Uint8Array) => Promise<EncodedMedia | undefined>;
  blobs: BlobStore;
  imports: ImportDirectory;
  translations: TranslationDirectory;
}

const PublishSchemaRequestSchema = z.object({
  schema: z.unknown(),
  /** Strict fields the merchant deleted or made plain on purpose (4.5): no longer sticky. */
  unstrict: z.array(z.string().min(1).max(32)).max(LIMITS.MAX_RETIRED_VALUES).optional(),
});

const UnstrictRequestSchema = z.object({
  names: z.array(z.string().min(1).max(32)).min(1).max(LIMITS.MAX_RETIRED_VALUES),
});

const SlugRequestSchema = z.object({ slug: z.string().max(64) });
const VerifySiteRequestSchema = z.object({ origin: z.string().max(2048) });
/** Site proofs one client address, and one store, may ask for per hour (3). */
const SITE_CHECKS_PER_HOUR = 10;
const QR_LABEL_CHARS = 40;
const MEDIA_PATH_RE = /^\/v1\/admin\/media\/([0-9a-f]{64})$/;
const TRANSLATION_PATH_RE = /^\/v1\/admin\/translations\/([a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?)$/;
const OverrideRequestSchema = z.object({
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  text: z.string().min(1).max(LIMITS.DESCRIPTION_CHARS).nullable(),
});
const IMPORT_PATH_RE = /^\/v1\/admin\/imports\/([0-9a-f]{24})(?:\/(apply|discard))?$/;
const ImportRequestSchema = z.object({
  uploads: z
    .array(z.string().regex(/^[0-9a-f]{32}$/))
    .min(1)
    .max(10),
});
const DraftSchema = z.object({
  rows: z.array(
    z.object({
      item: DraftItemSchema,
      accepted: z.record(z.string(), z.array(z.string())),
      source: z.string().optional(),
    }),
  ),
  dropped: z.number(),
  files: z.array(z.unknown()),
});
/** The part of a draft's files Apply reads: why a file was read only in part, if it was. */
const DraftFileErrorsSchema = z.array(z.object({ error: z.string().optional() }));
const ApplyRequestSchema = z.object({
  rows: z
    .array(
      z.object({
        index: z.number().int().min(0),
        skip: z.boolean().optional(),
        /** The existing product to update; null: always a new one. */
        match: z.string().regex(D_TAG_RE).nullable().optional(),
        decisions: z
          .object({
            strictValues: z.record(z.string(), z.array(z.string()).max(40)).optional(),
            complete: z.array(z.string()).max(30).optional(),
            conflicts: z.record(z.string(), z.enum(['keep', 'draft'])).optional(),
          })
          .optional(),
      }),
    )
    .max(20_000),
  replace: z.boolean().optional(),
  dryRun: z.boolean().optional(),
});
/** Images and import files one store may send per hour (5.2, 5.6). */
const FILES_PER_STORE_PER_HOUR = 120;
/** Schema saves one store may make per hour (4.5): each reads the relay and publishes. */
const SCHEMA_SAVES_PER_STORE_PER_HOUR = 60;
const QrLabelSchema = z.object({
  label: z
    .string()
    .trim()
    .min(1)
    .refine((label) => [...label].length <= QR_LABEL_CHARS),
});
const QR_PATH_RE = /^\/v1\/admin\/qr-codes\/([a-z2-7]{8})(?:\/(archive|restore))?$/;
/** QR code stats look back this far (3). */
const QR_STATS_DAYS = 30;
/** Slug claims and changes one client address may make per day (2.4). */
const SLUG_CHANGES_PER_IP_PER_DAY = 10;
const DAY_MS = 24 * HOUR_MS;

/** Routes a store's catalog key K may call as well as its owner O (N11). */
const CATALOG_KEY_ROUTES: readonly string[] = [
  'GET /v1/admin/schema',
  'POST /v1/admin/schema/unstrict',
];

export interface AdminDeps {
  directory: StoreDirectory;
  /** The storefront and schema state; unset: its routes answer `not_found`. */
  storefront?: StorefrontAccess;
  /** The configured public base, e.g. `https://app.askr.elisym.network`: NIP-98 `u` is compared with it (7.3). */
  publicBase: string;
  syncClient: SyncRelayClient;
  /** Called after O-signed events were stored, so an active store's are published at once. */
  storeEventsChanged: () => void;
  connectors: ConnectorService;
  /** ASKR_FREE_TIER: the tier a merchant's explicit Free choice puts a store on, within the caps (6.1). */
  freeTier?: FreeTier;
  /** Paid plans through Stripe; unset (no Stripe secrets): its routes answer `billing_unavailable`. */
  billing?: BillingService;
  now?: () => number;
  /** Publishing pace for catalog syncs; tests raise it. */
  syncPace?: number;
  log?: (message: string) => void;
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * The id each draft row of an import takes when made new by hand (5.4), by row index. A product
 * listed under one is that row's earlier write, never another product.
 */
async function manualIdsOf(importId: string, rows: number): Promise<string[]> {
  const ids: string[] = [];
  for (let index = 0; index < rows; index += 1) {
    ids.push(await manualImportItemD(importId, index));
  }
  return ids;
}

/** The listed products an import plans against: never one a row made new by hand wrote. */
function withoutManual(
  items: CatalogListings['items'],
  manualIds: readonly string[],
): CatalogItem[] {
  const manual = new Set(manualIds);
  return [...items.values()].filter((item) => !manual.has(item.d));
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}

/** Why an event O wants stored is refused, or undefined when it may be stored (7.3). */
function refusal(
  event: NostrEvent,
  store: StoreRecord,
  nextAssistant: string | undefined,
  now: number,
): string | undefined {
  if (Buffer.byteLength(JSON.stringify(event), 'utf8') > MAX_EVENT_BYTES) {
    return 'too_large';
  }
  if (event.pubkey !== store.owner || !verifyEvent(event)) {
    return 'signature';
  }
  if (event.created_at > now + MAX_AHEAD_SECS) {
    return 'future';
  }
  if (event.kind === KIND_CONFIG) {
    const assistant = parseConfig(event)?.assistant;
    return assistant === store.assistant || (assistant !== undefined && assistant === nextAssistant)
      ? undefined
      : 'config_assistant';
  }
  if (event.kind === KIND_CATALOG_AUTH) {
    const key = event.tags.find((tag) => tag[0] === 'd')?.[1];
    return key !== undefined && HEX_PUBKEY_RE.test(key) ? undefined : 'auth_key';
  }
  if (event.kind === KIND_DELETION) {
    const ours = [`${KIND_CONFIG}:${store.owner}:`, `${KIND_CATALOG_AUTH}:${store.owner}:`];
    const addresses = event.tags.filter((tag) => tag[0] === 'a');
    const onlyOurs =
      addresses.length > 0 &&
      event.tags.every((tag) => tag[0] !== 'e') &&
      addresses.every((tag) => ours.some((prefix) => tag[1]?.startsWith(prefix) === true));
    return onlyOurs ? undefined : 'deletion_target';
  }
  return 'kind';
}

/**
 * The admin API (7.3): every call, reads included, carries a NIP-98
 * authorization by O, accepted once within the window; it acts only on O's
 * own store. Catalog and policy writes are signed by the store's server K
 * and only for an `active` store (K19). Returns undefined for other paths.
 */
export function createAdminApi(
  deps: AdminDeps,
): (input: GatewayRequest) => Promise<Response | undefined> {
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  // `https://app.askr.elisym.network/` and without the slash name the same base.
  const publicBase = publicBaseOf(deps.publicBase);
  const log = deps.log ?? (() => undefined);

  /**
   * Run `work` holding the store's catalog sync guard, shared by every
   * instance through the database (7.3, 7.4): one catalog sync or connector
   * preview per store at a time. Undefined when another holds it. `work`
   * gets the guard's holder id and gives the guard up through `release`.
   */
  const withSyncGuard = async (
    owner: string,
    work: (holder: string, release: (ended?: CatalogSyncEnd) => Promise<void>) => Promise<Response>,
  ): Promise<Response | undefined> => {
    const holder = randomId();
    if (!(await deps.directory.claimCatalogSync(owner, holder, now(), SYNC_HOLD_SECS))) {
      return undefined;
    }
    const renewal = setInterval(() => {
      deps.directory.renewCatalogSync(owner, holder, now(), SYNC_HOLD_SECS).then(
        (held) => {
          if (!held) {
            log(`catalog sync guard of ${owner} was lost while its sync ran`);
          }
        },
        (error: unknown) => log(`catalog sync guard renewal failed: ${errorText(error)}`),
      );
    }, SYNC_RENEW_MS);
    let released = false;
    const release = async (ended?: CatalogSyncEnd) => {
      if (released) {
        return;
      }
      released = true;
      clearInterval(renewal);
      await deps.directory.releaseCatalogSync(owner, holder, now(), ended);
    };
    try {
      return await work(holder, release);
    } catch (error) {
      await release();
      throw error;
    }
  };

  /**
   * The newest genuine config `owner` signed: on the relay, or stored here
   * and not published yet.
   */
  const newestConfigOf = async (
    owner: string,
  ): Promise<{ config: StoreConfig; event: NostrEvent } | undefined> => {
    const relayEvents = await deps.syncClient.query(ASKR_RELAYS, {
      kinds: [KIND_CONFIG],
      authors: [owner],
      '#d': [CONFIG_D_TAG],
    });
    const stored = (await deps.directory.storedEvents(owner, MAX_READ_BACK_BYTES)).events;
    let newest: { config: StoreConfig; event: NostrEvent } | undefined;
    for (const event of [...relayEvents, ...stored]) {
      // Dated far ahead, a config would outrank every later one: a thief's trick, never the owner's.
      if (
        event.kind !== KIND_CONFIG ||
        event.pubkey !== owner ||
        event.created_at > now() + MAX_AHEAD_SECS ||
        !verifyEvent(event)
      ) {
        continue;
      }
      const config = parseConfig(event);
      if (
        config !== undefined &&
        (newest === undefined || config.createdAt > newest.config.createdAt)
      ) {
        newest = { config, event };
      }
    }
    return newest;
  };

  const recoveriesPerIp = new WindowLimiter(RECOVERIES_PER_IP_PER_HOUR, HOUR_MS);
  /** Replacements (store and new key) whose site reads run now, on this instance. */
  const proving = new Set<string>();

  /**
   * Replace a store's owner key (K21, 1.6): `owner` is the new key O', which
   * signed the request; `from` a key the store had. One of the sites the store
   * has had long enough, and listed lately (`proofOrigins`), must name O'.
   * `dryRun` checks everything but the site, so the admin can say what stands
   * in the way before the merchant edits their site. No limit per store: its
   * ID is public, and a limit anyone can use up would lock its owner out.
   */
  const recover = async (owner: string, body: string, clientAddress: string): Promise<Response> => {
    const parsed = RecoverRequestSchema.safeParse(parseJson(body));
    const asked = parsed.success ? ownerKeyOf(parsed.data.from) : undefined;
    if (asked === undefined || asked === owner) {
      return json({ error: 'bad_request' }, 400);
    }
    if (!recoveriesPerIp.hit(ipKey(clientAddress), now() * 1000)) {
      return json({ error: 'rate_limited' }, 429);
    }
    // A store that moved on is recovered where it is now: an owner can take it back from a thief.
    const from = (await deps.directory.movedTo(asked)) ?? asked;
    // The store is already on this key: a retry of a move whose answer was lost. Answer it again.
    if (from === owner) {
      const store = await deps.directory.store(owner);
      return store === undefined ? json({ error: 'no_store' }, 404) : json(await view(store), 200);
    }
    if (
      (await deps.directory.statusOf(owner)) !== undefined ||
      (await deps.directory.wasMoved(owner))
    ) {
      return json({ error: 'key_in_use' }, 409);
    }
    if ((await deps.directory.statusOf(from)) === undefined) {
      return json({ error: 'no_store' }, 404);
    }
    // A store linked to a Shopify shop is re-keyed only through its owner key, and one still
    // onboarding is nobody's yet (askr-shopify 1.5, 3.1).
    const hold = await deps.directory.shopifyHold(from);
    if (hold.onboarding) {
      return json({ error: 'shopify_onboarding' }, 409);
    }
    if (hold.linked) {
      return json({ error: 'shopify_linked' }, 409);
    }
    let settings: { config: StoreConfig; event: NostrEvent } | undefined;
    try {
      settings = await newestConfigOf(from);
    } catch {
      return json({ error: 'read_failed' }, 503);
    }
    const { origins, readyAt } = proofOrigins(await deps.directory.originsHeld(from), now());
    if (origins.length === 0) {
      return json({ error: 'no_site_yet', readyAt: readyAt ?? null }, 409);
    }
    if (parsed.success && parsed.data.dryRun === true) {
      return json({ ok: true }, 200);
    }
    // One proof at a time per store and new key: a double click reads the sites once, and
    // others' tries never hold up the owner's (moveStore settles a race between keys).
    const attempt = `${from}:${owner}`;
    if (proving.has(attempt)) {
      return json({ error: 'proof_running' }, 409);
    }
    proving.add(attempt);
    let proof: Awaited<ReturnType<typeof deps.connectors.proveSite>>;
    try {
      proof = await deps.connectors.proveSite(origins, owner);
    } finally {
      proving.delete(attempt);
    }
    if ('failures' in proof) {
      // Only the sites the settings list now are named: older ones stay private. A key that
      // signed nothing passes on the settings of the move before.
      const passedOn = (await deps.directory.movedFrom(from))?.config ?? null;
      const passedOnConfig = passedOn === null ? undefined : parseConfig(passedOn);
      const listed = new Set(settings?.config.origins ?? passedOnConfig?.origins ?? []);
      return json(
        {
          error: 'site_not_proven',
          failures: proof.failures.filter((failure) => listed.has(failure.origin)),
          unlisted: proof.failures.filter((failure) => !listed.has(failure.origin)).length,
        },
        409,
      );
    }
    // A key that signed nothing (moved on before it could) leaves the settings of the move before.
    const previous = settings?.event ?? (await deps.directory.movedFrom(from))?.config ?? undefined;
    const moved = await deps.directory.moveStore(from, owner, now(), previous);
    if (!moved.ok) {
      if (moved.reason === 'taken') {
        return json({ error: 'key_in_use' }, 409);
      }
      // Another replacement moved the store while this one read the site: retrying finds it.
      return moved.reason === 'moved'
        ? json({ error: 'moved_meanwhile' }, 409)
        : json({ error: 'no_store' }, 404);
    }
    log(`store ${from} moved to owner ${owner}, proven by ${proof.proven}`);
    const store = await deps.directory.store(owner);
    return store === undefined
      ? json({ error: 'no_store' }, 404)
      : json({ ...(await view(store)), proven: proof.proven }, 200);
  };

  const view = async (store: StoreRecord) => {
    const usage = await deps.directory.usage(store.owner, store.assistant, now());
    return {
      owner: store.owner,
      status: store.status,
      tier: store.tier ?? null,
      assistant: store.assistant,
      nextAssistant: (await deps.directory.nextAssistant(store.owner)) ?? null,
      catalogKey: store.catalogKey,
      usage,
      // The chat is paused once the plan's monthly budget is reached in its window (the calendar
      // month, or a paid plan's billing period): the admin says so on every tab.
      budgetPaused: budgetReached(usage, store.tier) ? 'month' : null,
      catalogSync: await deps.directory.catalogSync(store.owner, now()),
      connector: (await deps.directory.connector(store.owner)) ?? null,
      events: await deps.directory.eventStatus(store.owner),
      movedFrom: (await deps.directory.movedFrom(store.owner))?.from ?? null,
      email: (await deps.directory.contactEmail(store.owner)) ?? null,
      billing: deps.billing === undefined ? BILLING_OFF : await deps.billing.view(store.owner),
      // The Shopify app (askr-shopify 5.3): `linked` while a shop is linked, `active` while the
      // app's delegate manages the store (the admin shows it read only). Both false otherwise.
      delegation: await delegationOf(store.owner),
    };
  };

  const delegationOf = async (owner: string) => {
    const hold = await deps.directory.shopifyHold(owner);
    return { linked: hold.linked, active: hold.delegated };
  };

  const storeEvents = async (store: StoreRecord, body: string): Promise<Response> => {
    const parsed = EventsRequestSchema.safeParse(parseJson(body));
    if (!parsed.success) {
      return json({ error: 'bad_request' }, 400);
    }
    const nextAssistant = await deps.directory.nextAssistant(store.owner);
    const events: NostrEvent[] = parsed.data.events;
    for (const event of events) {
      const reason = refusal(event, store, nextAssistant, now());
      if (reason !== undefined) {
        return json({ error: 'bad_event', reason, id: event.id }, 400);
      }
    }
    const added = await deps.directory.addEvents(store.owner, events);
    if (!added.ok) {
      return added.reason === 'too_many_events'
        ? json({ error: 'too_many_events' }, 409)
        : json({ error: 'bad_event', reason: added.reason, id: added.id }, 400);
    }
    // Storing settings never activates a store: its owner chooses a plan (POST /store/plan, 6.1).
    deps.storeEventsChanged();
    return json({ stored: events.map((event) => event.id) }, 200);
  };

  /**
   * The answer for a store a Free choice does not (or no longer) apply to, by
   * its state now (6.1). A pending store without a tier qualifies under the
   * lock, so it lands here only if the store changed in a way the server cannot
   * tell: `read_failed`, retried.
   */
  const planRefused = async (store: StoreRecord): Promise<Response> => {
    if (store.status === 'active') {
      const activation: Activation = 'already_active';
      return json({ ...(await view(store)), activation }, 200);
    }
    if (store.status === 'suspended') {
      return json({ error: 'not_pending' }, 409);
    }
    if (store.tier !== undefined) {
      return json({ error: 'operator_managed' }, 409);
    }
    log(`store ${store.owner} is pending without a tier, yet its Free activation was refused`);
    return json({ error: 'read_failed' }, 503);
  };

  /**
   * The merchant chooses a plan (6.1): only Free is self-serve, and only for a
   * pending store that never had a tier and holds settings it can run on. Paid
   * plans go through us until a checkout answers here.
   */
  const choosePlan = async (store: StoreRecord, body: string): Promise<Response> => {
    const parsed = PlanRequestSchema.safeParse(parseJson(body));
    if (!parsed.success) {
      return json({ error: 'bad_request' }, 400);
    }
    // A store linked to a Shopify shop is billed through Shopify (askr-shopify 3.6).
    if ((await deps.directory.shopifyHold(store.owner)).linked) {
      return json({ error: 'shopify_billing' }, 409);
    }
    if (store.status !== 'pending' || store.tier !== undefined) {
      return planRefused(store);
    }
    // Only settings a store can run on take a slot: a config that parses lists an origin.
    if (!(await deps.directory.hasStoredConfig(store.owner))) {
      return json({ error: 'no_settings' }, 409);
    }
    if (deps.freeTier === undefined) {
      return json({ error: 'free_unavailable' }, 409);
    }
    const { tier, perDay, maxActive } = deps.freeTier;
    const outcome = await deps.directory.activateFree(store.owner, tier, now(), {
      perDay,
      maxActive,
    });
    if (outcome === 'capacity_reached') {
      log(`store ${store.owner} not activated on ${tier}: a cap is reached`);
      return json({ error: 'capacity_reached' }, 409);
    }
    if (outcome === 'no_tier') {
      log(`store ${store.owner} not activated: the Free tier ${tier} does not exist`);
      return json({ error: 'free_unavailable' }, 409);
    }
    const current = await deps.directory.store(store.owner);
    if (current === undefined) {
      // Moved by a key replacement meanwhile: answered as every route answers a missing store.
      return (await deps.directory.wasMoved(store.owner))
        ? json({ error: 'moved' }, 409)
        : json({ error: 'no_store' }, 404);
    }
    if (outcome === null) {
      return planRefused(current);
    }
    log(`store ${store.owner} activated on ${tier}: its owner chose Free`);
    // So this instance publishes the stored events at once (the activation's notify also runs
    // the same handler, on every instance).
    deps.storeEventsChanged();
    const activation: Activation = 'activated';
    return json({ ...(await view(current)), activation }, 200);
  };

  /**
   * Items with `preservedSource` set to the `rawAttrs` of the listing being republished as the
   * server reads it (none for a new product): the loaded catalog's, else, for a product it does
   * not hold (hidden, expired, another currency), the relay's, read once and only when needed.
   */
  const withServedSources = async (store: StoreRecord, given: unknown[]): Promise<unknown[]> => {
    const served = deps.storefront?.catalogFor(store.owner);
    let relay: Map<string, CatalogAttr[]> | undefined;
    const sourceOf = async (d: unknown): Promise<CatalogAttr[]> => {
      if (typeof d !== 'string') {
        return [];
      }
      const loaded = served?.items.get(d);
      if (loaded !== undefined) {
        return loaded.rawAttrs;
      }
      if (relay === undefined) {
        const listings = await catalogListings(deps.syncClient, store.catalogKey);
        relay = new Map(
          [...listings.items].map(([listed, item]) => [listed, item.rawAttrs] as const),
        );
      }
      return relay.get(d) ?? [];
    };
    const sourced: unknown[] = [];
    for (const item of given) {
      if (typeof item !== 'object' || item === null) {
        sourced.push(item);
        continue;
      }
      const record: Record<string, unknown> = { ...item };
      delete record.preservedSource;
      if (Array.isArray(record.preservedAttrs) && record.preservedAttrs.length > 0) {
        record.preservedSource = await sourceOf(record.d);
      }
      sourced.push(record);
    }
    return sourced;
  };

  /**
   * `hooks`: told the id of a sync once it started (an import records it, so its view reads how
   * that sync stands) and how it ended (an import closes its draft once it is done).
   */
  const catalog = async (
    store: StoreRecord,
    body: string,
    hooks?: SyncHooks,
  ): Promise<Response> => {
    const parsed = CatalogRequestSchema.safeParse(parseJson(body));
    if (!parsed.success) {
      return json({ error: 'bad_request' }, 400);
    }
    // A loaded store's schema (4.2): its field names lift the free-attr cap, and every value
    // must read back as stated. Not loaded yet: the protocol's own checks only. The names and the
    // listing preserved attrs come from are the server's, never the client's: a client list
    // could lift the cap, or pass made-up tags off as preserved ones.
    const schema = deps.storefront?.sideFor(store.owner)?.schema.schema;
    const fieldNames = schema?.fields.map((field) => field.name);
    let given: unknown[];
    try {
      given = await withServedSources(store, parsed.data.items);
    } catch {
      return json({ error: 'not_ready' }, 503);
    }
    const items = z
      .array(CatalogItemInputSchema)
      .safeParse(given.map((item) => withFieldNames(item, fieldNames)));
    if (!items.success) {
      return json({ error: 'invalid_items', issues: items.error.issues.slice(0, 20) }, 400);
    }
    if (schema !== undefined) {
      // Only the writer's own values: preserved attrs are a verbatim copy of the listing the
      // server serves (their source is the server's), so a value the schema has since retired
      // there is the relay's data already, never a reason to refuse the rest of the write.
      const problems = items.data.flatMap((item) =>
        attrProblems(schema, item.attrs).map((problem) => `${item.d}: ${problem}`),
      );
      if (problems.length > 0) {
        return json({ error: 'invalid_values', problems: problems.slice(0, 20) }, 400);
      }
    }
    const upsert = parsed.data.mode === 'upsert';
    if (!upsert && parsed.data.hide !== undefined) {
      return json({ error: 'bad_request' }, 400);
    }
    const hide = parsed.data.hide ?? [];
    const sent = new Set(items.data.map((item) => item.d));
    if (hide.some((d) => sent.has(d))) {
      return json({ error: 'bad_request', message: 'a product cannot be sent and hidden' }, 400);
    }
    const dryRun = parsed.data.dryRun === true;
    const change = upsert ? { mode: 'upsert' as const, hide } : {};
    const started = await withSyncGuard(store.owner, (holder, release) =>
      startSync(store, items.data, change, dryRun, holder, release, hooks),
    );
    return started ?? json({ error: 'sync_running' }, 409);
  };

  /**
   * The catalog's size after this request, or a refusal: a replace is its
   * items; an upsert is what K lists on the relay, changed as asked. Run
   * under the sync guard, so two requests cannot both pass against the same
   * catalog.
   */
  const overTier = async (
    store: StoreRecord,
    items: readonly CatalogItemInput[],
    change: { mode?: 'upsert'; hide?: string[] },
  ): Promise<Response | undefined> => {
    if (store.tier === undefined) {
      return undefined;
    }
    let total = items.length;
    if (change.mode === 'upsert') {
      let listed: Set<string>;
      try {
        listed = await listedOnRelay(deps.syncClient, store.catalogKey);
      } catch (error) {
        return json({ error: 'sync_refused', message: errorText(error) }, 409);
      }
      for (const d of change.hide ?? []) {
        listed.delete(d);
      }
      for (const item of items) {
        listed.add(item.d);
      }
      total = listed.size;
    }
    return total > store.tier.maxProducts
      ? json({ error: 'too_many_products', max: store.tier.maxProducts }, 400)
      : undefined;
  };

  const startSync = async (
    store: StoreRecord,
    items: CatalogItemInput[],
    change: { mode?: 'upsert'; hide?: string[] },
    dryRun: boolean,
    holder: string,
    release: (ended?: CatalogSyncEnd) => Promise<void>,
    hooks?: SyncHooks,
  ): Promise<Response> => {
    const refused = await overTier(store, items, change);
    if (refused !== undefined) {
      await release();
      return refused;
    }
    const options = {
      signer: store.catalogSecretKey,
      store: store.owner,
      items,
      ...change,
      client: deps.syncClient,
      ...(deps.syncPace === undefined ? {} : { pace: deps.syncPace }),
    };
    let diff: SyncDiff;
    try {
      diff = await syncCatalog({ ...options, dryRun: true });
    } catch (error) {
      await release();
      return json({ error: 'sync_refused', message: errorText(error) }, 409);
    }
    if (dryRun) {
      await release();
      return json({ diff }, 200);
    }
    // Publishing is paced (2.4), so a large catalog outlasts a request: it runs on, still holding
    // the guard, its status in GET /store on any instance.
    const syncId = randomId();
    // Thrown, the guard is released by `withSyncGuard` and the sync reads as interrupted.
    await deps.directory.startCatalogSync(
      store.owner,
      holder,
      syncId,
      diff,
      now(),
      hooks === undefined ? undefined : (tx) => hooks.started(syncId, tx),
    );
    void syncCatalog(options)
      .then(
        async (done) => {
          await release({ state: 'done', diff: done });
          await hooks?.ended('done');
        },
        async (error: unknown) => {
          await release({ state: 'failed', diff, error: errorText(error) });
          await hooks?.ended('failed');
        },
      )
      .catch((error: unknown) => log(`catalog sync status not saved: ${errorText(error)}`));
    return json({ diff, started: true, syncId }, 202);
  };

  const policy = async (
    store: StoreRecord,
    method: string,
    slug: string,
    body: string,
  ): Promise<Response> => {
    const options = { signer: store.catalogSecretKey, store: store.owner, client: deps.syncClient };
    // While a Shopify connector is set to import policies, its slugs are its own: each sync
    // puts the shop's version back over a change made here. A connector saved but not enabled
    // yet counts too: enabling it would replace the change just the same.
    const connector = await deps.directory.connector(store.owner);
    const importedSlugs =
      connector?.platform === 'shopify' && connector.importPolicies
        ? SHOPIFY_POLICY_SLUGS.map((entry) => entry.slug)
        : [];
    if (importedSlugs.includes(slug)) {
      return json({ error: 'policy_imported' }, 409);
    }
    try {
      if (method === 'DELETE') {
        const event = await removePolicy({ ...options, slug });
        return json({ id: event.id }, 200);
      }
      const parsed = PolicyRequestSchema.safeParse(parseJson(body));
      const input = parsed.success
        ? PolicyInputSchema.safeParse({ slug, ...parsed.data })
        : undefined;
      if (!input?.success) {
        return json({ error: 'bad_request' }, 400);
      }
      // A new policy past the cap is refused, counting the places the import takes or will
      // take. Two at once may both pass: the worker reads only `policiesInUse` anyway, so the
      // cap holds where it matters.
      const counted = new Set([
        ...(await livePolicies(deps.syncClient, store.catalogKey)).keys(),
        ...importedSlugs,
      ]);
      if (!counted.has(slug) && counted.size >= LIMITS.MAX_POLICIES) {
        return json({ error: 'too_many_policies', max: LIMITS.MAX_POLICIES }, 409);
      }
      const event = await setPolicy({ ...options, policy: input.data });
      return json({ id: event.id }, 200);
    } catch (error) {
      return json({ error: 'publish_refused', message: errorText(error) }, 409);
    }
  };

  const storesPerIp = new WindowLimiter(NEW_STORES_PER_IP_PER_HOUR, HOUR_MS);
  const slugChangesPerIp = new WindowLimiter(SLUG_CHANGES_PER_IP_PER_DAY, DAY_MS);
  const siteChecksPerIp = new WindowLimiter(SITE_CHECKS_PER_HOUR, HOUR_MS);
  const siteChecksPerStore = new WindowLimiter(SITE_CHECKS_PER_HOUR, HOUR_MS);
  const mediaPerStore = new WindowLimiter(FILES_PER_STORE_PER_HOUR, HOUR_MS);
  const uploadsPerStore = new WindowLimiter(FILES_PER_STORE_PER_HOUR, HOUR_MS);
  const schemaSavesPerStore = new WindowLimiter(SCHEMA_SAVES_PER_STORE_PER_HOUR, HOUR_MS);
  /** Stores whose schema save runs here now (read, publish, store): one at a time per store. */
  const schemaSaving = new Set<string>();

  /** The storefront's state for its admin: the slug, its page, a takedown, held slugs (2.4). */
  const storefrontView = async (storefront: StorefrontAccess, owner: string) => {
    const state = await storefront.directory.slugState(owner, now());
    return {
      slug: state.slug,
      url: state.slug === null ? null : storefrontBaseOf(state.slug),
      takenDown: state.takenDown,
      held: state.held,
      verifiedOrigins: await storefront.directory.verifiedOrigins(owner),
    };
  };

  /**
   * `POST /v1/admin/storefront/verify-site` (3): the connector's site proof (meta tag or
   * `/.well-known/askr`) of one of the config's origins, any source kind. A proven origin is a
   * QR code target while the store has no storefront.
   */
  const verifySite = async (
    storefront: StorefrontAccess,
    owner: string,
    body: string,
    clientAddress: string,
  ): Promise<Response> => {
    const parsed = VerifySiteRequestSchema.safeParse(parseJson(body));
    let origin: string | undefined;
    try {
      origin = parsed.success ? new URL(parsed.data.origin).origin : undefined;
    } catch {
      origin = undefined;
    }
    if (origin === undefined) {
      return json({ error: 'bad_request' }, 400);
    }
    if (
      !siteChecksPerIp.hit(ipKey(clientAddress), now() * 1000) ||
      !siteChecksPerStore.hit(owner, now() * 1000)
    ) {
      return json({ error: 'rate_limited' }, 429);
    }
    let settings: Awaited<ReturnType<typeof newestConfigOf>>;
    try {
      settings = await newestConfigOf(owner);
    } catch {
      return json({ error: 'read_failed' }, 503);
    }
    if (settings === undefined || !settings.config.origins.includes(origin)) {
      return json({ error: 'site_not_proven', reason: 'not_configured' }, 409);
    }
    const proof = await deps.connectors.proveSite([origin], owner);
    if ('failures' in proof) {
      return json(
        { error: 'site_not_proven', reason: proof.failures[0]?.reason ?? 'fetch_failed' },
        409,
      );
    }
    await storefront.directory.markVerified(owner, origin, now());
    return json(await storefrontView(storefront, owner), 200);
  };

  /** The store's QR codes with 30 days of opens and conversations, and the plan's cap (3). */
  const qrCodesView = async (storefront: StorefrontAccess, owner: string) => {
    const limits = await storefront.directory.storeLimits(owner);
    const codes = await storefront.directory.qrCodes(owner, now() - QR_STATS_DAYS * 24 * 60 * 60);
    return {
      max: limits?.maxQrCodes ?? 0,
      codes: codes.map((code) => ({ ...code, url: `${publicBase}/q/${code.id}` })),
    };
  };

  /** The store's media with its storage use and the plan's cap (5.6). */
  const mediaView = async (storefront: StorefrontAccess, owner: string) => {
    const media = await storefront.media.list(owner);
    const limits = await storefront.directory.storeLimits(owner);
    return {
      media,
      used: media.reduce((sum, entry) => sum + entry.bytes, 0),
      max: limits?.mediaBytes ?? 0,
    };
  };

  /**
   * Media and uploads (5.2, 5.6): `POST /v1/admin/media` (an image, re-encoded), `GET` and
   * `DELETE /v1/admin/media/<sha256>` (refused while a product or the logo uses it), and
   * `POST /v1/admin/uploads` (a file kept for an import). Bodies are raw bytes.
   */
  const mediaRoute = async (
    storefront: StorefrontAccess,
    store: StoreRecord,
    method: string,
    pathname: string,
    bytes: Uint8Array,
  ): Promise<Response> => {
    const { owner } = store;
    if (method === 'GET' && pathname === '/v1/admin/media') {
      return json(await mediaView(storefront, owner), 200);
    }
    const deleted = MEDIA_PATH_RE.exec(pathname);
    if (method === 'DELETE' && deleted !== null) {
      const [, sha256 = ''] = deleted;
      // Whether anything uses it is known only with the config loaded and every product K
      // lists read, hidden and other-currency ones included: else nothing is removed.
      const catalog = storefront.catalogFor(owner);
      if (catalog === undefined) {
        return json({ error: 'not_ready' }, 503);
      }
      let listings: Awaited<ReturnType<typeof catalogListings>>;
      try {
        listings = await catalogListings(deps.syncClient, store.catalogKey);
      } catch {
        return json({ error: 'not_ready' }, 503);
      }
      const publicId = await storefront.media.existingPublicId(owner);
      const url = publicId === undefined ? '' : storefront.media.urlOf(publicId, sha256);
      const products = [...listings.items.values()]
        .filter((item) => item.images.includes(url))
        .map((item) => item.d);
      const logo = catalog.config.storefront?.logo === sha256;
      if (products.length > 0 || logo) {
        return json({ error: 'media_in_use', products: products.slice(0, 50), logo }, 409);
      }
      if (!(await storefront.media.remove(owner, sha256))) {
        return json({ error: 'not_found' }, 404);
      }
      return json(await mediaView(storefront, owner), 200);
    }
    const limits = await storefront.directory.storeLimits(owner);
    if (limits === undefined || store.status !== 'active') {
      return json({ error: 'inactive' }, 409);
    }
    if (method === 'POST' && pathname === '/v1/admin/media') {
      if (!mediaPerStore.hit(owner, now() * 1000)) {
        return json({ error: 'rate_limited' }, 429);
      }
      let encoded: EncodedMedia | undefined;
      try {
        encoded = await storefront.encodeMedia(bytes);
      } catch (error) {
        if (error instanceof ParserBusyError) {
          // Every encoder busy: the photo was not taken, so it does not count against the hour.
          mediaPerStore.refund(owner);
          return json({ error: 'media_busy' }, 503);
        }
        throw error;
      }
      if (encoded === undefined) {
        return json({ error: 'not_an_image' }, 400);
      }
      const added = await storefront.media.add(owner, encoded, limits.mediaBytes, now());
      if (added === 'full') {
        return json({ error: 'media_full', max: limits.mediaBytes }, 409);
      }
      return json({ entry: added, ...(await mediaView(storefront, owner)) }, 200);
    }
    if (method === 'POST' && pathname === '/v1/admin/uploads') {
      if (!uploadsPerStore.hit(owner, now() * 1000)) {
        return json({ error: 'rate_limited' }, 429);
      }
      const type = sniffUpload(bytes);
      if (type === undefined) {
        return json({ error: 'unsupported_file' }, 400);
      }
      const blob = await storefront.blobs.putWithin(
        owner,
        'upload',
        bytes,
        type,
        MAX_PENDING_UPLOAD_BYTES,
        now(),
      );
      if (blob === 'full') {
        return json({ error: 'uploads_full', max: MAX_PENDING_UPLOAD_BYTES }, 409);
      }
      return json({ id: blob.id, size: blob.size, type, sha256: blob.sha256 }, 200);
    }
    return json({ error: 'not_found' }, 404);
  };

  /**
   * How the last Apply of a `ready` import stands, read from the store's catalog sync (so an
   * instance that stopped mid-sync leaves it `failed` once its guard lapses, never `running` for
   * good). A sync that published everything closes the draft here too (`done`), should its own
   * close not have run; a later sync of the store means this one ended without closing it.
   */
  const lastApplyOf = async (
    storefront: StorefrontAccess,
    owner: string,
    id: string,
    syncId: string,
  ): Promise<ImportApplyState | 'done'> => {
    const sync = await deps.directory.catalogSync(owner, now());
    if (sync === null || sync.syncId !== syncId || sync.state === 'failed') {
      return 'failed';
    }
    if (sync.state === 'running') {
      return 'running';
    }
    await storefront.imports.close(owner, id, 'applied');
    return 'done';
  };

  /** The import routes (5): create, read (with its plan against the catalog), apply, discard. */
  const importRoute = async (
    storefront: StorefrontAccess,
    store: StoreRecord,
    method: string,
    pathname: string,
    body: string,
  ): Promise<Response> => {
    const { owner } = store;
    const catalogNow = storefront.catalogFor(owner);
    if (method === 'POST' && pathname === '/v1/admin/imports') {
      // Import writes through the server K: only an `admin` source store (5, 4.5).
      if (store.status !== 'active' || catalogNow === undefined) {
        return json({ error: 'inactive' }, 409);
      }
      if (catalogNow.config.source.kind !== 'admin') {
        return json({ error: 'import_admin_only' }, 409);
      }
      const parsed = ImportRequestSchema.safeParse(parseJson(body));
      if (!parsed.success) {
        return json({ error: 'bad_request' }, 400);
      }
      const created = await storefront.imports.create(owner, parsed.data.uploads, now());
      if ('refused' in created) {
        // Every instance's queue full (R11): try again later.
        return created.refused === 'queue_full'
          ? json({ error: 'busy' }, 503)
          : json({ error: created.refused }, 409);
      }
      return json({ id: created.id }, 200);
    }
    const match = IMPORT_PATH_RE.exec(pathname);
    if (match === null) {
      return json({ error: 'not_found' }, 404);
    }
    const [, id = '', action] = match;
    let view = await storefront.imports.get(owner, id);
    if (view === undefined) {
      return json({ error: 'not_found' }, 404);
    }
    if (method === 'GET' && action === undefined) {
      let lastApply: ImportApplyState | null = null;
      if (view.status === 'ready' && view.applySyncId !== null) {
        const applied = await lastApplyOf(storefront, owner, id, view.applySyncId);
        if (applied === 'done') {
          view = (await storefront.imports.get(owner, id)) ?? view;
        } else {
          lastApply = applied;
        }
      }
      const draft = DraftSchema.safeParse(view.draft);
      let plan: (ImportAction & { manual?: string })[] = [];
      // Planned against every product K lists, hidden ones included, as Apply merges (5.4).
      const listings =
        draft.success && catalogNow !== undefined
          ? await catalogListings(deps.syncClient, store.catalogKey).catch(() => undefined)
          : undefined;
      if (draft.success && listings !== undefined) {
        // As Apply plans: a product an earlier Apply wrote for a row made new by hand is that
        // row's alone, never paired by title. `manual` names it, listed, for the row that wrote
        // it: made new by hand again, that row updates it.
        const manualIds = await manualIdsOf(id, draft.data.rows.length);
        const planned = await planImport(
          draft.data.rows.map((row) => row.item),
          withoutManual(listings.items, manualIds),
        );
        plan = planned.map((action, index) => {
          const manual = manualIds[index];
          return manual !== undefined && listings.items.has(manual)
            ? { ...action, manual }
            : action;
        });
      }
      return json(
        {
          id: view.id,
          status: view.status,
          error: view.error,
          cost: view.cost,
          expiresAt: view.expiresAt,
          ahead:
            view.status === 'queued' || view.status === 'running'
              ? await storefront.imports.ahead(id)
              : 0,
          lastApply,
          draft: draft.success ? draft.data : null,
          plan,
        },
        200,
      );
    }
    if (method === 'POST' && action === 'discard') {
      return (await storefront.imports.close(owner, id, 'discarded'))
        ? json({ status: 'discarded' }, 200)
        : json({ error: 'not_ready' }, 409);
    }
    if (method !== 'POST' || action !== 'apply') {
      return json({ error: 'not_found' }, 404);
    }
    if (view.status !== 'ready') {
      return json({ error: 'not_ready' }, 409);
    }
    const side = storefront.sideFor(owner);
    const draft = DraftSchema.safeParse(view.draft);
    const parsed = ApplyRequestSchema.safeParse(parseJson(body));
    if (catalogNow === undefined || side === undefined || !draft.success) {
      return json({ error: 'not_ready' }, 503);
    }
    if (!parsed.success) {
      return json({ error: 'bad_request' }, 400);
    }
    const fileErrors = DraftFileErrorsSchema.safeParse(draft.data.files);
    if (parsed.data.replace === true && (!fileErrors.success || isPartialDraft(fileErrors.data))) {
      // A draft that read only part of its files never replaces the catalog: that would hide
      // every product it did not read (5.8).
      return json({ error: 'partial_replace' }, 400);
    }
    // Every product K lists, hidden and other-currency ones included: a hidden product the draft
    // names is updated in place (and stays hidden), never republished whole as a new one (5.4).
    let listings: Awaited<ReturnType<typeof catalogListings>>;
    try {
      listings = await catalogListings(deps.syncClient, store.catalogKey);
    } catch {
      return json({ error: 'not_ready' }, 503);
    }
    const draftItems = draft.data.rows.map((row) => row.item);
    const chosen = new Map(parsed.data.rows.map((row) => [row.index, row]));
    // The id each row takes when made new by hand (a row stating its own id keeps that one). A
    // product an earlier Apply of this import wrote under one of them is that row's alone: never
    // paired by title with another row on a retry (the GET plan leaves out the same ids).
    const manualIds = await manualIdsOf(id, draftItems.length);
    const planned = await planImport(draftItems, withoutManual(listings.items, manualIds));
    const items: CatalogItemInput[] = [];
    const problems: { index: number; error: string; names?: string[] }[] = [];
    const written = new Set<string>();
    for (const [index, row] of draft.data.rows.entries()) {
      const choice = chosen.get(index);
      if (choice?.skip === true) {
        continue;
      }
      let action: ImportAction | undefined = planned[index];
      const manualD = manualIds[index];
      if (typeof choice?.match === 'string') {
        // Only an explicit match picks another product.
        action = listings.items.has(choice.match) ? { kind: 'update', d: choice.match } : undefined;
      } else if (row.item.d === undefined && manualD !== undefined) {
        // This import row's own id, listed already, is the row's earlier write (an Apply made it
        // new by hand): the row always updates it, whether the merchant chose new again (null)
        // or the choice was lost (undefined, a reload during publishing then a failed sync).
        // Never the plan's id: the plan could pair the row with another product, which would be
        // overwritten while a second copy of the row's data stays listed. Made new by hand and
        // not listed, it is created under that id. A row that states its own id keeps it, as
        // planned: null changes nothing there.
        if (listings.items.has(manualD)) {
          action = { kind: 'update', d: manualD };
        } else if (choice?.match === null) {
          action = { kind: 'new', d: manualD };
        }
      }
      if (action === undefined) {
        problems.push({ index, error: 'no_such_product' });
        continue;
      }
      if (written.has(action.d)) {
        problems.push({ index, error: 'same_product_twice' });
        continue;
      }
      const strictValues = choice?.decisions?.strictValues ?? row.accepted;
      // The merchant confirms values the draft holds, never new ones (5.5).
      const offered = (name: string) =>
        row.item.attrs.find((attr) => attr.name === name)?.values ?? [];
      if (
        Object.entries(strictValues).some(([name, ids]) =>
          ids.some((valueId) => !offered(name).includes(valueId)),
        )
      ) {
        problems.push({ index, error: 'value_not_in_draft' });
        continue;
      }
      if (action.kind === 'new' && row.item.price === undefined) {
        problems.push({ index, error: 'no_price' });
        continue;
      }
      if (action.kind === 'new' && listings.items.has(action.d)) {
        // A new product is never written over one K already lists (it would lose its images).
        // Should never happen: planImport steps past listed ids, and a listed id of a row made
        // new by hand is updated above.
        problems.push({ index, error: 'd_taken' });
        continue;
      }
      written.add(action.d);
      let merged: CatalogItemInput;
      try {
        merged = mergeDraftItem({
          draft: row.item,
          action,
          ...(action.kind === 'update' ? { existing: listings.items.get(action.d) } : {}),
          currency: catalogNow.config.currency,
          schema: side.schema.schema,
          decisions: {
            strictValues,
            ...(choice?.decisions?.complete === undefined
              ? {}
              : { complete: choice.decisions.complete }),
            ...(choice?.decisions?.conflicts === undefined
              ? {}
              : { conflicts: choice.decisions.conflicts }),
          },
        });
      } catch (error) {
        if (error instanceof LostStrictFieldError) {
          // Part of a strict field was cut from the listing (R2): never republished as if whole.
          problems.push({ index, error: 'strict_lost', names: error.names });
          continue;
        }
        throw error;
      }
      // A hidden product stays hidden: the import changes its data, never its visibility.
      items.push(listings.hidden.has(action.d) ? { ...merged, visibility: 'hidden' } : merged);
    }
    if (problems.length > 0) {
      return json({ error: 'import_rows', problems: problems.slice(0, 50) }, 400);
    }
    const dryRun = parsed.data.dryRun === true;
    // Upsert by default: items not in the draft stay; "replace the whole catalog" hides them (5.4).
    // The draft is closed (and its text dropped) only once the sync it started has published
    // everything: a sync that fails, or never starts, leaves it ready to apply again.
    return catalog(
      store,
      JSON.stringify({
        items,
        ...(parsed.data.replace === true ? {} : { mode: 'upsert' }),
        ...(dryRun ? { dryRun: true } : {}),
      }),
      {
        started: async (syncId, tx) => {
          // With the sync's start, in one transaction: a read in between never sees the new
          // sync next to the last Apply's id and calls it failed.
          await storefront.imports.startApply(owner, id, syncId, tx);
        },
        ended: async (state) => {
          if (state === 'done') {
            await storefront.imports.close(owner, id, 'applied');
          }
        },
      },
    );
  };

  /**
   * A language's translations for review (7, m7): every string the store shows, with the
   * machine's and the merchant's translation; `PUT` sets the merchant's (null: back to the
   * machine's).
   */
  const translationRoute = async (
    storefront: StorefrontAccess,
    owner: string,
    method: string,
    lang: string,
    body: string,
  ): Promise<Response> => {
    const catalogNow = storefront.catalogFor(owner);
    if (catalogNow === undefined) {
      return json({ error: 'not_ready' }, 503);
    }
    if (method === 'GET') {
      const strings = catalogStrings(catalogNow);
      const listing = new Map(
        (await storefront.translations.listing(owner, lang)).map((entry) => [entry.hash, entry]),
      );
      return json(
        {
          lang,
          strings: [...strings].map(([hash, text]) => {
            const entry = listing.get(hash);
            return {
              hash,
              text,
              ...(entry?.machine === undefined ? {} : { machine: entry.machine }),
              // The machine's answer changed a number: the source text was kept (7).
              ...(entry?.keptSource === true ? { keptSource: true } : {}),
              ...(entry?.override === undefined ? {} : { override: entry.override }),
            };
          }),
        },
        200,
      );
    }
    // Only a language the store's storefront shows, past the catalog's own (7).
    const own = catalogNow.config.language;
    if (lang === own || !(catalogNow.config.storefront?.languages ?? []).includes(lang)) {
      return json({ error: 'language_not_shown' }, 404);
    }
    const parsed = OverrideRequestSchema.safeParse(parseJson(body));
    if (!parsed.success) {
      return json({ error: 'bad_request' }, 400);
    }
    if (!catalogStrings(catalogNow).has(parsed.data.hash)) {
      return json({ error: 'not_found' }, 404);
    }
    await storefront.translations.override(owner, lang, parsed.data.hash, parsed.data.text, now());
    return json({ ok: true }, 200);
  };

  /** The QR code routes (3): list, create, rename, archive and restore. */
  const qrRoute = async (
    storefront: StorefrontAccess,
    store: StoreRecord,
    method: string,
    pathname: string,
    body: string,
  ): Promise<Response> => {
    const { owner } = store;
    if (method === 'GET' && pathname === '/v1/admin/qr-codes') {
      return json(await qrCodesView(storefront, owner), 200);
    }
    const limits = await storefront.directory.storeLimits(owner);
    // A pending store has no plan, so no codes to make or bring back.
    if (limits === undefined || store.status !== 'active') {
      return json({ error: 'inactive' }, 409);
    }
    const match = QR_PATH_RE.exec(pathname);
    if (method === 'POST' && pathname === '/v1/admin/qr-codes') {
      const parsed = QrLabelSchema.safeParse(parseJson(body));
      if (!parsed.success) {
        return json({ error: 'bad_request' }, 400);
      }
      const created = await storefront.directory.createQrCode(
        owner,
        parsed.data.label,
        limits.maxQrCodes,
        now(),
      );
      if (created === 'limit') {
        return json({ error: 'too_many_qr_codes', max: limits.maxQrCodes }, 409);
      }
      return json(await qrCodesView(storefront, owner), 200);
    }
    const [, id = '', action] = match ?? [];
    if (match !== null && method === 'PUT' && action === undefined) {
      const parsed = QrLabelSchema.safeParse(parseJson(body));
      if (!parsed.success) {
        return json({ error: 'bad_request' }, 400);
      }
      if (!(await storefront.directory.renameQrCode(owner, id, parsed.data.label))) {
        return json({ error: 'not_found' }, 404);
      }
      return json(await qrCodesView(storefront, owner), 200);
    }
    if (match !== null && method === 'POST' && action !== undefined) {
      const result = await storefront.directory.setQrCodeArchived(
        owner,
        id,
        action === 'archive',
        limits.maxQrCodes,
        now(),
      );
      if (result === 'missing') {
        return json({ error: 'not_found' }, 404);
      }
      if (result === 'limit') {
        return json({ error: 'too_many_qr_codes', max: limits.maxQrCodes }, 409);
      }
      return json(await qrCodesView(storefront, owner), 200);
    }
    return json({ error: 'not_found' }, 404);
  };

  /**
   * `PUT /v1/admin/schema` (4.5): the admin's "Fields" page publishes the schema, signed by the
   * server K, for a store whose products the server writes (`admin` or `connector` source); a
   * `catalog` store publishes its own with its K. Names the merchant unstricts stop being sticky.
   */
  const publishSchema = async (
    storefront: StorefrontAccess,
    store: StoreRecord,
    body: string,
  ): Promise<Response> => {
    const catalogNow = storefront.catalogFor(store.owner);
    if (store.status !== 'active' || catalogNow === undefined) {
      return json({ error: 'inactive' }, 409);
    }
    if (catalogNow.config.source.kind === 'catalog') {
      return json({ error: 'schema_by_merchant_key' }, 409);
    }
    const parsed = PublishSchemaRequestSchema.safeParse(parseJson(body));
    const input = parsed.success ? FieldSchemaInputSchema.safeParse(parsed.data.schema) : undefined;
    if (!parsed.success || input === undefined || !input.success) {
      return json(
        {
          error: 'bad_schema',
          issues: input?.success === false ? input.error.issues.slice(0, 20) : [],
        },
        400,
      );
    }
    // One save of a store at a time (read, publish, store): two at once would read the same
    // current schema and date their events the same second. A store is served (its catalog
    // loaded) on the instance that holds its lease, so the save runs there; it holds no database
    // connection while it reads the relay and publishes, and a second one is refused, not queued.
    if (schemaSaving.has(store.owner)) {
      return json({ error: 'schema_busy' }, 409);
    }
    if (!schemaSavesPerStore.hit(store.owner, now() * 1000)) {
      return json({ error: 'rate_limited' }, 429);
    }
    schemaSaving.add(store.owner);
    try {
      return await publishSchemaHeld(storefront, store, parsed.data, input.data);
    } finally {
      schemaSaving.delete(store.owner);
    }
  };

  const publishSchemaHeld = async (
    storefront: StorefrontAccess,
    store: StoreRecord,
    request: z.infer<typeof PublishSchemaRequestSchema>,
    schemaInput: z.infer<typeof FieldSchemaInputSchema>,
  ): Promise<Response> => {
    // The schema a reader takes now (4.1): its value ids stay out of reuse, and the new one is
    // dated after it, so a second save in the same second is never read as the older one.
    const stored = await storefront.directory.storedSchema(store.owner);
    let events: NostrEvent[];
    try {
      const read = await Promise.all(
        schemaFilters(store.catalogKey).map((filter) => deps.syncClient.query(ASKR_RELAYS, filter)),
      );
      events = read.flat();
    } catch {
      return json({ error: 'not_ready' }, 503);
    }
    const at = now();
    const current = readSchema(events, store.catalogKey, stored, at).schema;
    const kept = keepRetired(current, schemaInput.fields);
    if ('issues' in kept) {
      return json(
        {
          error: 'bad_schema',
          issues: kept.issues.map((message) => ({ code: 'custom', path: ['fields'], message })),
        },
        400,
      );
    }
    const datedAt = schemaDatedAt(events, store.catalogKey, stored, at);
    let event: NostrEvent;
    try {
      event = finalizeEvent(
        {
          ...buildFieldSchemaEvent({ ...schemaInput, fields: kept.fields }),
          created_at: datedAt === undefined ? at : Math.max(at, datedAt + 1),
        },
        store.catalogSecretKey,
      );
      await deps.syncClient.publish(ASKR_RELAYS, event);
    } catch (error) {
      return json({ error: 'publish_refused', message: errorText(error) }, 409);
    }
    // Only a published schema unstricts, in a short transaction under the store's schema lock.
    const written = await storefront.directory.withSchemaLock(store.owner, (tx) =>
      storefront.directory.unstrict(store.owner, request.unstrict ?? [], tx),
    );
    // Published either way: the store reloads the new schema, even when the unstrict was busy.
    storefront.reloadStore(store.owner);
    if (written.busy) {
      return json({ error: 'schema_busy', id: event.id }, 409);
    }
    return json({ id: event.id }, 200);
  };

  /** `PUT` / `DELETE /v1/admin/storefront/slug` (2.4): claim, change or let go of the slug. */
  const slugRoute = async (
    storefront: StorefrontAccess,
    owner: string,
    method: string,
    body: string,
    clientAddress: string,
  ): Promise<Response> => {
    let slug: string | undefined;
    if (method === 'PUT') {
      const parsed = SlugRequestSchema.safeParse(parseJson(body));
      if (!parsed.success) {
        return json({ error: 'bad_request' }, 400);
      }
      slug = parsed.data.slug.trim().toLowerCase();
    }
    if (!slugChangesPerIp.hit(ipKey(clientAddress), now() * 1000)) {
      return json({ error: 'rate_limited' }, 429);
    }
    if (slug === undefined) {
      const result = await storefront.directory.releaseSlug(owner, now(), { limited: true });
      if (result.refusal !== undefined) {
        return json({ error: 'slug_refused', reason: result.refusal }, 409);
      }
    } else {
      const result = await storefront.directory.setSlug(owner, slug, now(), { limited: true });
      if (!result.ok) {
        return json({ error: 'slug_refused', reason: result.reason }, 409);
      }
    }
    storefront.reloadStore(owner);
    return json(await storefrontView(storefront, owner), 200);
  };

  /**
   * The schema routes (4.2, N11): the effective schema a writer validates against, and the
   * explicit removal of sticky strict names. O or the store's authorized K may call them.
   */
  const schemaRoute = async (
    storefront: StorefrontAccess,
    owner: string,
    route: string,
    body: string,
  ): Promise<Response> => {
    const side = storefront.sideFor(owner);
    if (route === 'GET /v1/admin/schema') {
      if (side === undefined) {
        return json({ error: 'not_ready' }, 503);
      }
      const { schema, hash } = side.schema;
      const stored = await storefront.directory.storedSchema(owner);
      return json(
        {
          schema: { fields: schema.fields },
          hash,
          stickyStrictNames: stored.stickyStrictNames,
          undefinedStrict: schema.undefinedStrict,
        },
        200,
      );
    }
    const parsed = UnstrictRequestSchema.safeParse(parseJson(body));
    if (!parsed.success) {
      return json({ error: 'bad_request' }, 400);
    }
    const written = await storefront.directory.withSchemaLock(owner, (tx) =>
      storefront.directory.unstrict(owner, parsed.data.names, tx),
    );
    if (written.busy) {
      return json({ error: 'schema_busy' }, 409);
    }
    storefront.reloadStore(owner);
    return json({ removed: written.result }, 200);
  };

  return async ({ request, clientAddress }) => {
    const url = new URL(request.url);
    if (!url.pathname.startsWith(ADMIN_PREFIX)) {
      return undefined;
    }
    // A file's body is its raw bytes (5.2): its NIP-98 payload hashes the bytes, not text.
    const binary = request.method === 'POST' && BINARY_PATHS.includes(url.pathname);
    const bytes = binary ? new Uint8Array(await request.arrayBuffer()) : new Uint8Array();
    const body = request.method === 'GET' || binary ? '' : await request.text();
    const auth = checkNip98({
      header: request.headers.get('authorization'),
      method: request.method,
      publicUrl: `${publicBase}${url.pathname}${url.search}`,
      body: binary ? bytes : body,
      now: now(),
    });
    if (!auth.ok) {
      return json({ error: 'unauthorized', reason: auth.reason }, 401);
    }
    // Kept past the last second the authorization is valid in (created_at + window), with one
    // more window of slack for a sweeping instance whose clock runs ahead, so it is never accepted twice.
    const authExpiry = Math.max(auth.event.created_at, now()) + 2 * AUTH_WINDOW_SECS + 1;
    if (!(await deps.directory.recordAuthId(auth.event.id, authExpiry))) {
      return json({ error: 'unauthorized', reason: 'replay' }, 401);
    }
    const route = `${request.method} ${url.pathname}`;
    const { storefront } = deps;
    if (CATALOG_KEY_ROUTES.includes(route)) {
      if (storefront === undefined) {
        return json({ error: 'not_found' }, 404);
      }
      // O's own store; else K names the store (`?store=<O>`) and must be the key that store's
      // config names and its 30497 authorizes (N11). Several stores may name one K: it is never
      // resolved from K alone.
      const ownStore = await deps.directory.store(auth.pubkey);
      if (ownStore !== undefined) {
        if ((await deps.directory.shopifyHold(ownStore.owner)).onboarding) {
          return json({ error: 'shopify_onboarding' }, 409);
        }
        return schemaRoute(storefront, ownStore.owner, route, body);
      }
      const named = url.searchParams.get('store')?.toLowerCase();
      const namedSide =
        named !== undefined && HEX_PUBKEY_RE.test(named) ? storefront.sideFor(named) : undefined;
      if (named === undefined || namedSide?.productKey !== auth.pubkey) {
        return json({ error: 'no_store' }, 404);
      }
      return schemaRoute(storefront, named, route, body);
    }
    const owner = auth.pubkey;
    // A store in an unfinished Shopify onboarding is refused everywhere here, so nothing is
    // stored, chosen or activated for it before the app finishes (askr-shopify 3.1).
    if ((await deps.directory.shopifyHold(owner)).onboarding) {
      return json({ error: 'shopify_onboarding' }, 409);
    }
    if (route === 'POST /v1/admin/store/recover') {
      return recover(owner, body, clientAddress);
    }
    if (route === 'POST /v1/admin/store') {
      // Onboarding (7.3): anyone may create a store, which starts pending (K19). Opening an
      // existing one is free; a new one counts per client address, so fresh keys cannot fill
      // the database with pending stores.
      const created =
        body.trim() === ''
          ? { success: true as const, data: {} }
          : CreateRequestSchema.safeParse(parseJson(body));
      if (!created.success) {
        return json({ error: 'bad_request' }, 400);
      }
      const existing = await deps.directory.store(owner);
      if (existing !== undefined) {
        return json(await view(existing), 200);
      }
      // A key a store moved away from never opens a store again: its embeds lead to the new one.
      if (await deps.directory.wasMoved(owner)) {
        return json({ error: 'moved' }, 409);
      }
      if (!storesPerIp.hit(ipKey(clientAddress), now() * 1000)) {
        return json({ error: 'rate_limited' }, 429);
      }
      const store = await deps.directory.createStore(owner, now());
      if (created.data.email !== undefined) {
        await deps.directory.setContactEmail(owner, created.data.email);
      }
      return json(await view(store), 200);
    }
    const store = await deps.directory.store(owner);
    if (store === undefined) {
      // A key the store moved away from: its admin says where to go, or how to take it back.
      return (await deps.directory.wasMoved(owner))
        ? json({ error: 'moved' }, 409)
        : json({ error: 'no_store' }, 404);
    }
    // Any call of the store's owner shows someone runs the store (S3).
    await storefront?.directory.touchStorefront(owner, now());
    if (route === 'GET /v1/admin/store') {
      return json(await view(store), 200);
    }
    // While the Shopify app's delegate manages the store, nothing here writes its settings,
    // products, policies, connector or keys: an older admin, CLI or MCP fails loudly instead of
    // taking the store away from the app (askr-shopify 5.3).
    if (MANAGED_BY_DELEGATE_ROUTES.has(route) || POLICY_PATH_RE.test(url.pathname)) {
      if ((await deps.directory.shopifyHold(owner)).delegated && request.method !== 'GET') {
        return json({ error: 'managed_by_delegate' }, 409);
      }
    }
    if (route === 'GET /v1/admin/storefront') {
      return storefront === undefined
        ? json({ error: 'not_found' }, 404)
        : json(await storefrontView(storefront, owner), 200);
    }
    if (route === 'PUT /v1/admin/schema') {
      return storefront === undefined
        ? json({ error: 'not_found' }, 404)
        : publishSchema(storefront, store, body);
    }
    if (route === 'POST /v1/admin/storefront/verify-site') {
      return storefront === undefined
        ? json({ error: 'not_found' }, 404)
        : verifySite(storefront, owner, body, clientAddress);
    }
    if (route === 'PUT /v1/admin/storefront/slug' || route === 'DELETE /v1/admin/storefront/slug') {
      if (storefront === undefined) {
        return json({ error: 'not_found' }, 404);
      }
      // Only a store that is served may hold a slug: pending stores cost nothing to make.
      if (store.status !== 'active' && request.method === 'PUT') {
        return json({ error: 'inactive' }, 409);
      }
      return slugRoute(storefront, owner, request.method, body, clientAddress);
    }
    if (
      url.pathname === '/v1/admin/media' ||
      url.pathname.startsWith('/v1/admin/media/') ||
      url.pathname === '/v1/admin/uploads'
    ) {
      return storefront === undefined
        ? json({ error: 'not_found' }, 404)
        : mediaRoute(storefront, store, request.method, url.pathname, bytes);
    }
    const translationPath = TRANSLATION_PATH_RE.exec(url.pathname);
    if (translationPath !== null && (request.method === 'GET' || request.method === 'PUT')) {
      return storefront === undefined
        ? json({ error: 'not_found' }, 404)
        : translationRoute(storefront, owner, request.method, translationPath[1] ?? '', body);
    }
    if (url.pathname === '/v1/admin/imports' || url.pathname.startsWith('/v1/admin/imports/')) {
      return storefront === undefined
        ? json({ error: 'not_found' }, 404)
        : importRoute(storefront, store, request.method, url.pathname, body);
    }
    if (url.pathname === '/v1/admin/qr-codes' || url.pathname.startsWith('/v1/admin/qr-codes/')) {
      return storefront === undefined
        ? json({ error: 'not_found' }, 404)
        : qrRoute(storefront, store, request.method, url.pathname, body);
    }
    if (route === 'POST /v1/admin/store/events') {
      return storeEvents(store, body);
    }
    if (route === 'POST /v1/admin/store/plan') {
      return choosePlan(store, body);
    }
    if (route === 'POST /v1/admin/billing/checkout' || route === 'POST /v1/admin/billing/portal') {
      // A store linked to a Shopify shop is billed through Shopify, whatever its tier (3.6).
      if ((await deps.directory.shopifyHold(owner)).linked) {
        return json({ error: 'shopify_billing' }, 409);
      }
      if (deps.billing === undefined) {
        return json({ error: 'billing_unavailable' }, 503);
      }
      return route === 'POST /v1/admin/billing/checkout'
        ? deps.billing.checkout(owner, body)
        : deps.billing.portal(owner, body);
    }
    if (route === 'GET /v1/admin/store/events') {
      // The read-back (7.3): a store that is not active has nothing on the relay yet, nor has an
      // active one whose events are still being published, so its admin shows the events O signed
      // from here. Only the caller's own store; the admin checks each
      // signature and author as it does the relay's.
      return json(await deps.directory.storedEvents(owner, MAX_READ_BACK_BYTES), 200);
    }
    if (route === 'GET /v1/admin/store/moved-settings') {
      // The private part of the settings the old owner key signed, which only A can read now that
      // the old key is gone: the admin signs it again as the new owner (K21).
      const moved = await deps.directory.movedFrom(owner);
      if (moved === undefined) {
        return json({ error: 'not_found' }, 404);
      }
      const config = moved.config === null ? undefined : parseConfig(moved.config);
      // Sealed for the A it names: the current one, or the next while a rotation was under way.
      const next = await deps.directory.nextAssistantSecret(owner);
      const keys =
        next === undefined ? [store.assistantSecretKey] : [store.assistantSecretKey, next];
      const privatePart =
        config === undefined
          ? undefined
          : keys.map((key) => decryptPrivateConfig(config, key)).find((part) => part !== undefined);
      // The key that signed them: the one moved from, or an earlier key of this store when that one
      // signed nothing. Any other signer is not this store's, and the settings are not given.
      const former = await deps.directory.formerOwners(owner);
      const signedBy =
        moved.config !== null && former.includes(moved.config.pubkey) ? moved.config.pubkey : null;
      return json(
        {
          from: moved.from,
          signedBy,
          config: signedBy === null ? null : moved.config,
          private: signedBy === null ? null : (privatePart ?? null),
        },
        200,
      );
    }
    if (route === 'PUT /v1/admin/store/contact') {
      const parsed = ContactRequestSchema.safeParse(parseJson(body));
      if (!parsed.success) {
        return json({ error: 'bad_email' }, 400);
      }
      await deps.directory.setContactEmail(owner, parsed.data.email ?? undefined);
      return json(await view(store), 200);
    }
    if (route === 'POST /v1/admin/store/assistant/rotate') {
      return json({ nextAssistant: await deps.directory.beginRotation(owner) }, 200);
    }
    // A connector the Shopify app manages follows the shop: it goes with the app, never by hand
    // (askr-shopify 5.3).
    const managed =
      (route === 'PUT /v1/admin/connector' || route === 'DELETE /v1/admin/connector') &&
      (await deps.directory.connector(owner))?.via === 'shopify_app';
    if (managed) {
      return json({ error: 'shopify_managed' }, 409);
    }
    if (route === 'PUT /v1/admin/connector') {
      const parsed = ConnectorRequestSchema.safeParse(parseJson(body));
      // A shop's address in one form, as the config holds it: the same shop typed another way
      // (a final slash, capitals) is no new shop and keeps syncing on.
      const url =
        parsed.success && parsed.data.platform !== 'google'
          ? httpsShopIdentity(parsed.data.url)
          : parsed.data?.url;
      if (!parsed.success || url === undefined) {
        return json({ error: 'bad_request' }, 400);
      }
      await deps.directory.setConnector(owner, {
        platform: parsed.data.platform,
        url,
        ...(parsed.data.currency === undefined ? {} : { currency: parsed.data.currency }),
        importPolicies: parsed.data.importPolicies ?? true,
      });
      await deps.connectors.refresh();
      return json({ connector: await deps.directory.connector(owner) }, 200);
    }
    if (route === 'POST /v1/admin/connector/disable') {
      // A pause: the connector stays as set up, and is turned on again after a preview, as at first.
      if (!(await deps.directory.disableConnector(owner))) {
        return json({ error: 'no_connector' }, 404);
      }
      await deps.connectors.refresh();
      return json({ connector: await deps.directory.connector(owner) }, 200);
    }
    if (route === 'DELETE /v1/admin/connector') {
      await deps.directory.removeConnector(owner);
      await deps.connectors.refresh();
      return json({ connector: null }, 200);
    }
    const connectorAction =
      route === 'POST /v1/admin/connector/preview' || route === 'POST /v1/admin/connector/enable';
    if (connectorAction) {
      // Only an active store is synced by connectors (K19).
      if (store.status !== 'active' || store.tier === undefined) {
        return json({ error: 'inactive' }, 409);
      }
      const connector = await deps.directory.connector(owner);
      if (connector === undefined) {
        return json({ error: 'no_connector' }, 404);
      }
      if (route === 'POST /v1/admin/connector/enable') {
        await deps.directory.enableConnector(owner);
        await deps.connectors.refresh();
        deps.connectors.runNow(owner);
        return json({ connector: await deps.directory.connector(owner) }, 200);
      }
      // The first import's preview (7.4): what a sync would publish, nothing published; one per
      // store at a time on any instance, under the catalog sync's guard.
      const { maxProducts } = store.tier;
      const previewed = await withSyncGuard(owner, async (_holder, release) => {
        try {
          const result = await deps.connectors.sync(store, connector, {
            dryRun: true,
            maxProducts,
          });
          return json({ result }, 200);
        } finally {
          await release();
        }
      });
      return previewed ?? json({ error: 'sync_running' }, 409);
    }
    const policyPath = POLICY_PATH_RE.exec(url.pathname);
    const isWrite =
      route === 'POST /v1/admin/catalog' ||
      (policyPath !== null && (request.method === 'PUT' || request.method === 'DELETE'));
    if (!isWrite) {
      return json({ error: 'not_found' }, 404);
    }
    // Only an active store publishes through the server K (K19).
    if (store.status !== 'active') {
      return json({ error: 'inactive' }, 409);
    }
    if (policyPath?.[1] !== undefined) {
      return policy(store, request.method, policyPath[1], body);
    }
    return catalog(store, body);
  };
}
