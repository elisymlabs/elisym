import type { AddressInfo } from 'node:net';
import type { StoreCatalog } from '@elisym/askr-agent';
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure';
import { describe, expect, it } from 'vitest';
import { createAdminApi } from '../src/admin/api';
import { KIND_HTTP_AUTH, sha256Hex } from '../src/admin/nip98';
import { ShopRateLimiter } from '../src/connectors/http';
import { ConnectorService } from '../src/connectors/service';
import type { Db } from '../src/db/db';
import { MAX_FILE_BODY_BYTES, serveGateway } from '../src/gateway/http';
import { type EncodedMedia, MediaDirectory } from '../src/media/media';
import { ByteLru, createMediaRoute } from '../src/media/route';
import { MAX_PENDING_UPLOAD_BYTES, UPLOAD_UNUSED_SECS, sniffUpload } from '../src/media/uploads';
import { ParserBusyError } from '../src/parser/pool';
import { BlobStore } from '../src/state/blobs';
import { ImportDirectory } from '../src/state/imports';
import { StorefrontDirectory } from '../src/state/storefront';
import { TranslationDirectory } from '../src/state/translations';
import { MemoryRelay } from './connectors/helpers';
import { HOLDER, NOW, stateWith, storeRecord, syntheticStore } from './fixtures';

const BASE = 'https://api.askr.test';
const SHA = 'a'.repeat(64);

async function setup() {
  const store = syntheticStore();
  const seeded = await stateWith([storeRecord(store)]);
  const blobs = new BlobStore(seeded.db);
  return { store, seeded, blobs, storefront: new StorefrontDirectory(seeded.db) };
}

describe('blobs (5.6)', () => {
  it('a cap counts only blobs of its own kind', async () => {
    const { store, blobs } = await setup();
    await blobs.put(store.owner, 'media', new Uint8Array(100), null, NOW);
    expect(await blobs.putWithin(store.owner, 'upload', new Uint8Array(8), null, 10, NOW)).not.toBe(
      'full',
    );
    expect(await blobs.putWithin(store.owner, 'upload', new Uint8Array(3), null, 10, NOW)).toBe(
      'full',
    );
    expect(await blobs.putWithin(store.owner, 'upload', new Uint8Array(2), null, 10, NOW)).not.toBe(
      'full',
    );
  });

  it('the upload sweep keeps files a pending import holds and never touches media', async () => {
    const { store, seeded, blobs, storefront } = await setup();
    const held = await blobs.put(store.owner, 'upload', new Uint8Array([1]), 'text/plain', NOW);
    const ready = await blobs.put(store.owner, 'upload', new Uint8Array([2]), 'text/plain', NOW);
    const done = await blobs.put(store.owner, 'upload', new Uint8Array([3]), 'text/plain', NOW);
    const media = await blobs.put(store.owner, 'media', new Uint8Array([4]), null, NOW);
    for (const [id, status, upload] of [
      ['aaaa', 'queued', held.id],
      ['bbbb', 'ready', ready.id],
      ['cccc', 'applied', done.id],
    ] as const) {
      await seeded.db.query(
        `insert into imports (id, owner, status, uploads, created_at, expires_at)
         values ($1, $2, $3, $4, $5, $6)`,
        [id, store.owner, status, [upload], NOW, NOW + 1],
      );
    }
    await storefront.sweep(NOW + UPLOAD_UNUSED_SECS * 3);
    expect(await blobs.info(held.id)).toBeDefined();
    expect(await blobs.info(ready.id)).toBeDefined();
    expect(await blobs.info(done.id)).toBeUndefined();
    expect(await blobs.info(media.id)).toBeDefined();
  });
});

describe('media reads (5.6)', () => {
  it('a malformed public id or hash never reaches the database', async () => {
    const db = {
      query: async () => {
        throw new Error('queried');
      },
    } as unknown as Db;
    const media = new MediaDirectory(db, new BlobStore(db));
    for (const publicId of ['abcdefghijk', 'abcdefghijklm', 'ABCDEFGHIJKL', 'abcdefghijk1']) {
      expect(await media.read(publicId, SHA)).toBeUndefined();
    }
    expect(await media.read('abcdefghijkl', 'A'.repeat(64))).toBeUndefined();
    expect(await media.read('abcdefghijkl', 'a'.repeat(63))).toBeUndefined();
    await expect(media.read('abcdefghijkl', SHA)).rejects.toThrow('queried');
  });
});

describe('the media host (5.6)', () => {
  const route = createMediaRoute({
    host: 'media.askr.test',
    read: async () => new Uint8Array([1, 2, 3]),
  });
  const send = (method: string, host = 'media.askr.test') =>
    route({
      request: new Request(`http://${host}/abcdefghijkl/${SHA}.webp`, {
        method,
        headers: { host },
      }),
      clientAddress: '203.0.113.9',
    });

  it('answers GET and HEAD (HEAD without a body), refuses every other method', async () => {
    expect((await send('POST'))?.status).toBe(404);
    expect((await send('DELETE'))?.status).toBe(404);
    const head = await send('HEAD');
    expect(head?.status).toBe(200);
    expect(head?.headers.get('content-length')).toBe('3');
    expect((await head?.arrayBuffer())?.byteLength).toBe(0);
    const get = await send('GET');
    expect(get?.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
    expect(get?.headers.get('access-control-allow-origin')).toBe('*');
    expect((await get?.arrayBuffer())?.byteLength).toBe(3);
  });

  it('answers its host with any port, and no other host', async () => {
    expect((await send('GET', 'media.askr.test:8443'))?.status).toBe(200);
    expect((await send('GET', 'MEDIA.askr.test'))?.status).toBe(200);
    expect(await send('GET', 'media.askr.test.evil:443')).toBeUndefined();
  });

  it('the LRU stores no value larger than itself, and a replaced entry counts once', () => {
    const lru = new ByteLru(10);
    lru.set('big', new Uint8Array(11));
    expect([lru.get('big'), lru.size]).toEqual([undefined, 0]);
    lru.set('a', new Uint8Array(4));
    lru.set('a', new Uint8Array(6));
    expect(lru.size).toBe(6);
    lru.set('b', new Uint8Array(4));
    expect([lru.size, lru.get('a')?.length]).toEqual([10, 6]);
  });
});

describe('upload sniffing (5.1)', () => {
  it('a WebP needs both its RIFF and its WEBP signature', () => {
    const riff = (kind: string) =>
      new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, ...new TextEncoder().encode(kind), 0]);
    expect(sniffUpload(riff('WEBP'))).toBe('image/webp');
    expect(sniffUpload(riff('WAVE'))).toBeUndefined();
    expect(sniffUpload(new TextEncoder().encode('RIFXxxxxWEBP'))).toBe('text/plain');
  });
});

describe('the file body cap (5.2)', () => {
  it('refuses a file over 15 MB, takes one of 15 MB', async () => {
    const server = serveGateway(async () => new Response(null, { status: 204 }), {
      port: 0,
      trustProxy: false,
    });
    await new Promise((resolve) => server.once('listening', resolve));
    const { port } = server.address() as AddressInfo;
    const send = (size: number) =>
      fetch(`http://127.0.0.1:${port}/v1/admin/uploads`, {
        method: 'POST',
        headers: { authorization: 'Nostr abc' },
        body: new Uint8Array(size),
      }).then(
        (response) => response.status,
        () => 'reset',
      );
    expect(await send(MAX_FILE_BODY_BYTES)).toBe(204);
    expect(await send(MAX_FILE_BODY_BYTES + 1)).toBe(413);
    server.close();
  });
});

function authHeader(secret: Uint8Array, method: string, url: string, body: Uint8Array) {
  const event = finalizeEvent(
    {
      kind: KIND_HTTP_AUTH,
      created_at: NOW,
      tags: [
        ['u', url],
        ['method', method],
        ...(body.length === 0 ? [] : [['payload', sha256Hex(body)]]),
        ['nonce', Buffer.from(generateSecretKey()).toString('hex')],
      ],
      content: '',
    },
    secret,
  );
  return `Nostr ${Buffer.from(JSON.stringify(event)).toString('base64')}`;
}

describe('media and upload routes (5.2, 5.6)', () => {
  async function admin(encodeMedia: (bytes: Uint8Array) => Promise<EncodedMedia | undefined>) {
    const data = await setup();
    const relay = new MemoryRelay();
    const api = createAdminApi({
      directory: data.seeded.directory,
      publicBase: BASE,
      syncClient: relay,
      storeEventsChanged: () => undefined,
      connectors: new ConnectorService({
        directory: data.seeded.directory,
        holder: HOLDER,
        client: relay,
        configFor: () => undefined,
        limiter: new ShopRateLimiter(0),
      }),
      storefront: {
        directory: data.storefront,
        sideFor: () => undefined,
        reloadStore: () => undefined,
        catalogFor: () => ({ items: new Map(), config: {} }) as unknown as StoreCatalog,
        media: new MediaDirectory(data.seeded.db, data.blobs),
        encodeMedia,
        blobs: data.blobs,
        imports: new ImportDirectory(data.seeded.db),
        translations: new TranslationDirectory(data.seeded.db),
      },
      now: () => NOW,
    });
    const call = async (method: string, path: string, body = new Uint8Array()) => {
      const response = await api({
        request: new Request(`http://internal${path}`, {
          method,
          headers: {
            authorization: authHeader(data.store.ownerSecret, method, `${BASE}${path}`, body),
          },
          ...(body.length === 0 ? {} : { body }),
        }),
        clientAddress: '203.0.113.9',
      });
      return {
        status: response?.status,
        body: (await response?.json()) as Record<string, unknown>,
      };
    };
    return { ...data, call };
  }

  const image: EncodedMedia = { data: new Uint8Array([1, 2, 3]), width: 1, height: 1 };

  it('an inactive store takes no image and no file', async () => {
    let encodes = 0;
    const { call, seeded, store } = await admin(async () => {
      encodes += 1;
      return image;
    });
    await seeded.db.query("update stores set status = 'suspended' where owner = $1", [store.owner]);
    expect(await call('POST', '/v1/admin/media', new Uint8Array([9]))).toEqual({
      status: 409,
      body: { error: 'inactive' },
    });
    expect(await call('POST', '/v1/admin/uploads', new TextEncoder().encode('a'))).toEqual({
      status: 409,
      body: { error: 'inactive' },
    });
    expect(encodes).toBe(0);
  });

  it('every media child busy and its queue full: 503 media_busy, nothing stored, no hourly hit', async () => {
    let busy = true;
    const { call } = await admin(async () => {
      if (busy) {
        throw new ParserBusyError();
      }
      return undefined;
    });
    expect(await call('POST', '/v1/admin/media', new Uint8Array([9]))).toEqual({
      status: 503,
      body: { error: 'media_busy' },
    });
    expect((await call('GET', '/v1/admin/media')).body.media).toEqual([]);
    // Busy refusals cost nothing of the hour: 120 photos still go through after them.
    for (let index = 0; index < 5; index += 1) {
      expect((await call('POST', '/v1/admin/media', new Uint8Array([index]))).status).toBe(503);
    }
    busy = false;
    for (let index = 0; index < 120; index += 1) {
      expect((await call('POST', '/v1/admin/media', new Uint8Array([index]))).status).toBe(400);
    }
    expect((await call('POST', '/v1/admin/media', new Uint8Array([7]))).status).toBe(429);
  });

  it('images and files each have their own hourly limit', async () => {
    const { call } = await admin(async () => undefined);
    for (let index = 0; index < 120; index += 1) {
      expect((await call('POST', '/v1/admin/media', new Uint8Array([index]))).status).toBe(400);
    }
    expect(await call('POST', '/v1/admin/media', new Uint8Array([7]))).toEqual({
      status: 429,
      body: { error: 'rate_limited' },
    });
    for (let index = 0; index < 120; index += 1) {
      const file = new TextEncoder().encode(`file ${index}`);
      expect((await call('POST', '/v1/admin/uploads', file)).status).toBe(200);
    }
    expect((await call('POST', '/v1/admin/uploads', new TextEncoder().encode('x'))).status).toBe(
      429,
    );
  });

  it('refuses a file past the pending uploads cap', async () => {
    const { call, seeded, store } = await admin(async () => undefined);
    await seeded.db.query(
      `insert into blobs (id, owner, kind, size, sha256, content_type, created_at)
       values ($1, $2, 'upload', $3, $4, 'text/plain', $5)`,
      ['f'.repeat(32), store.owner, MAX_PENDING_UPLOAD_BYTES - 1, SHA, NOW],
    );
    expect(await call('POST', '/v1/admin/uploads', new TextEncoder().encode('a'))).toMatchObject({
      status: 200,
    });
    expect(await call('POST', '/v1/admin/uploads', new TextEncoder().encode('b'))).toEqual({
      status: 409,
      body: { error: 'uploads_full', max: MAX_PENDING_UPLOAD_BYTES },
    });
  });
});
