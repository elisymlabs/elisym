import { npubEncode } from 'nostr-tools/nip19';
import { FETCH_TIMEOUT_MS, MAX_VERIFICATION_BYTES } from './constants';
import { FetchGuardError } from './fetch-guard';
import { metaContents } from './html';
import { type ShopHttp, ShopRateLimitedError } from './http';

export const VERIFICATION_META_NAME = 'askr-verification';
export const WELL_KNOWN_PATH = '/.well-known/askr';

export type VerificationFailureReason =
  /** A feed product links to an origin the store's config does not list. */
  | 'not_configured'
  /** Neither the meta tag nor `/.well-known/askr` names the owner. */
  | 'not_found'
  /** Neither page could be read. */
  | 'fetch_failed'
  /**
   * Neither the home page nor `/.well-known/askr` could be read, and at
   * least one refused the connector (401, 403, 429 or 503): most often a bot
   * check in front of the whole shop, so neither proof can be seen.
   */
  | 'blocked';

export interface VerificationFailure {
  origin: string;
  reason: VerificationFailureReason;
}

type PageRead =
  | { kind: 'page'; body: string }
  | { kind: 'missing' }
  /** Refused; `rateLimited` when the answer was 429 "too many requests". */
  | { kind: 'blocked'; rateLimited: boolean }
  | { kind: 'failed' };

/** Statuses a bot check or a locked site answers with: the page is there, the reader is refused. */
const REFUSED_STATUSES = new Set([401, 403, 429, 503]);

/**
 * A page of `origin` itself: a 200 whose final URL (after redirects) is still
 * on `origin`. A redirect to another origin proves nothing about this one.
 */
async function readOwnPage(http: ShopHttp, origin: string, path: string): Promise<PageRead> {
  try {
    const response = await http.get(`${origin}${path}`, {
      maxBytes: MAX_VERIFICATION_BYTES,
      timeoutMs: FETCH_TIMEOUT_MS,
      accept: 'text/html, text/plain',
    });
    if (new URL(response.url).origin !== origin) {
      return { kind: 'missing' };
    }
    if (REFUSED_STATUSES.has(response.status)) {
      return { kind: 'blocked', rateLimited: response.status === 429 };
    }
    if (response.status !== 200) {
      return { kind: 'missing' };
    }
    return { kind: 'page', body: response.body };
  } catch (error) {
    if (error instanceof FetchGuardError) {
      return { kind: 'failed' };
    }
    throw error;
  }
}

/**
 * A well-known file is a few lines, one of them the npub alone. Anything larger
 * is no such file: a shop that answers every unknown path with a page (an SPA
 * catch-all, a soft 404) would otherwise prove whatever npub its page shows.
 */
const MAX_WELL_KNOWN_BYTES = 1024;

function wellKnownNames(body: string, npub: string): boolean {
  return (
    new TextEncoder().encode(body).length <= MAX_WELL_KNOWN_BYTES &&
    body.split(/\r?\n/u).some((line) => line.trim() === npub)
  );
}

/**
 * Domain verification (7.4): `/.well-known/askr` with the owner's npub on a
 * line of its own, or `<meta name="askr-verification" content="{npub}">` on
 * the home page.
 * Returns the failure reason, or undefined when verified.
 */
export async function verifyOrigin(
  http: ShopHttp,
  origin: string,
  owner: string,
): Promise<VerificationFailureReason | undefined> {
  return (await checkOrigin(http, origin, owner)).reason;
}

/**
 * `verifyOrigin`, also saying whether the proof went unseen because the shop answered "too many
 * requests": the home page was not read and a page was refused with 429.
 */
async function checkOrigin(
  http: ShopHttp,
  origin: string,
  owner: string,
): Promise<{ reason: VerificationFailureReason | undefined; rateLimited: boolean }> {
  const npub = npubEncode(owner);
  const wellKnown = await readOwnPage(http, origin, WELL_KNOWN_PATH);
  if (wellKnown.kind === 'page' && wellKnownNames(wellKnown.body, npub)) {
    return { reason: undefined, rateLimited: false };
  }
  const home = await readOwnPage(http, origin, '/');
  if (home.kind === 'page' && metaContents(home.body, VERIFICATION_META_NAME).includes(npub)) {
    return { reason: undefined, rateLimited: false };
  }
  const rateLimited =
    home.kind !== 'page' &&
    [home, wellKnown].some((read) => read.kind === 'blocked' && read.rateLimited);
  // Blocked when neither proof could be read and one was refused; a readable page (missing,
  // or without the npub) is still a way in.
  const unread = (read: PageRead) => read.kind === 'blocked' || read.kind === 'failed';
  if (
    (home.kind === 'blocked' || wellKnown.kind === 'blocked') &&
    unread(home) &&
    unread(wellKnown)
  ) {
    return { reason: 'blocked', rateLimited };
  }
  return {
    reason: wellKnown.kind === 'failed' && home.kind === 'failed' ? 'fetch_failed' : 'not_found',
    rateLimited,
  };
}

/**
 * Verify every origin in `origins`: each must be one of the store's configured
 * `origin`/`link-origin` entries, and each must name the owner. A proof the shop kept from view
 * with "too many requests" is that rate limit (`ShopRateLimitedError`), not a failed proof.
 */
export async function verifyOrigins(
  http: ShopHttp,
  origins: readonly string[],
  configured: readonly string[],
  owner: string,
): Promise<VerificationFailure[]> {
  const failures: VerificationFailure[] = [];
  for (const origin of new Set(origins)) {
    if (!configured.includes(origin)) {
      failures.push({ origin, reason: 'not_configured' });
      continue;
    }
    const { reason, rateLimited } = await checkOrigin(http, origin, owner);
    if (reason !== undefined && rateLimited) {
      throw new ShopRateLimitedError(new URL(origin).host);
    }
    if (reason !== undefined) {
      failures.push({ origin, reason });
    }
  }
  return failures;
}
