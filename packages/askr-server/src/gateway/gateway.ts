import { createHmac } from 'node:crypto';
import {
  STOREFRONT_ORIGIN,
  type StoreConfig,
  buildTicket,
  checkTicket,
  parseAddress,
} from '@elisym/askr';
import { HEX_PUBKEY_RE } from '@elisym/commerce';
import type { NostrEvent } from 'nostr-tools';
import { finalizeEvent, getPublicKey } from 'nostr-tools/pure';
import * as z from 'zod';
import { CLIENT_HEX_LENGTH, CLIENT_TAG, SRC_TAG, STOREFRONT_TAG } from '../constants';
import type { ServerState } from '../state/types';
import type { StoreSide } from '../worker/catalog-loader';
import { WindowLimiter, ipKey, personKey } from './limits';
import { type EarlierWidget, type WidgetBundle, pinnedIdOf } from './widget';

/** Tickets per IP (or IPv6 /64) per minute. */
const TICKETS_PER_IP_PER_MINUTE = 20;
const CLICKS_PER_IP_PER_MINUTE = 60;
/** Database lookups of earlier pinned bundles per IP per minute (a bundle in memory is never limited). */
const EARLIER_WIDGETS_PER_IP_PER_MINUTE = 60;
const MINUTE_MS = 60_000;
const SECS_PER_DAY = 86_400;

/**
 * The client a ticket names: a keyed hash of the visitor's person key (IPv4, or IPv6 /56) and the
 * UTC day the ticket is issued, so the worker can count one person's asks across sessions and
 * stores (under that same issue day) without the address ever leaving the gateway or being
 * linkable from one day to the next.
 */
export function clientOf(gatewaySecretKey: Uint8Array, ip: string, nowSecs: number): string {
  return createHmac('sha256', gatewaySecretKey)
    .update(`askr-client:${Math.floor(nowSecs / SECS_PER_DAY)}:${ip}`)
    .digest('hex')
    .slice(0, CLIENT_HEX_LENGTH);
}
const MAX_BODY_BYTES = 16 * 1024;
/** Short, so a widget release reaches every store's site within minutes. */
const WIDGET_MAX_AGE_SECS = 300;
/** A pinned bundle never changes under its path (6). */
const PINNED_WIDGET_MAX_AGE_SECS = 365 * 24 * 60 * 60;
/** Where the admin reads the current bundle's pinned path and SRI value (6, 7.3). */
export const WIDGET_INFO_PATH = '/v1/widget';
/** `GET /v1/schema/<owner>/<schemaHash>`: a store's effective schema by its hash (4.1). */
const SCHEMA_PATH_RE = /^\/v1\/schema\/([0-9a-f]{64})\/([0-9a-f]{64})$/;
const SCHEMA_MAX_AGE_SECS = 365 * 24 * 60 * 60;

/**
 * The effective schema at its hash (4.1, N25): immutable under its path, so cached for good
 * and readable from any merchant origin (it is public); a hash that is not current is 404.
 */
function schemaFile(
  sideFor: (owner: string) => StoreSide | undefined,
  pathname: string,
): Response | undefined {
  const match = SCHEMA_PATH_RE.exec(pathname);
  if (match === null) {
    return undefined;
  }
  const [, owner, hash] = match;
  const side = owner === undefined ? undefined : sideFor(owner);
  if (side === undefined || side.schema.hash !== hash) {
    return new Response(JSON.stringify({ error: 'not_found' }), {
      status: 404,
      headers: {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        'access-control-allow-origin': '*',
      },
    });
  }
  const { fields, undefinedStrict } = side.schema.schema;
  return new Response(JSON.stringify({ hash, schema: { fields, undefinedStrict } }), {
    status: 200,
    headers: {
      'content-type': 'application/json',
      'cache-control': `public, max-age=${SCHEMA_MAX_AGE_SECS}, immutable`,
      'access-control-allow-origin': '*',
      'x-content-type-options': 'nosniff',
    },
  });
}

const SessionRequestSchema = z.object({
  store: z.string().regex(HEX_PUBKEY_RE),
  visitor: z.string().regex(HEX_PUBKEY_RE),
  /** The QR code the visitor came by (3); anything else is ignored, never refused. */
  src: z.string().max(64).optional(),
});
const SRC_RE = /^[a-z2-7]{8}$/;

const ClickRequestSchema = z.object({
  ticket: z.object({
    id: z.string(),
    pubkey: z.string(),
    created_at: z.number().int(),
    kind: z.number().int(),
    tags: z.array(z.array(z.string())),
    content: z.string(),
    sig: z.string(),
  }),
  address: z.string().max(512),
  /** Absent from a widget older than add to cart counting: a link open. */
  kind: z.enum(['link', 'cart']).optional(),
});

export interface GatewayDeps {
  state: ServerState;
  /** G's secret key: signs tickets. */
  gatewaySecretKey: Uint8Array;
  /** The store's current config (30496), as the worker's catalog cache reads it. */
  configFor: (owner: string) => StoreConfig | undefined;
  /** An active store read in full that has nothing to serve (no config, or one naming another assistant). */
  isUnservable: (owner: string) => boolean;
  /**
   * Whether an address is a listing in the store's cached catalog: only those
   * clicks are counted, so the counter cannot be grown with made-up addresses.
   */
  isListed: (owner: string, address: string) => boolean;
  /** The widget this server serves; absent means none is served here. */
  widget?: WidgetSource;
  /** A loaded store's effective schema (4.1); absent: `/v1/schema` is not served. */
  sideFor?: (owner: string) => StoreSide | undefined;
  /**
   * The store's live storefront page (`https://askr.elisym.network/s/<slug>`): its config turns it
   * on, a slug is set and it is not taken down (2.4). Absent: no store has one.
   */
  storefrontBaseFor?: (owner: string) => string | undefined;
  /** The store an active QR code belongs to (3); absent: no `src` is put in tickets. */
  qrCodeOwner?: (id: string) => Promise<string | undefined>;
  now?: () => number;
}

/**
 * The built `widget.js` (6): served at the moving `GET /widget.js` and at its
 * pinned path, with the earlier bundles any server served at theirs.
 */
export interface WidgetSource {
  current: WidgetBundle;
  /** An earlier bundle by its pinned id; `mayQuery` is asked before a lookup reaches the database. */
  earlier: (id: string, mayQuery: () => boolean) => Promise<EarlierWidget>;
}

const WIDGET_HEADERS = {
  'content-type': 'text/javascript; charset=utf-8',
  'cross-origin-resource-policy': 'cross-origin',
  'x-content-type-options': 'nosniff',
};

/**
 * A pinned bundle: cached for good and readable cross-origin, so a page
 * loading it with `crossorigin="anonymous"` can check its `integrity`.
 */
function pinnedWidget(script: string): Response {
  return new Response(script, {
    status: 200,
    headers: {
      ...WIDGET_HEADERS,
      'cache-control': `public, max-age=${PINNED_WIDGET_MAX_AGE_SECS}, immutable`,
      'access-control-allow-origin': '*',
    },
  });
}

export interface GatewayRequest {
  request: Request;
  /** The client address as the HTTP server saw it (behind the proxy: the forwarded one). */
  clientAddress: string;
}

function json(body: unknown, status: number, origin?: string): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      ...(origin ? { 'access-control-allow-origin': origin, vary: 'origin' } : {}),
    },
  });
}

async function readJson(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * The gateway (3): `POST /v1/session` issues a session ticket signed by G to a
 * widget on an allowed origin of an active store with budget left, under
 * per-IP and per-store limits; `POST /v1/click` counts a handoff (advisory).
 */
export function createGateway(deps: GatewayDeps): (input: GatewayRequest) => Promise<Response> {
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const gatewayKey = getPublicKey(deps.gatewaySecretKey);
  const ticketsPerIp = new WindowLimiter(TICKETS_PER_IP_PER_MINUTE, MINUTE_MS);
  const ticketsPerStore = new WindowLimiter(0, MINUTE_MS);
  const clicksPerIp = new WindowLimiter(CLICKS_PER_IP_PER_MINUTE, MINUTE_MS);
  const earlierWidgetsPerIp = new WindowLimiter(EARLIER_WIDGETS_PER_IP_PER_MINUTE, MINUTE_MS);

  /** A widget path's answer for GET, or HEAD with its headers and no body; undefined for another path. */
  const widgetFile = async (
    widget: WidgetSource,
    clientAddress: string,
    pathname: string,
  ): Promise<Response | undefined> => {
    if (pathname === '/widget.js') {
      return new Response(widget.current.script, {
        status: 200,
        headers: { ...WIDGET_HEADERS, 'cache-control': `public, max-age=${WIDGET_MAX_AGE_SECS}` },
      });
    }
    if (pathname === WIDGET_INFO_PATH) {
      return new Response(
        JSON.stringify({ path: widget.current.path, integrity: widget.current.integrity }),
        {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'cache-control': 'no-cache',
            'access-control-allow-origin': '*',
          },
        },
      );
    }
    const pinnedId = pinnedIdOf(pathname);
    if (pinnedId === undefined) {
      return undefined;
    }
    if (pinnedId === widget.current.id) {
      return pinnedWidget(widget.current.script);
    }
    const earlier = await widget.earlier(pinnedId, () =>
      earlierWidgetsPerIp.hit(ipKey(clientAddress), now() * 1000),
    );
    if (earlier.state === 'limited') {
      return json({ error: 'rate_limited' }, 429);
    }
    return earlier.state === 'found' ? pinnedWidget(earlier.script) : undefined;
  };

  /**
   * The page's origin when the store allows it: one of its config origins, or the storefront
   * origin while its storefront is live (M5).
   */
  const allowedOrigin = (
    owner: string | undefined,
    config: StoreConfig | undefined,
    origin: string | null,
  ): string | undefined => {
    if (config === undefined || origin === null || owner === undefined) {
      return undefined;
    }
    if (config.origins.includes(origin)) {
      return origin;
    }
    return origin === STOREFRONT_ORIGIN && deps.storefrontBaseFor?.(owner) !== undefined
      ? origin
      : undefined;
  };

  const session = async ({ request, clientAddress }: GatewayRequest): Promise<Response> => {
    const parsed = SessionRequestSchema.safeParse(await readJson(request));
    if (!parsed.success) {
      return json({ error: 'bad_request' }, 400);
    }
    const { store: owner, visitor, src } = parsed.data;
    // Refusals are readable by the page (no data, no credentials), so the widget shows its unavailable state instead of retrying.
    const requestOrigin = request.headers.get('origin') ?? undefined;
    const nowSecs = now();
    if (!ticketsPerIp.hit(ipKey(clientAddress), nowSecs * 1000)) {
      return json({ error: 'rate_limited' }, 429, requestOrigin);
    }
    const record = await deps.state.store(owner);
    if (record === undefined) {
      // A store whose owner key was replaced (K21): the widget follows it once it has checked the
      // new owner's own config lists this page; an older widget reads it as unavailable.
      const moved = await deps.state.movedTo(owner);
      return moved === undefined
        ? json({ error: 'forbidden' }, 403, requestOrigin)
        : json({ unavailable: true, reason: 'moved', moved, contact: null }, 410, requestOrigin);
    }
    // Only active stores are leased, so a store that is not has no config here (3, 4.1).
    if (record.status !== 'active' || record.tier === undefined) {
      return json({ unavailable: true, reason: 'inactive', contact: null }, 503, requestOrigin);
    }
    const config = deps.configFor(owner);
    if (config === undefined) {
      if (deps.isUnservable(owner)) {
        return json({ unavailable: true, reason: 'inactive', contact: null }, 503, requestOrigin);
      }
      // Active but its catalog is not loaded yet (a relay outage at boot): the widget retries later.
      return json({ error: 'not_ready' }, 503, requestOrigin);
    }
    const origin = allowedOrigin(owner, config, request.headers.get('origin'));
    // The storefront origin also needs the store's record to say the slug is live: a takedown
    // or rename reaches the catalog only at its next reload.
    if (
      origin === undefined ||
      (origin === STOREFRONT_ORIGIN &&
        !config.origins.includes(origin) &&
        record.storefrontSlug === undefined)
    ) {
      return json({ error: 'forbidden' }, 403, requestOrigin);
    }
    if (!ticketsPerStore.hit(owner, nowSecs * 1000, record.tier.ticketsPerStorePerMinute)) {
      return json({ error: 'rate_limited' }, 429, origin);
    }
    if (await deps.state.budgetExhausted(owner, nowSecs)) {
      return json(
        { unavailable: true, reason: 'budget', contact: config.contact ?? null },
        503,
        origin,
      );
    }
    // After the per-IP limiter and the store checks (M13): a `src` costs a lookup only then, and
    // counts only as an active code of this very store.
    const codeOwner =
      src !== undefined && SRC_RE.test(src) ? await deps.qrCodeOwner?.(src) : undefined;
    const entry = codeOwner !== undefined && codeOwner === owner ? src : undefined;
    const template = buildTicket({ visitor, store: owner, now: nowSecs });
    if (entry !== undefined) {
      template.tags.push([SRC_TAG, entry]);
    }
    if (origin === STOREFRONT_ORIGIN && !config.origins.includes(origin)) {
      template.tags.push([STOREFRONT_TAG, '1']);
    }
    // The worker counts asks per client per day across sessions and stores (anti-abuse per person).
    template.tags.push([
      CLIENT_TAG,
      clientOf(deps.gatewaySecretKey, personKey(clientAddress), nowSecs),
    ]);
    const ticket = finalizeEvent(template, deps.gatewaySecretKey);
    // The widget fetches the schema by this hash (4.1); null: the store has no fields.
    const side = deps.sideFor?.(owner);
    const schemaHash =
      side !== undefined && side.schema.schema.fields.length > 0 ? side.schema.hash : null;
    // Product pages of a store without a site of its own are on the storefront (2.3).
    const storefrontBase = deps.storefrontBaseFor?.(owner) ?? null;
    return json(
      {
        ticket,
        assistant: config.assistant,
        branding: record.tier.branding,
        schemaHash,
        storefrontBase,
      },
      200,
      origin,
    );
  };

  const click = async ({ request, clientAddress }: GatewayRequest): Promise<Response> => {
    const parsed = ClickRequestSchema.safeParse(await readJson(request));
    if (!parsed.success) {
      return json({ error: 'bad_request' }, 400);
    }
    const ticket: NostrEvent = parsed.data.ticket;
    const owner = ticket.tags.find((tag) => tag[0] === 'store')?.[1];
    const visitor = ticket.tags.find((tag) => tag[0] === 'p')?.[1];
    const config = owner === undefined ? undefined : deps.configFor(owner);
    const origin = allowedOrigin(owner, config, request.headers.get('origin'));
    if (owner === undefined || visitor === undefined || origin === undefined) {
      return json({ error: 'forbidden' }, 403);
    }
    // The limit runs before the signature check, so the gateway's CPU is bounded per IP too.
    if (!clicksPerIp.hit(ipKey(clientAddress), now() * 1000)) {
      return json({ error: 'rate_limited' }, 429, origin);
    }
    // An expired ticket still counts: a visitor may click a card long after the last ask, and clicks are advisory.
    const check = checkTicket(ticket, {
      gatewayKeys: [gatewayKey],
      store: owner,
      sender: visitor,
      now: now(),
    });
    const address = parseAddress(parsed.data.address);
    if (check === 'invalid' || address === undefined) {
      return json({ error: 'forbidden' }, 403, origin);
    }
    if (deps.isListed(owner, parsed.data.address)) {
      await deps.state.countClick(owner, parsed.data.address, parsed.data.kind ?? 'link', now());
    }
    return new Response(null, {
      status: 204,
      headers: { 'access-control-allow-origin': origin, vary: 'origin' },
    });
  };

  return async (input) => {
    const url = new URL(input.request.url);
    if (input.request.method === 'OPTIONS') {
      const origin = input.request.headers.get('origin');
      return new Response(null, {
        status: 204,
        headers: {
          ...(origin ? { 'access-control-allow-origin': origin, vary: 'origin' } : {}),
          'access-control-allow-methods': 'POST',
          'access-control-allow-headers': 'content-type',
          'access-control-max-age': '600',
        },
      });
    }
    const { widget } = deps;
    const method = input.request.method;
    if ((method === 'GET' || method === 'HEAD') && widget !== undefined) {
      const served = await widgetFile(widget, input.clientAddress, url.pathname);
      if (served !== undefined) {
        return method === 'HEAD'
          ? new Response(null, { status: served.status, headers: served.headers })
          : served;
      }
    }
    if ((method === 'GET' || method === 'HEAD') && deps.sideFor !== undefined) {
      const served = schemaFile(deps.sideFor, url.pathname);
      if (served !== undefined) {
        return method === 'HEAD'
          ? new Response(null, { status: served.status, headers: served.headers })
          : served;
      }
    }
    if (input.request.method === 'POST' && url.pathname === '/v1/session') {
      return session(input);
    }
    if (input.request.method === 'POST' && url.pathname === '/v1/click') {
      return click(input);
    }
    return json({ error: 'not_found' }, 404);
  };
}
