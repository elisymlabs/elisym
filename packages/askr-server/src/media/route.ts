import type { GatewayRequest } from '../gateway/gateway';
import { WindowLimiter, ipKey } from '../gateway/limits';

/** Encoded images kept in memory (5.6, N23): diners mostly load the same few. */
export const MEDIA_CACHE_BYTES = 64 * 1024 * 1024;
/** Cache misses per IP per minute unless ASKR_MEDIA_REQUESTS_PER_IP_PER_MIN says otherwise (S4). */
export const DEFAULT_MEDIA_MISSES_PER_IP_PER_MINUTE = 300;
const MINUTE_MS = 60_000;
const MEDIA_PATH_RE = /^\/([a-z2-7]{12})\/([0-9a-f]{64})\.webp$/;
const IMMUTABLE_SECS = 365 * 24 * 60 * 60;

/** A byte-bounded LRU: the most recently read images, up to `maxBytes` in all. */
export class ByteLru {
  private readonly entries = new Map<string, Uint8Array>();
  private bytes = 0;

  constructor(private readonly maxBytes: number) {}

  get(key: string): Uint8Array | undefined {
    const value = this.entries.get(key);
    if (value !== undefined) {
      this.entries.delete(key);
      this.entries.set(key, value);
    }
    return value;
  }

  set(key: string, value: Uint8Array): void {
    if (value.length > this.maxBytes) {
      return;
    }
    const previous = this.entries.get(key);
    if (previous !== undefined) {
      this.bytes -= previous.length;
      this.entries.delete(key);
    }
    this.entries.set(key, value);
    this.bytes += value.length;
    for (const [oldest, entry] of this.entries) {
      if (this.bytes <= this.maxBytes) {
        break;
      }
      this.entries.delete(oldest);
      this.bytes -= entry.length;
    }
  }

  get size(): number {
    return this.bytes;
  }
}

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
 * immutable and readable from any origin, never as anything but an image. Only cache misses count
 * against the per-IP limit, as only they reach Postgres (S4). Undefined for other hosts.
 */
export function createMediaRoute(
  deps: MediaRouteDeps,
): (input: GatewayRequest) => Promise<Response | undefined> {
  const now = deps.now ?? (() => Date.now());
  const cache = new ByteLru(deps.cacheBytes ?? MEDIA_CACHE_BYTES);
  const missesPerIp = new WindowLimiter(
    deps.missesPerIpPerMinute ?? DEFAULT_MEDIA_MISSES_PER_IP_PER_MINUTE,
    MINUTE_MS,
  );
  const host = deps.host.toLowerCase();
  return async ({ request, clientAddress }) => {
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
    let bytes = cache.get(key);
    if (bytes === undefined) {
      if (!missesPerIp.hit(ipKey(clientAddress), now())) {
        return new Response(null, { status: 429, headers: { ...HEADERS, 'retry-after': '60' } });
      }
      bytes = await deps.read(publicId, sha256);
      if (bytes === undefined) {
        return notFound();
      }
      cache.set(key, bytes);
    }
    return new Response(method === 'HEAD' ? null : bytes, {
      status: 200,
      headers: {
        ...HEADERS,
        'content-type': 'image/webp',
        'content-length': String(bytes.length),
        'cache-control': `public, max-age=${IMMUTABLE_SECS}, immutable`,
        'access-control-allow-origin': '*',
      },
    });
  };
}
