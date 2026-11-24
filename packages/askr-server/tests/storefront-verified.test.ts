import type { StoreConfig } from '@elisym/askr';
import { npubEncode } from 'nostr-tools/nip19';
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure';
import { describe, expect, it } from 'vitest';
import { createAdminApi } from '../src/admin/api';
import { KIND_HTTP_AUTH, sha256Hex } from '../src/admin/nip98';
import { ShopRateLimiter } from '../src/connectors/http';
import { ConnectorService } from '../src/connectors/service';
import { recheckVerifiedOrigins } from '../src/connectors/site-recheck';
import type { VerificationFailure } from '../src/connectors/verification';
import {
  MAX_VERIFIED_FAILURES,
  StorefrontDirectory,
  VERIFIED_RECHECK_SECS,
  VERIFIED_RETRY_SECS,
} from '../src/state/storefront';
import { FakeWeb, MemoryRelay } from './connectors/helpers';
import { HOLDER, NOW, ORIGIN, stateWith, storeRecord, syntheticStore } from './fixtures';

const BASE = 'https://api.askr.test';
const OTHER = 'https://other.example.com';

async function setup() {
  const store = syntheticStore();
  const seeded = await stateWith([storeRecord(store)]);
  return { store, seeded, storefront: new StorefrontDirectory(seeded.db) };
}

describe('verified origins in the database (3, N19)', () => {
  it('come due a week after a pass, a day after a failed read; three failed reads end a proof', async () => {
    const { store, storefront } = await setup();
    await storefront.markVerified(store.owner, ORIGIN, NOW);
    expect(await storefront.verifiedOrigins(store.owner)).toEqual([ORIGIN]);
    expect(
      await storefront.verifiedDue(NOW + VERIFIED_RECHECK_SECS - 1, 10, [store.owner]),
    ).toEqual([]);
    expect(await storefront.verifiedDue(NOW + VERIFIED_RECHECK_SECS, 10, [store.owner])).toEqual([
      { owner: store.owner, origin: ORIGIN, failures: 0 },
    ]);
    let at = NOW + VERIFIED_RECHECK_SECS;
    for (let failure = 1; failure < MAX_VERIFIED_FAILURES; failure += 1) {
      await storefront.recordRecheck(store.owner, ORIGIN, 'unreadable', at);
      expect(await storefront.verifiedOrigins(store.owner)).toEqual([ORIGIN]);
      expect(await storefront.verifiedDue(at + VERIFIED_RETRY_SECS - 1, 10, [store.owner])).toEqual(
        [],
      );
      at += VERIFIED_RETRY_SECS;
      expect((await storefront.verifiedDue(at, 10, [store.owner]))[0]?.failures).toBe(failure);
    }
    // A pass in between starts the count again.
    await storefront.recordRecheck(store.owner, ORIGIN, 'passed', at);
    expect(
      (await storefront.verifiedDue(at + VERIFIED_RECHECK_SECS, 10, [store.owner]))[0]?.failures,
    ).toBe(0);
    for (let failure = 0; failure < MAX_VERIFIED_FAILURES; failure += 1) {
      await storefront.recordRecheck(store.owner, ORIGIN, 'unreadable', at);
    }
    expect(await storefront.verifiedOrigins(store.owner)).toEqual([]);
  });

  it('a removed proof goes at once, and so does an origin the config dropped', async () => {
    const { store, storefront } = await setup();
    await storefront.markVerified(store.owner, ORIGIN, NOW);
    await storefront.markVerified(store.owner, OTHER, NOW);
    await storefront.recordRecheck(store.owner, ORIGIN, 'removed', NOW);
    expect(await storefront.verifiedOrigins(store.owner)).toEqual([OTHER]);
    await storefront.pruneVerified(store.owner, [ORIGIN]);
    expect(await storefront.verifiedOrigins(store.owner)).toEqual([]);
  });
});

describe('recheckVerifiedOrigins (3, N19)', () => {
  async function run(input: {
    reason: VerificationFailure['reason'] | 'throws' | undefined;
    origins?: string[];
    loaded?: boolean;
  }) {
    const data = await setup();
    await data.storefront.markVerified(data.store.owner, ORIGIN, NOW);
    const asked: string[] = [];
    await recheckVerifiedOrigins({
      storefront: data.storefront,
      proveSite: async (origins) => {
        asked.push(...origins);
        if (input.reason === 'throws') {
          throw new Error('boom');
        }
        return input.reason === undefined
          ? { proven: ORIGIN }
          : { failures: [{ origin: ORIGIN, reason: input.reason }] };
      },
      configFor: () =>
        input.loaded === false
          ? undefined
          : ({ origins: input.origins ?? [ORIGIN] } as StoreConfig),
      servedOwners: () => (input.loaded === false ? [] : [data.store.owner]),
      now: () => NOW + VERIFIED_RECHECK_SECS,
      log: () => undefined,
    });
    return { asked, left: await data.storefront.verifiedOrigins(data.store.owner) };
  }

  it('keeps a proof that still checks out, ends one whose page dropped the owner', async () => {
    expect(await run({ reason: undefined })).toEqual({ asked: [ORIGIN], left: [ORIGIN] });
    expect(await run({ reason: 'not_found' })).toEqual({ asked: [ORIGIN], left: [] });
    // A failed read is counted, not yet the end.
    expect(await run({ reason: 'blocked' })).toEqual({ asked: [ORIGIN], left: [ORIGIN] });
  });

  it('ends a proof whose origin left the config without reading the site; skips stores not served here', async () => {
    expect(await run({ reason: undefined, origins: [OTHER] })).toEqual({ asked: [], left: [] });
    expect(await run({ reason: 'not_found', loaded: false })).toEqual({
      asked: [],
      left: [ORIGIN],
    });
  });

  it('a check that throws counts as a failed read', async () => {
    const data = await setup();
    await data.storefront.markVerified(data.store.owner, ORIGIN, NOW);
    let at = NOW + VERIFIED_RECHECK_SECS;
    for (let round = 0; round < MAX_VERIFIED_FAILURES; round += 1) {
      await recheckVerifiedOrigins({
        storefront: data.storefront,
        proveSite: async () => {
          throw new Error('boom');
        },
        configFor: () => ({ origins: [ORIGIN] }) as StoreConfig,
        servedOwners: () => [data.store.owner],
        now: () => at,
        log: () => undefined,
      });
      at += VERIFIED_RETRY_SECS;
    }
    expect(await data.storefront.verifiedOrigins(data.store.owner)).toEqual([]);
  });

  it('due proofs of stores served elsewhere never take the places of ours', async () => {
    const data = await setup();
    const other = syntheticStore();
    const seeded = await stateWith([storeRecord(data.store), storeRecord(other)]);
    const storefront = new StorefrontDirectory(seeded.db);
    await storefront.markVerified(other.owner, ORIGIN, NOW - 10);
    await storefront.markVerified(data.store.owner, ORIGIN, NOW);
    expect(
      (await storefront.verifiedDue(NOW + VERIFIED_RECHECK_SECS, 1, [data.store.owner])).map(
        (row) => row.owner,
      ),
    ).toEqual([data.store.owner]);
  });
});

function authHeader(secret: Uint8Array, method: string, url: string, body: string): string {
  const event = finalizeEvent(
    {
      kind: KIND_HTTP_AUTH,
      created_at: NOW,
      tags: [
        ['u', url],
        ['method', method],
        ...(body ? [['payload', sha256Hex(body)]] : []),
        ['nonce', Buffer.from(generateSecretKey()).toString('hex')],
      ],
      content: '',
    },
    secret,
  );
  return `Nostr ${Buffer.from(JSON.stringify(event)).toString('base64')}`;
}

describe('POST /v1/admin/storefront/verify-site (3)', () => {
  async function admin(names: boolean) {
    const data = await setup();
    const relay = new MemoryRelay();
    for (const event of data.store.events) {
      relay.events.push(event);
    }
    const web = new FakeWeb().route(`${ORIGIN}/.well-known/askr`, {
      headers: { 'content-type': 'text/plain' },
      body: names ? `${npubEncode(data.store.owner)}\n` : 'nothing here\n',
    });
    const connectors = new ConnectorService({
      directory: data.seeded.directory,
      holder: HOLDER,
      client: relay,
      configFor: () => undefined,
      limiter: new ShopRateLimiter(0),
      proofLimiter: new ShopRateLimiter(0),
      proofPageCacheMs: 0,
      fetch: web.deps(),
    });
    const api = createAdminApi({
      directory: data.seeded.directory,
      publicBase: BASE,
      syncClient: relay,
      storeEventsChanged: () => undefined,
      connectors,
      storefront: {
        directory: data.storefront,
        sideFor: () => undefined,
        reloadStore: () => undefined,
      },
      now: () => NOW,
    });
    const call = async (body: unknown, ip = '203.0.113.9') => {
      const text = JSON.stringify(body);
      const path = '/v1/admin/storefront/verify-site';
      const response = await api({
        request: new Request(`http://internal${path}`, {
          method: 'POST',
          headers: {
            authorization: authHeader(data.store.ownerSecret, 'POST', `${BASE}${path}`, text),
          },
          body: text,
        }),
        clientAddress: ip,
      });
      if (response === undefined) {
        throw new Error('not an admin path');
      }
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    return { ...data, call };
  }

  it('records a proven origin the config lists', async () => {
    const { call } = await admin(true);
    const result = await call({ origin: `${ORIGIN}/some/page` });
    expect(result.status).toBe(200);
    expect(result.body.verifiedOrigins).toEqual([ORIGIN]);
  });

  it('refuses an origin the config does not list, a site without the proof, and floods', async () => {
    const { call } = await admin(false);
    expect(await call({ origin: OTHER })).toEqual({
      status: 409,
      body: { error: 'site_not_proven', reason: 'not_configured' },
    });
    expect(await call({ origin: ORIGIN })).toEqual({
      status: 409,
      body: { error: 'site_not_proven', reason: 'not_found' },
    });
    expect((await call({ origin: 'not a url' })).status).toBe(400);
    for (let index = 0; index < 8; index += 1) {
      await call({ origin: ORIGIN });
    }
    expect((await call({ origin: ORIGIN })).status).toBe(429);
    // The store's own cap holds from another address too.
    expect((await call({ origin: ORIGIN }, '198.51.100.7')).status).toBe(429);
  });
});
