import {
  ASKR_API_BASE,
  type EffectiveFieldSchema,
  FIELD_SCHEMA_D_TAG,
  KIND_FIELD_SCHEMA,
  parseFieldSchema,
} from '@elisym/askr';
import { HEX_PUBKEY_RE, isEventShaped } from '@elisym/commerce';
import type { NostrEvent } from 'nostr-tools';

export interface SessionGrant {
  ticket: NostrEvent;
  /** The assistant key A the gateway names: compared with the config's `assistant`. */
  assistant: string;
  /** False when the store's tier drops the "by Askr" line; absent means shown. */
  branding: boolean;
  /** The hash of the store's effective field schema (4.1); absent: the store has no fields. */
  schemaHash?: string;
  /** `https://askr.elisym.network/s/<slug>` when the store's storefront is live (2.3). */
  storefrontBase?: string;
}

/** A store's effective schema by its hash (4.1, N25): `missing` when that hash is not current. */
export type SchemaResult =
  | { kind: 'found'; schema: EffectiveFieldSchema }
  | { kind: 'missing' }
  | { kind: 'error' };

/**
 * `unavailable`: the gateway refused the store (not active, origin not
 * allowed, budget exhausted): the widget shows the unavailable state (3).
 * `error`: anything else (network, rate limit, a malformed reply): try later.
 */
export type SessionResult =
  | { kind: 'granted'; grant: SessionGrant }
  /** The store's owner key was replaced (K21): the client checks the new one before following. */
  | { kind: 'moved'; owner: string }
  | { kind: 'unavailable' }
  | { kind: 'error' };

/** What a handoff click was: a product link opened, or an add to cart pressed. */
export type ClickKind = 'link' | 'cart';

/** The Askr gateway (3). Injectable, so tests can drive grants and refusals. */
export interface Gateway {
  /** `src`: the QR code the visitor came by (3), kept for the tab. */
  openSession: (store: string, visitor: string, src?: string) => Promise<SessionResult>;
  fetchSchema: (store: string, hash: string) => Promise<SchemaResult>;
  /** Advisory handoff count; failures are ignored. */
  reportClick: (ticket: NostrEvent, address: string, kind: ClickKind) => Promise<void>;
}

const SHA256_RE = /^[0-9a-f]{64}$/;
/** Storefront pages are only ever on Askr's own origin (2.3). */
const STOREFRONT_PAGES = 'https://askr.elisym.network/s/';

/**
 * The schema the server answers, read through the event parser: one bad field is dropped alone,
 * as everywhere else, and sticky strict names without a definition stay unknown (4.1).
 */
export function readSchema(body: unknown): EffectiveFieldSchema | undefined {
  const schema: unknown =
    typeof body === 'object' && body !== null ? Reflect.get(body, 'schema') : undefined;
  if (typeof schema !== 'object' || schema === null) {
    return undefined;
  }
  const parsed = parseFieldSchema({
    kind: KIND_FIELD_SCHEMA,
    tags: [['d', FIELD_SCHEMA_D_TAG]],
    content: JSON.stringify({ v: 1, fields: Reflect.get(schema, 'fields') }),
  });
  const undefinedStrict: unknown = Reflect.get(schema, 'undefinedStrict');
  if (parsed === undefined) {
    return undefined;
  }
  return {
    fields: parsed.fields,
    undefinedStrict: Array.isArray(undefinedStrict)
      ? undefinedStrict.filter((name): name is string => typeof name === 'string')
      : [],
  };
}

/** HTTP statuses the gateway answers a refused store with. */
const REFUSED_STATUSES: readonly number[] = [403];

function readGrant(body: unknown): SessionGrant | undefined {
  if (typeof body !== 'object' || body === null) {
    return undefined;
  }
  const record: Record<string, unknown> = { ...body };
  const { ticket, assistant, branding, schemaHash, storefrontBase } = record;
  if (!isEventShaped(ticket) || typeof assistant !== 'string' || !HEX_PUBKEY_RE.test(assistant)) {
    return undefined;
  }
  return {
    ticket,
    assistant,
    branding: branding !== false,
    ...(typeof schemaHash === 'string' && SHA256_RE.test(schemaHash) ? { schemaHash } : {}),
    ...(typeof storefrontBase === 'string' && storefrontBase.startsWith(STOREFRONT_PAGES)
      ? { storefrontBase }
      : {}),
  };
}

/** The new owner key a moved store's answer names, hex. */
function movedOwner(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) {
    return undefined;
  }
  const moved: unknown = Reflect.get(body, 'moved');
  return typeof moved === 'string' && HEX_PUBKEY_RE.test(moved) ? moved : undefined;
}

function saysUnavailable(body: unknown): boolean {
  return typeof body === 'object' && body !== null && Reflect.get(body, 'unavailable') === true;
}

async function readJson(response: Response): Promise<unknown> {
  try {
    const body: unknown = await response.json();
    return body;
  } catch {
    return undefined;
  }
}

/** The gateway over `fetch`: `POST /v1/session` and `POST /v1/click` (3). */
export function httpGateway(
  base: string = ASKR_API_BASE,
  fetchImpl: typeof fetch = fetch,
): Gateway {
  return {
    async openSession(store, visitor, src) {
      let response: Response;
      try {
        response = await fetchImpl(`${base}/v1/session`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ store, visitor, ...(src === undefined ? {} : { src }) }),
          credentials: 'omit',
        });
      } catch {
        return { kind: 'error' };
      }
      const body = await readJson(response);
      const moved = movedOwner(body);
      if (moved !== undefined && moved !== store) {
        return { kind: 'moved', owner: moved };
      }
      if (saysUnavailable(body) || REFUSED_STATUSES.includes(response.status)) {
        return { kind: 'unavailable' };
      }
      const grant = response.ok ? readGrant(body) : undefined;
      return grant ? { kind: 'granted', grant } : { kind: 'error' };
    },
    async fetchSchema(store, hash) {
      let response: Response;
      try {
        response = await fetchImpl(`${base}/v1/schema/${store}/${hash}`, { credentials: 'omit' });
      } catch {
        return { kind: 'error' };
      }
      if (response.status === 404) {
        return { kind: 'missing' };
      }
      const schema = response.ok ? readSchema(await readJson(response)) : undefined;
      return schema === undefined ? { kind: 'error' } : { kind: 'found', schema };
    },
    async reportClick(ticket, address, kind) {
      try {
        await fetchImpl(`${base}/v1/click`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ticket, address, kind }),
          credentials: 'omit',
          keepalive: true,
        });
      } catch {
        return;
      }
    },
  };
}
