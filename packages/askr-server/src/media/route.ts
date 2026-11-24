import type { GatewayRequest } from '../gateway/gateway';
import { WindowLimiter, ipKey } from '../gateway/limits';

/** Encoded images kept in memory (5.6, N23): diners mostly load the same few. */
export const MEDIA_CACHE_BYTES = 64 * 1024 * 1024;
/** Cache misses per IP per minute unless ASKR_MEDIA_REQUESTS_PER_IP_PER_MIN says otherwise (S4). */
export const DEFAULT_MEDIA_MISSES_PER_IP_PER_MINUTE = 300;
const MINUTE_MS = 60_000;
const MEDIA_PATH_RE = /^\/([a-z2-7]{12})\/([0-9a-f]{64})\.webp$/;

/**
 * How long a cached image is answered without asking Postgres again: a removal or takedown made
 * by another process (the operator CLI) reaches this cache within it.
 */
export const MEDIA_CACHE_TTL_MS = 5 * 60_000;
/** Browsers and CDNs keep an image a day: long enough for the menu, short enough for a takedown. */
const MEDIA_MAX_AGE_SECS = 24 * 60 * 60;

/** A byte-bounded LRU: the most recently read images, up to `maxBytes` in all, each for `ttlMs`. */
export class ByteLru {
  private readonly entries = new Map<string, { value: Uint8Array; until: number }>();
  private bytes = 0;

  constructor(
    private readonly maxBytes: number,
    private readonly ttlMs: number = Number.POSITIVE_INFINITY,
  ) {}

  get(key: string, now = 0): Uint8Array | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) {
      return undefined;
    }
    if (entry.until <= now) {
      this.delete(key);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: Uint8Array, now = 0): void {
    if (value.length > this.maxBytes) {
      return;
    }
    this.delete(key);
    this.entries.set(key, { value, until: now + this.ttlMs });
    this.bytes += value.length;
    for (const [oldest, entry] of this.entries) {
      if (this.bytes <= this.maxBytes) {
        break;
      }
      this.entries.delete(oldest);
      this.bytes -= entry.value.length;
    }
  }

  delete(key: string): void {
    const entry = this.entries.get(key);
    if (entry !== undefined) {
      this.entries.delete(key);
      this.bytes -= entry.value.length;
    }
  }

  get size(): number {
    return this.bytes;
  }
}

/** The media host's handler, and the way to drop an image from its cache. */
export type MediaRoute = ((input: GatewayRequest) => Promise<Response | undefined>) & {
  invalidate: (publicId: string, sha256: string) => void;
};

export interface MediaRouteDeps {
  /** The host media is served on (`media.askr.elisym.network`); other hosts are not answered. */
  host: string;
  read: (publicId: string, sha256: string) => Promise<Uint8Array | undefined>;
  missesPerIpPerMinute?: number;
  cacheBytes?: number;
  now?: () => number;
}

const HEADERS = {
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; sandbox",
  'cross-origin-resource-policy': 'cross-origin',
  'referrer-policy': 'no-referrer',
};

function notFound(): Response {
  return new Response(null, { status: 404, headers: { ...HEADERS, 'cache-control': 'no-store' } });
}

/**
 * The media host (5.6): `GET /<public_id>/<sha256>.webp` of images the server encoded itself,
 * cached a day and readable from any origin, never as anything but an image. Only cache misses count
 * against the per-IP limit, as only they reach Postgres (S4). Undefined for other hosts.
 */
export function createMediaRoute(deps: MediaRouteDeps): MediaRoute {
  const now = deps.now ?? (() => Date.now());
  const cache = new ByteLru(deps.cacheBytes ?? MEDIA_CACHE_BYTES, MEDIA_CACHE_TTL_MS);
  const missesPerIp = new WindowLimiter(
    deps.missesPerIpPerMinute ?? DEFAULT_MEDIA_MISSES_PER_IP_PER_MINUTE,
    MINUTE_MS,
  );
  const host = deps.host.toLowerCase();
  const route = async ({
    request,
    clientAddress,
  }: GatewayRequest): Promise<Response | undefined> => {
    // The Host header as the client sent it (the server parses every request against localhost).
    const requestHost = (request.headers.get('host') ?? new URL(request.url).host)
      .toLowerCase()
      .replace(/:\d+$/, '');
    if (requestHost !== host) {
      return undefined;
    }
    const method = request.method;
    const match = MEDIA_PATH_RE.exec(new URL(request.url).pathname);
    if ((method !== 'GET' && method !== 'HEAD') || match === null) {
      return notFound();
    }
    const [, publicId = '', sha256 = ''] = match;
    const key = `${publicId}/${sha256}`;
    let bytes = cache.get(key, now());
    if (bytes === undefined) {
      if (!missesPerIp.hit(ipKey(clientAddress), now())) {
        return new Response(null, { status: 429, headers: { ...HEADERS, 'retry-after': '60' } });
      }
      bytes = await deps.read(publicId, sha256);
      if (bytes === undefined) {
        return notFound();
      }
      cache.set(key, bytes, now());
    }
    return new Response(method === 'HEAD' ? null : bytes, {
      status: 200,
      headers: {
        ...HEADERS,
        'content-type': 'image/webp',
        'content-length': String(bytes.length),
        'cache-control': `public, max-age=${MEDIA_MAX_AGE_SECS}`,
        'access-control-allow-origin': '*',
      },
    });
  };
  return Object.assign(route, {
    /** Drop an image from the cache at once (removed in this process). */
    invalidate: (publicId: string, sha256: string) => cache.delete(`${publicId}/${sha256}`),
  });
}
