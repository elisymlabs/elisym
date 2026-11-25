import { STOREFRONT_ORIGIN, type StoreConfig, checkTicket } from '@elisym/askr';
import type { NostrEvent } from 'nostr-tools';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { describe, expect, it } from 'vitest';
import { createAdminApi } from '../src/admin/api';
import { KIND_HTTP_AUTH, sha256Hex } from '../src/admin/nip98';
import { ShopRateLimiter } from '../src/connectors/http';
import { ConnectorService } from '../src/connectors/service';
import { SRC_TAG, STOREFRONT_TAG } from '../src/constants';
import { createGateway } from '../src/gateway/gateway';
import { createQrRoute } from '../src/gateway/qr';
import { utcDay } from '../src/state/pg-state';
import { QR_CODE_ID_RE, StorefrontDirectory } from '../src/state/storefront';
import {
  HOLDER,
  NOW,
  ORIGIN,
  leaseEpoch,
  stateWith,
  storeRecord,
  syntheticStore,
} from './fixtures';

const BASE = 'https://api.askr.test';
const ASK = 'a'.repeat(32);
const OTHER_ASK = 'c'.repeat(32);
const WRAP: NostrEvent = {
  id: 'f'.repeat(64),
  pubkey: 'e'.repeat(64),
  created_at: NOW,
  kind: 1059,
  tags: [],
  content: '',
  sig: '0'.repeat(128),
};

async function setup(status: 'active' | 'pending' = 'active') {
  const stores = [syntheticStore(), syntheticStore()];
  const seeded = await stateWith(stores.map((store) => storeRecord(store, status)));
  const storefront = new StorefrontDirectory(seeded.db);
  return { ...seeded, stores, storefront };
}

const ownerOf = (setup: Awaited<ReturnType<typeof setup>>, index = 0) =>
  setup.stores[index]?.owner ?? '';

describe('QR codes in the database (3)', () => {
  it('creates codes up to the plan cap, renames, archives and restores within it', async () => {
    const data = await setup();
    const { storefront } = data;
    const owner = ownerOf(data);
    const first = await storefront.createQrCode(owner, 'Table 1', 2, NOW);
    const second = await storefront.createQrCode(owner, 'Table 2', 2, NOW);
    expect(first).toMatchObject({ id: expect.stringMatching(QR_CODE_ID_RE) });
    expect(await storefront.createQrCode(owner, 'Table 3', 2, NOW)).toBe('limit');
    const id = typeof first === 'object' ? first.id : '';
    const otherId = typeof second === 'object' ? second.id : '';
    expect(await storefront.renameQrCode(owner, id, 'Terrace')).toBe(true);
    expect(await storefront.renameQrCode(ownerOf(data, 1), id, 'Stolen')).toBe(false);
    expect(await storefront.setQrCodeArchived(owner, id, true, 2, NOW)).toBe('ok');
    expect(await storefront.activeQrCode(id)).toBeUndefined();
    expect(await storefront.activeQrCode(otherId)).toEqual({ owner });
    expect(await storefront.createQrCode(owner, 'Table 3', 2, NOW)).toMatchObject({
      id: expect.any(String),
    });
    // Two active again: the archived one cannot come back past the cap.
    expect(await storefront.setQrCodeArchived(owner, id, false, 2, NOW)).toBe('limit');
    expect(await storefront.setQrCodeArchived(owner, id, false, 3, NOW)).toBe('ok');
    expect(await storefront.setQrCodeArchived(ownerOf(data, 1), id, true, 3, NOW)).toBe('missing');
    const listed = await storefront.qrCodes(owner, NOW - 86_400);
    // Created in the same second: listed by id then, so compared as a set.
    expect(listed.map((code) => [code.label, code.archivedAt]).sort()).toEqual([
      ['Table 2', null],
      ['Table 3', null],
      ['Terrace', null],
    ]);
  });

  it('counts an open once per IP hash per code per day', async () => {
    const data = await setup();
    const owner = ownerOf(data);
    const created = await data.storefront.createQrCode(owner, 'Door', 3, NOW);
    const id = typeof created === 'object' ? created.id : '';
    expect(await data.storefront.recordQrOpen(owner, id, 'ip-a', NOW)).toBe(true);
    expect(await data.storefront.recordQrOpen(owner, id, 'ip-a', NOW + 60)).toBe(false);
    expect(await data.storefront.recordQrOpen(owner, id, 'ip-b', NOW + 60)).toBe(true);
    expect(await data.storefront.recordQrOpen(owner, id, 'ip-a', NOW + 86_400)).toBe(true);
    const [code] = await data.storefront.qrCodes(owner, NOW - 86_400);
    expect(code?.opens).toBe(3);
  });
});

describe('GET /q/<id> (3, M7)', () => {
  function route(input: {
    data: Awaited<ReturnType<typeof setup>>;
    config: Partial<StoreConfig>;
    verified?: string[];
  }) {
    const touches: string[] = [];
    const handler = createQrRoute({
      activeQrCode: (id) => input.data.storefront.activeQrCode(id),
      store: (owner) => input.data.state.store(owner),
      configFor: () => ({ origins: [ORIGIN], ...input.config }) as StoreConfig,
      verifiedOrigins: async () => input.verified ?? [],
      recordOpen: (owner, id, ipHash, now) =>
        input.data.storefront.recordQrOpen(owner, id, ipHash, now),
      touch: async (owner) => {
        touches.push(owner);
      },
      secretKey: generateSecretKey(),
      now: () => NOW,
    });
    const open = async (id: string, ip = '203.0.113.9') => {
      const response = await handler({
        request: new Request(`http://internal/q/${id}`),
        clientAddress: ip,
      });
      if (response === undefined) {
        throw new Error('not a QR path');
      }
      return response;
    };
    return { open, touches };
  }

  async function withCode() {
    const data = await setup();
    const owner = ownerOf(data);
    const created = await data.storefront.createQrCode(owner, 'Table', 5, NOW);
    return { data, owner, id: typeof created === 'object' ? created.id : '' };
  }

  it('sends a scan to the live storefront with the code, counting the open once', async () => {
    const { data, owner, id } = await withCode();
    await data.storefront.setSlug(owner, 'cafe', NOW, { limited: false });
    const { open, touches } = route({
      data,
      config: { storefront: { handoff: 'link', languages: [], listTotal: true } },
    });
    const response = await open(id);
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe(
      `https://askr.elisym.network/s/cafe?askr_src=${id}`,
    );
    await open(id);
    expect(touches).toEqual([owner]);
    expect((await data.storefront.qrCodes(owner, NOW - 60))[0]?.opens).toBe(1);
  });

  it('with no storefront, only a verified origin the config lists is a target', async () => {
    const { data, id } = await withCode();
    const verified = route({ data, config: {}, verified: ['https://other.example.com', ORIGIN] });
    expect((await verified.open(id)).headers.get('location')).toBe(
      `${ORIGIN}/?askr=open&askr_src=${id}`,
    );
    const listedOnly = route({ data, config: {}, verified: [] });
    expect((await listedOnly.open(id)).status).toBe(404);
    const unlisted = route({ data, config: {}, verified: ['https://other.example.com'] });
    expect((await unlisted.open(id)).status).toBe(404);
  });

  it('an archived, unknown or malformed code, a taken-down or suspended store lead nowhere', async () => {
    const { data, owner, id } = await withCode();
    await data.storefront.setSlug(owner, 'cafe', NOW, { limited: false });
    const { open } = route({
      data,
      config: { storefront: { handoff: 'link', languages: [], listTotal: true } },
      verified: [ORIGIN],
    });
    const page = await open('zzzzzzzz');
    expect(page.status).toBe(404);
    expect(await page.text()).toContain('This code is not active');
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect((await open('NOT-A-CODE')).status).toBe(404);
    await data.storefront.setTakedown(owner, true, NOW);
    expect((await open(id)).status).toBe(404);
    await data.storefront.setTakedown(owner, false, NOW);
    await data.db.query("update stores set status = 'suspended' where owner = $1", [owner]);
    expect((await open(id)).status).toBe(404);
    await data.db.query("update stores set status = 'active' where owner = $1", [owner]);
    expect((await open(id)).status).toBe(302);
    await data.storefront.setQrCodeArchived(owner, id, true, 5, NOW);
    expect((await open(id)).status).toBe(404);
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

describe('QR code admin routes (3)', () => {
  async function admin(status: 'active' | 'pending' = 'active') {
    const data = await setup(status);
    const client = { query: async () => [], publish: async () => undefined };
    const api = createAdminApi({
      directory: data.directory,
      publicBase: BASE,
      syncClient: client,
      storeEventsChanged: () => undefined,
      connectors: new ConnectorService({
        directory: data.directory,
        holder: HOLDER,
        client,
        configFor: () => undefined,
        limiter: new ShopRateLimiter(0),
      }),
      storefront: {
        directory: data.storefront,
        sideFor: () => undefined,
        reloadStore: () => undefined,
      },
      now: () => NOW,
    });
    const secret = data.stores[0]?.ownerSecret ?? generateSecretKey();
    const call = async (method: string, path: string, body?: unknown) => {
      const text = body === undefined ? '' : JSON.stringify(body);
      const response = await api({
        request: new Request(`http://internal${path}`, {
          method,
          headers: { authorization: authHeader(secret, method, `${BASE}${path}`, text) },
          ...(text ? { body: text } : {}),
        }),
        clientAddress: '203.0.113.9',
      });
      if (response === undefined) {
        throw new Error('not an admin path');
      }
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    return { data, call };
  }

  it('lists, creates, renames, archives and restores, within the plan cap', async () => {
    const { data, call } = await admin();
    await data.db.query('update tiers set max_qr_codes = 1');
    expect((await call('GET', '/v1/admin/qr-codes')).body).toEqual({ max: 1, codes: [] });
    const created = await call('POST', '/v1/admin/qr-codes', { label: '  Table 5 ' });
    const codes = created.body.codes as { id: string; label: string; url: string }[];
    expect(codes).toHaveLength(1);
    const [code] = codes;
    expect(code?.label).toBe('Table 5');
    expect(code?.url).toBe(`${BASE}/q/${code?.id}`);
    expect(await call('POST', '/v1/admin/qr-codes', { label: 'Door' })).toEqual({
      status: 409,
      body: { error: 'too_many_qr_codes', max: 1 },
    });
    expect((await call('PUT', `/v1/admin/qr-codes/${code?.id}`, { label: 'Bar' })).status).toBe(
      200,
    );
    expect((await call('POST', `/v1/admin/qr-codes/${code?.id}/archive`)).status).toBe(200);
    expect((await call('POST', '/v1/admin/qr-codes', { label: 'Door' })).status).toBe(200);
    expect((await call('POST', `/v1/admin/qr-codes/${code?.id}/restore`)).status).toBe(409);
    expect((await call('PUT', '/v1/admin/qr-codes/zzzzzzzz', { label: 'X' })).status).toBe(404);
    expect((await call('POST', '/v1/admin/qr-codes', { label: 'x'.repeat(41) })).status).toBe(400);
    expect((await call('POST', '/v1/admin/qr-codes', { label: '   ' })).status).toBe(400);
  });

  it('a pending store has no codes to make', async () => {
    const { call } = await admin('pending');
    expect((await call('POST', '/v1/admin/qr-codes', { label: 'Table' })).body).toEqual({
      error: 'inactive',
    });
  });
});

describe('src on tickets and the QR ask allowance (3, M13)', () => {
  async function ticketFor(input: {
    data: Awaited<ReturnType<typeof setup>>;
    owner: string;
    src?: string;
    origin?: string;
  }) {
    const gatewaySecretKey = generateSecretKey();
    const config = {
      origins: [ORIGIN],
      assistant: input.data.stores[0]?.assistant ?? '',
      storefront: { handoff: 'link', languages: [], listTotal: true },
    } as unknown as StoreConfig;
    const gateway = createGateway({
      state: input.data.state,
      gatewaySecretKey,
      configFor: () => config,
      isUnservable: () => false,
      isListed: () => false,
      storefrontBaseFor: () => 'https://askr.elisym.network/s/cafe',
      qrCodeOwner: async (id) => (await input.data.storefront.activeQrCode(id))?.owner,
      now: () => NOW,
    });
    const response = await gateway({
      request: new Request('http://internal/v1/session', {
        method: 'POST',
        headers: { origin: input.origin ?? ORIGIN },
        body: JSON.stringify({
          store: input.owner,
          visitor: getPublicKey(generateSecretKey()),
          ...(input.src === undefined ? {} : { src: input.src }),
        }),
      }),
      clientAddress: '203.0.113.9',
    });
    const body = (await response.json()) as { ticket: NostrEvent };
    expect(
      checkTicket(body.ticket, {
        gatewayKeys: [getPublicKey(gatewaySecretKey)],
        store: input.owner,
        sender: body.ticket.tags.find((tag) => tag[0] === 'p')?.[1] ?? '',
        now: NOW,
      }),
    ).not.toBe('invalid');
    return body.ticket;
  }

  const tagOf = (ticket: NostrEvent, name: string) =>
    ticket.tags.find((tag) => tag[0] === name)?.[1];

  it('names only an active code of the requested store; marks storefront sessions', async () => {
    const data = await setup();
    const owner = ownerOf(data);
    const own = await data.storefront.createQrCode(owner, 'Table', 5, NOW);
    const foreign = await data.storefront.createQrCode(ownerOf(data, 1), 'Theirs', 5, NOW);
    const ownId = typeof own === 'object' ? own.id : '';
    const foreignId = typeof foreign === 'object' ? foreign.id : '';
    expect(tagOf(await ticketFor({ data, owner, src: ownId }), SRC_TAG)).toBe(ownId);
    expect(tagOf(await ticketFor({ data, owner, src: foreignId }), SRC_TAG)).toBeUndefined();
    expect(tagOf(await ticketFor({ data, owner, src: 'bad' }), SRC_TAG)).toBeUndefined();
    await data.storefront.setQrCodeArchived(owner, ownId, true, 5, NOW);
    expect(tagOf(await ticketFor({ data, owner, src: ownId }), SRC_TAG)).toBeUndefined();
    expect(tagOf(await ticketFor({ data, owner }), STOREFRONT_TAG)).toBeUndefined();
    await data.storefront.setSlug(owner, 'cafe', NOW, { limited: false });
    expect(tagOf(await ticketFor({ data, owner, origin: STOREFRONT_ORIGIN }), STOREFRONT_TAG)).toBe(
      '1',
    );
  });

  it('QR asks count per store and in all instead of the cross-store cap; a first answer counts for the code', async () => {
    const data = await setup();
    const owner = ownerOf(data);
    const assistant = data.stores[0]?.assistant ?? '';
    const created = await data.storefront.createQrCode(owner, 'Table', 5, NOW);
    const id = typeof created === 'object' ? created.id : '';
    const epoch = await leaseEpoch(data.state, assistant);
    const day = utcDay(NOW);
    const entry = { key: 'c'.repeat(32), day, perDay: 1, entry: { perStore: 2, total: 3 } };
    const sessions = await Promise.all(
      ['1', '2', '3', '4'].map((digit) =>
        data.state.session(owner, assistant, digit.repeat(64), NOW),
      ),
    );
    const [first, second, third, fourth] = sessions;
    if (!first || !second || !third || !fourth) {
      throw new Error('no sessions');
    }
    // perDay 1 would refuse the second; the QR allowance of 2 per store admits it.
    const admittedFirst = await data.state.admitAsk(first, ASK, '0.01', epoch, NOW, entry);
    expect(admittedFirst.admitted).toBe(true);
    expect((await data.state.admitAsk(second, ASK, '0.01', epoch, NOW, entry)).admitted).toBe(true);
    expect(await data.state.admitAsk(third, ASK, '0.01', epoch, NOW, entry)).toEqual({
      admitted: false,
      reason: 'quota',
    });
    // The plain cap is untouched by QR asks.
    const plain = { key: 'c'.repeat(32), day, perDay: 1 };
    expect((await data.state.admitAsk(third, OTHER_ASK, '0.01', epoch, NOW, plain)).admitted).toBe(
      true,
    );
    // The total across stores: 2 used, one more anywhere, then none.
    await data.db.query('update ip_days set src_asks = 3 where client = $1', ['c'.repeat(32)]);
    expect(
      await data.state.admitAsk(fourth, ASK, '0.01', epoch, NOW, {
        ...entry,
        entry: { perStore: 100, total: 3 },
      }),
    ).toEqual({ admitted: false, reason: 'quota' });

    if (!admittedFirst.admitted) {
      throw new Error('not admitted');
    }
    const { attemptId } = admittedFirst.record;
    await data.state.startAsk(first, ASK, attemptId, epoch, NOW * 1000 + 60_000);
    expect(await data.state.answerAsk(first, ASK, attemptId, epoch, WRAP, '0.001', NOW, id)).toBe(
      true,
    );
    const [code] = await data.storefront.qrCodes(owner, NOW - 60);
    expect(code?.conversations).toBe(1);
  });
});
