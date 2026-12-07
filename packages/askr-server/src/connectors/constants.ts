/** Sent on every connector request so a merchant can recognize (and allowlist) Askr. */
export const CONNECTOR_USER_AGENT = 'AskrConnector/0.1 (+https://app.askr.elisym.network)';

/** Redirects followed per request, each re-checked by the fetch guard (7.4). */
export const MAX_REDIRECTS = 3;
/** One page of a platform's product list, or one variation batch. */
export const MAX_PAGE_BYTES = 8 * 1024 * 1024;
/** A whole Google Merchant feed. */
export const MAX_FEED_BYTES = 32 * 1024 * 1024;
/** A home page or `/.well-known/askr`, read for verification only. */
export const MAX_VERIFICATION_BYTES = 2 * 1024 * 1024;
/** Total time for one request including its redirects. */
export const FETCH_TIMEOUT_MS = 30_000;
/** A feed is one large file; it gets longer. */
export const FEED_TIMEOUT_MS = 120_000;

export const SHOPIFY_PAGE_SIZE = 250;
export const SHOPIFY_MAX_PAGES = 40;
export const WOO_PAGE_SIZE = 100;
export const WOO_MAX_PAGES = 100;
/** Variations read per Store API request (`type=variation&include=...`). */
export const WOO_VARIATION_BATCH = 100;
/**
 * Wall-clock limit on reading one shop (every request of one sync): past it the
 * sync ends as an error and frees its scheduler slot, so a slow shop cannot hold
 * the slots other stores wait for.
 */
export const SYNC_DEADLINE_MS = 15 * 60 * 1000;
/** The same limit on a preview, which an admin request waits for (7.4). */
export const PREVIEW_DEADLINE_MS = 2 * 60 * 1000;
/** Requests one sync may make to a shop, variation reads and redirect hops included. */
export const MAX_REQUESTS_PER_SYNC = 2_000;

/**
 * A shop that answers "too many requests" (HTTP 429, or 503 with `Retry-After`) is waited for
 * and asked again, at most this many times per request; then the sync fails as before.
 */
export const MAX_RATE_LIMIT_RETRIES = 4;
/** The wait after a rate-limited answer without `Retry-After`, doubled per retry. */
export const RATE_LIMIT_BASE_WAIT_MS = 2_000;
/** A shop's `Retry-After` is honoured up to this long; a longer one fails the request. */
export const MAX_RATE_LIMIT_WAIT_MS = 60_000;
/** After a shop rate-limited a read, its reads are spaced at least this far apart... */
export const RATE_LIMITED_GAP_MS = 2_000;
/** ...for this long. */
export const RATE_LIMITED_PACE_MS = 10 * 60_000;
/**
 * A preview, which an admin request waits for, waits out a rate-limited answer only this long:
 * a shop that asks for longer is reported at once instead of running into the preview deadline.
 */
export const PREVIEW_RATE_LIMIT_WAIT_MS = 10_000;

/** Default gap between two requests to the same shop origin (per-shop rate limit). */
export const DEFAULT_SHOP_GAP_MS = 500;

/** Scheduler backoff: a failing store waits its interval times 2^failures, at most this. */
export const MAX_SYNC_BACKOFF_MS = 24 * 60 * 60 * 1000;
/** Runs the scheduler lets overlap across stores. */
export const DEFAULT_MAX_CONCURRENT_SYNCS = 2;

/** Bytes of SHA-256 kept for a hashed `d` (7.4): 16 base64url characters. */
export const D_HASH_BYTES = 12;

/** Shopify policy pages imported as 30495 (7.4): shared with the admin, which shows them read-only. */
export { SHOPIFY_POLICY_SLUGS } from '@elisym/askr';

/** How long an owner key proof (K21) waits at most for its turn to read a shop's page. */
export const PROOF_SLOT_WAIT_MS = 10_000;

/**
 * How long a page an owner key proof read answers later proofs (K21): a flood
 * of tries reads a shop at most this often, and an owner who just added the tag
 * waits at most this long to be seen.
 */
export const PROOF_PAGE_CACHE_MS = 30_000;
