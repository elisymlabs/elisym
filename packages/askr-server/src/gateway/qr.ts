import { createHmac } from 'node:crypto';
import type { StoreConfig } from '@elisym/askr';
import { QR_CODE_ID_RE, storefrontBaseOf } from '../state/storefront';
import type { StoreRecord } from '../state/types';
import type { GatewayRequest } from './gateway';
import { WindowLimiter, ipKey } from './limits';

const OPENS_PER_IP_PER_MINUTE = 60;
const MINUTE_MS = 60_000;
const QR_PATH_RE = /^\/q\/([^/]{1,64})$/;

export interface QrRouteDeps {
  activeQrCode: (id: string) => Promise<{ owner: string } | undefined>;
  store: (owner: string) => Promise<StoreRecord | undefined>;
  configFor: (owner: string) => StoreConfig | undefined;
  /** The store's origins whose site proof checked out (3). */
  verifiedOrigins: (owner: string) => Promise<string[]>;
  /** Count the open; true when it was this IP's first of the code today. */
  recordOpen: (owner: string, id: string, ipHash: string, now: number) => Promise<boolean>;
  /** A sign that someone runs the store (S3). */
  touch: (owner: string, now: number) => Promise<void>;
  /** Keys the IP hash an open is counted under. */
  secretKey: Uint8Array;
  now?: () => number;
}

/** The page a code shows when it leads nowhere: no redirect, no link, nothing of the store (3). */
const INACTIVE_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Code not active</title></head>
<body style="font-family: system-ui, sans-serif; max-width: 32rem; margin: 4rem auto; padding: 0 1rem; text-align: center">
<h1 style="font-size: 1.25rem">This code is not active</h1>
<p>Ask the staff for the menu or another code.</p>
</body>
</html>
`;

function inactive(): Response {
  return new Response(INACTIVE_PAGE, {
    status: 404,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy':
        "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    },
  });
}

function redirect(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: { location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
  });
}

/**
 * Where a code leads at scan time (3, M7): the store's live storefront, else a site of its own
 * whose proof checked out (an origin merely listed in the config is never enough: no open
 * redirect), else nowhere.
 */
async function targetOf(deps: QrRouteDeps, owner: string, id: string): Promise<string | undefined> {
  const record = await deps.store(owner);
  if (record === undefined || record.status !== 'active' || record.tier === undefined) {
    return undefined;
  }
  const config = deps.configFor(owner);
  if (config === undefined) {
    return undefined;
  }
  // A taken-down store answers nowhere, its own site included (2.6).
  if (record.storefrontTakenDown === true) {
    return undefined;
  }
  if (config.storefront !== undefined && record.storefrontSlug !== undefined) {
    return `${storefrontBaseOf(record.storefrontSlug)}?askr_src=${id}`;
  }
  const verified = await deps.verifiedOrigins(owner);
  const origin = verified.find((entry) => config.origins.includes(entry));
  // `askr_src`, not `src`: sites use `?src=` for their own tracking (facebook, whatsapp...).
  return origin === undefined ? undefined : `${origin}/?askr=open&askr_src=${id}`;
}

/** `GET /q/<id>` (3): the stable printed link of a QR code. Undefined for other paths. */
export function createQrRoute(
  deps: QrRouteDeps,
): (input: GatewayRequest) => Promise<Response | undefined> {
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const opensPerIp = new WindowLimiter(OPENS_PER_IP_PER_MINUTE, MINUTE_MS);
  return async ({ request, clientAddress }) => {
    const url = new URL(request.url);
    const match = QR_PATH_RE.exec(url.pathname);
    if (match === null || (request.method !== 'GET' && request.method !== 'HEAD')) {
      return undefined;
    }
    const [, id = ''] = match;
    if (!QR_CODE_ID_RE.test(id)) {
      return inactive();
    }
    if (!opensPerIp.hit(ipKey(clientAddress), now() * 1000)) {
      return new Response('Too many requests', { status: 429 });
    }
    const code = await deps.activeQrCode(id);
    const target = code === undefined ? undefined : await targetOf(deps, code.owner, id);
    if (code === undefined || target === undefined) {
      return inactive();
    }
    const ipHash = createHmac('sha256', deps.secretKey)
      .update(`askr-qr:${ipKey(clientAddress)}`)
      .digest('hex')
      .slice(0, 32);
    // A HEAD (a link preview, a checker) is answered alike but is no scan: never counted.
    if (request.method === 'GET' && (await deps.recordOpen(code.owner, id, ipHash, now()))) {
      await deps.touch(code.owner, now());
    }
    return redirect(target);
  };
}
