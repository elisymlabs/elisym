import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { buildCatalogItemEvent } from '@elisym/askr';
import type { StoreCatalog } from '@elisym/askr-agent';
import { KIND_PRODUCT } from '@elisym/commerce';
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { createAdminApi } from '../src/admin/api';
import { KIND_HTTP_AUTH, checkNip98, sha256Hex } from '../src/admin/nip98';
import { ShopRateLimiter } from '../src/connectors/http';
import { ConnectorService } from '../src/connectors/service';
import { MAX_FILE_BODY_BYTES, bodyLimitOf, serveGateway } from '../src/gateway/http';
import { MEDIA_MAX_SIDE, MediaDirectory } from '../src/media/media';
import { ByteLru, MEDIA_CACHE_TTL_MS, createMediaRoute } from '../src/media/route';
import { UPLOAD_UNUSED_SECS, sniffUpload } from '../src/media/uploads';
import { ParserPool } from '../src/parser/pool';
import { BLOB_CHUNK_BYTES, BlobStore } from '../src/state/blobs';
import { ImportDirectory } from '../src/state/imports';
import { StorefrontDirectory } from '../src/state/storefront';
import { TranslationDirectory } from '../src/state/translations';
import { MemoryRelay } from './connectors/helpers';
import { HOLDER, NOW, stateWith, storeRecord, syntheticStore } from './fixtures';

const BASE = 'https://api.askr.test';
const MEDIA_BASE = 'https://media.askr.test';
const ENTRY = fileURLToPath(new URL('../dist/parser-child.js', import.meta.url));
/** Media is decoded in the parser child (5.7, N15), as the server does. */
const encoder = new ParserPool({ entry: ENTRY, requireOomAdjust: false });
const encodeMedia = (bytes: Uint8Array) => encoder.encodeMedia(bytes);

async function png(width: number, height: number): Promise<Uint8Array> {
  return new Uint8Array(
    await sharp({ create: { width, height, channels: 3, background: { r: 10, g: 120, b: 40 } } })
      .png()
      .toBuffer(),
  );
}

async function setup() {
  const store = syntheticStore();
  const seeded = await stateWith([storeRecord(store)]);
  const blobs = new BlobStore(seeded.db);
  const media = new MediaDirectory(seeded.db, blobs, MEDIA_BASE);
  return { store, seeded, blobs, media, storefront: new StorefrontDirectory(seeded.db) };
}

describe('binary bodies (5.2)', () => {
  it('NIP-98 hashes the raw bytes of a file', () => {
    const secret = generateSecretKey();
    const bytes = new Uint8Array([0xff, 0xfe, 0x00, 0x80, 0x41]);
    const event = finalizeEvent(
      {
        kind: KIND_HTTP_AUTH,
        created_at: NOW,
        tags: [
          ['u', `${BASE}/v1/admin/uploads`],
          ['method', 'POST'],
          ['payload', sha256Hex(bytes)],
        ],
        content: '',
      },
      secret,
    );
    const header = `Nostr ${Buffer.from(JSON.stringify(event)).toString('base64')}`;
    const check = (body: Uint8Array) =>
      checkNip98({ header, method: 'POST', publicUrl: `${BASE}/v1/admin/uploads`, body, now: NOW });
    expect(check(bytes).ok).toBe(true);
    // The bytes read as UTF-8 text hash to something else: a text path never passes a file.
    expect(sha256Hex(Buffer.from(bytes).toString('utf8'))).not.toBe(sha256Hex(bytes));
    expect(check(new Uint8Array([1, 2, 3]))).toEqual({ ok: false, reason: 'payload' });
  });

  it('file paths take 15 MB and reach the handler as bytes, untouched', async () => {
    expect(bodyLimitOf('POST', '/v1/admin/uploads', 'Nostr abc')).toBe(MAX_FILE_BODY_BYTES);
    expect(bodyLimitOf('POST', '/v1/admin/media', 'Nostr abc')).toBe(MAX_FILE_BODY_BYTES);
    expect(bodyLimitOf('POST', '/v1/admin/catalog', 'Nostr abc')).toBe(8 * 1024 * 1024);
    let received: Uint8Array | undefined;
    const server = serveGateway(
      async ({ request }) => {
        received = new Uint8Array(await request.arrayBuffer());
        return new Response(null, { status: 204 });
      },
      { port: 0, trustProxy: false },
    );
    await new Promise((resolve) => server.once('listening', resolve));
    const { port } = server.address() as AddressInfo;
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0x00, 0xc3, 0x28, 0x80]);
    await fetch(`http://127.0.0.1:${port}/v1/admin/uploads`, {
      method: 'POST',
      headers: { authorization: 'Nostr abc' },
      body: bytes,
    });
    server.close();
    expect([...(received ?? [])]).toEqual([...bytes]);
  });
});

describe('BlobStore (5.6)', () => {
  it('writes a file as chunks and reads it back whole; usage per kind; cascade on delete', async () => {
    const { store, seeded, blobs } = await setup();
    const bytes = new Uint8Array(BLOB_CHUNK_BYTES * 2 + 123).map((_unused, index) => index % 251);
    const blob = await blobs.put(store.owner, 'upload', bytes, 'text/plain', NOW);
    const [chunks] = await seeded.db.query<{ count: number }>(
      'select count(*)::int as count from blob_chunks where blob_id = $1',
      [blob.id],
    );
    expect(chunks?.count).toBe(3);
    expect(await blobs.read(blob.id)).toEqual(bytes);
    expect(await blobs.usage(store.owner, 'upload')).toBe(bytes.length);
    expect(await blobs.usage(store.owner, 'media')).toBe(0);
    // Two files at once cannot pass a cap together.
    const cap = bytes.length + 10;
    const both = await Promise.all([
      blobs.putWithin(store.owner, 'upload', new Uint8Array(8), null, cap, NOW),
      blobs.putWithin(store.owner, 'upload', new Uint8Array(8), null, cap, NOW),
    ]);
    expect(both.filter((result) => result === 'full')).toHaveLength(1);
    // A lost chunk never reads as a shorter file.
    await seeded.db.query('delete from blob_chunks where blob_id = $1 and seq = 1', [blob.id]);
    expect(await blobs.read(blob.id)).toBeUndefined();
    await seeded.db.query('delete from stores where owner = $1', [store.owner]);
    expect(await blobs.info(blob.id)).toBeUndefined();
  });
});

describe('media (5.6)', () => {
  it('re-encodes to WebP within 2048 px, upright, with no metadata', async () => {
    const jpeg = new Uint8Array(
      await sharp({
        create: { width: 3000, height: 1200, channels: 3, background: { r: 1, g: 2, b: 3 } },
      })
        .jpeg()
        .withMetadata({ orientation: 6, exif: { IFD0: { Copyright: 'secret gps here' } } })
        .toBuffer(),
    );
    const encoded = await encodeMedia(jpeg);
    expect(encoded).toBeDefined();
    const meta = await sharp(encoded?.data).metadata();
    expect(meta.format).toBe('webp');
    // Orientation 6 turns it upright: tall now, the long side capped.
    expect([meta.width, meta.height]).toEqual([819, MEDIA_MAX_SIDE]);
    expect(meta.exif).toBeUndefined();
    expect(meta.orientation).toBeUndefined();
    expect(await encodeMedia(new TextEncoder().encode('<svg></svg>'))).toBeUndefined();
  });

  it('refuses an image above the pixel cap before decoding it', async () => {
    const huge = new Uint8Array(
      await sharp({
        create: { width: 8000, height: 6000, channels: 3, background: { r: 0, g: 0, b: 0 } },
      })
        .png({ compressionLevel: 9 })
        .toBuffer(),
    );
    expect(await encodeMedia(huge)).toBeUndefined();
  });

  it('a public read never gives a store its public id; the upload path does', async () => {
    const { store, media } = await setup();
    expect(await media.existingPublicId(store.owner)).toBeUndefined();
    const given = await media.publicId(store.owner);
    expect(given).toMatch(/^[a-z2-7]{12}$/);
    expect(await media.existingPublicId(store.owner)).toBe(given);
  });

  it('keeps one entry per image within the cap, serves it by public id, removes it', async () => {
    const { store, seeded, media } = await setup();
    const encoded = await encodeMedia(await png(400, 300));
    if (encoded === undefined) {
      throw new Error('no image');
    }
    const first = await media.add(store.owner, encoded, 10_000_000, NOW);
    const again = await media.add(store.owner, encoded, 10_000_000, NOW + 1);
    if (first === 'full' || again === 'full') {
      throw new Error('full');
    }
    expect(again.sha256).toBe(first.sha256);
    expect(await media.list(store.owner)).toHaveLength(1);
    expect(first.url).toMatch(/^https:\/\/media\.askr\.test\/[a-z2-7]{12}\/[0-9a-f]{64}\.webp$/);
    const other = await encodeMedia(await png(401, 300));
    if (other === undefined) {
      throw new Error('no image');
    }
    expect(await media.add(store.owner, other, first.bytes + 10, NOW)).toBe('full');
    const [, publicId = '', sha256 = ''] =
      /\/([a-z2-7]{12})\/([0-9a-f]{64})\.webp$/.exec(first.url) ?? [];
    expect(await media.read(publicId, sha256)).toEqual(encoded.data);
    // An owner move keeps the public id, so printed and shared links still work (M12).
    const moved = '9'.repeat(64);
    await seeded.db.query('update stores set owner = $2 where owner = $1', [store.owner, moved]);
    expect(await media.publicId(moved)).toBe(publicId);
    expect(await media.read(publicId, sha256)).toEqual(encoded.data);
    // A store taken down, or not active, serves no image (2.6).
    await seeded.db.query('update stores set storefront_takedown_at = 1 where owner = $1', [moved]);
    expect(await media.read(publicId, sha256)).toBeUndefined();
    await seeded.db.query(
      "update stores set storefront_takedown_at = null, status = 'suspended' where owner = $1",
      [moved],
    );
    expect(await media.read(publicId, sha256)).toBeUndefined();
    await seeded.db.query("update stores set status = 'active' where owner = $1", [moved]);
    const removed: string[] = [];
    media.onRemoved = (id, hash) => removed.push(`${id}/${hash}`);
    expect(await media.remove(moved, sha256)).toBe(true);
    expect(removed).toEqual([`${publicId}/${sha256}`]);
    expect(await media.read(publicId, sha256)).toBeUndefined();
    const [blobs] = await seeded.db.query<{ count: number }>(
      'select count(*)::int as count from blobs',
    );
    expect(blobs?.count).toBe(0);
  });
});

describe('the media host (5.6, S4)', () => {
  it('answers only its host, immutable and sandboxed, limiting cache misses only', async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const reads: string[] = [];
    const route = createMediaRoute({
      host: 'media.askr.test',
      read: async (publicId, sha256) => {
        reads.push(`${publicId}/${sha256}`);
        return sha256.startsWith('a') ? bytes : undefined;
      },
      missesPerIpPerMinute: 2,
    });
    const get = (host: string, path: string, ip = '203.0.113.9') =>
      route({ request: new Request(`http://${host}${path}`), clientAddress: ip });
    const good = `/abcdefghijkl/${'a'.repeat(64)}.webp`;
    expect(await get('app.askr.test', good)).toBeUndefined();
    const response = await get('media.askr.test', good);
    expect(response?.status).toBe(200);
    expect(response?.headers.get('content-type')).toBe('image/webp');
    expect(response?.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(response?.headers.get('x-content-type-options')).toBe('nosniff');
    // A day, not for good: a takedown or a removal reaches browsers within it.
    expect(response?.headers.get('cache-control')).toBe('public, max-age=86400');
    expect(new Uint8Array((await response?.arrayBuffer()) ?? new ArrayBuffer(0))).toEqual(bytes);
    // Hits are free: many of them, one read.
    for (let index = 0; index < 10; index += 1) {
      expect((await get('media.askr.test', good))?.status).toBe(200);
    }
    expect(reads).toHaveLength(1);
    expect((await get('media.askr.test', `/abcdefghijkl/${'b'.repeat(64)}.webp`))?.status).toBe(
      404,
    );
    expect((await get('media.askr.test', `/abcdefghijkl/${'c'.repeat(64)}.webp`))?.status).toBe(
      429,
    );
    expect((await get('media.askr.test', '/index.html'))?.status).toBe(404);
  });

  it('drops a removed image from its cache at once, and re-reads every image after its TTL', async () => {
    const bytes = new Uint8Array([7]);
    let reads = 0;
    const clock = { now: 1_000 };
    const route = createMediaRoute({
      host: 'media.askr.test',
      read: async () => {
        reads += 1;
        return bytes;
      },
      now: () => clock.now,
    });
    const path = `/abcdefghijkl/${'a'.repeat(64)}.webp`;
    const get = () =>
      route({
        request: new Request(`http://media.askr.test${path}`),
        clientAddress: '203.0.113.9',
      });
    await get();
    await get();
    expect(reads).toBe(1);
    route.invalidate('abcdefghijkl', 'a'.repeat(64));
    await get();
    expect(reads).toBe(2);
    clock.now += MEDIA_CACHE_TTL_MS;
    await get();
    expect(reads).toBe(3);
  });

  it('the LRU keeps the most recent images within its bytes', () => {
    const lru = new ByteLru(10);
    lru.set('a', new Uint8Array(4));
    lru.set('b', new Uint8Array(4));
    lru.get('a');
    lru.set('c', new Uint8Array(4));
    expect(lru.get('b')).toBeUndefined();
    expect(lru.get('a')).toBeDefined();
    expect(lru.size).toBe(8);
  });
});

describe('uploads (5.1)', () => {
  it('sniffs the type from the bytes', async () => {
    expect(sniffUpload(await png(2, 2))).toBe('image/png');
    expect(sniffUpload(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(sniffUpload(new TextEncoder().encode('%PDF-1.7'))).toBe('application/pdf');
    expect(sniffUpload(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1]))).toBe('application/zip');
    expect(sniffUpload(new TextEncoder().encode('title,price\nSoup,5'))).toBe('text/plain');
    expect(
      sniffUpload(new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70])),
    ).toBeUndefined();
    expect(sniffUpload(new Uint8Array([0xc3, 0x28]))).toBeUndefined();
    expect(sniffUpload(new Uint8Array())).toBeUndefined();
  });

  it('an upload no pending import holds is swept a day after it came', async () => {
    const { store, blobs, storefront } = await setup();
    const blob = await blobs.put(store.owner, 'upload', new Uint8Array([1]), 'text/plain', NOW);
    await storefront.sweep(NOW + UPLOAD_UNUSED_SECS - 1);
    expect(await blobs.info(blob.id)).toBeDefined();
    await storefront.sweep(NOW + UPLOAD_UNUSED_SECS);
    expect(await blobs.info(blob.id)).toBeUndefined();
  });
});

function authHeader(secret: Uint8Array, method: string, url: string, body: string | Uint8Array) {
  const empty = typeof body === 'string' ? body === '' : body.length === 0;
  const event = finalizeEvent(
    {
      kind: KIND_HTTP_AUTH,
      created_at: NOW,
      tags: [
        ['u', url],
        ['method', method],
        ...(empty ? [] : [['payload', sha256Hex(body)]]),
        ['nonce', Buffer.from(generateSecretKey()).toString('hex')],
      ],
      content: '',
    },
    secret,
  );
  return `Nostr ${Buffer.from(JSON.stringify(event)).toString('base64')}`;
}

describe('media and upload admin routes (5.2, 5.6)', () => {
  async function admin() {
    const data = await setup();
    const catalogs = new Map<string, StoreCatalog>();
    const relay = new MemoryRelay();
    const client = relay;
    const api = createAdminApi({
      directory: data.seeded.directory,
      publicBase: BASE,
      syncClient: client,
      storeEventsChanged: () => undefined,
      connectors: new ConnectorService({
        directory: data.seeded.directory,
        holder: HOLDER,
        client,
        configFor: () => undefined,
        limiter: new ShopRateLimiter(0),
      }),
      storefront: {
        directory: data.storefront,
        sideFor: () => undefined,
        reloadStore: () => undefined,
        catalogFor: (owner) => catalogs.get(owner),
        media: data.media,
        encodeMedia,
        blobs: data.blobs,
        imports: new ImportDirectory(data.seeded.db),
        translations: new TranslationDirectory(data.seeded.db),
      },
      now: () => NOW,
    });
    const call = async (
      method: string,
      path: string,
      body: Uint8Array | undefined = undefined,
      signed: Uint8Array | undefined = body,
    ) => {
      const response = await api({
        request: new Request(`http://internal${path}`, {
          method,
          headers: {
            authorization: authHeader(
              data.store.ownerSecret,
              method,
              `${BASE}${path}`,
              signed ?? '',
            ),
          },
          ...(body === undefined ? {} : { body }),
        }),
        clientAddress: '203.0.113.9',
      });
      if (response === undefined) {
        throw new Error('not an admin path');
      }
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    return { ...data, call, catalogs, relay };
  }

  it('takes an image, refuses a body whose hash is not the signed one and what is no image', async () => {
    const { call, seeded } = await admin();
    const image = await png(64, 64);
    const added = await call('POST', '/v1/admin/media', image);
    expect(added.status).toBe(200);
    expect((added.body.entry as { url: string }).url).toMatch(/\.webp$/);
    expect((await call('POST', '/v1/admin/media', image, new Uint8Array([9]))).status).toBe(401);
    expect((await call('POST', '/v1/admin/media', new TextEncoder().encode('hello'))).body).toEqual(
      {
        error: 'not_an_image',
      },
    );
    await seeded.db.query('update tiers set media_bytes = 1');
    expect((await call('POST', '/v1/admin/media', await png(65, 64))).body).toMatchObject({
      error: 'media_full',
    });
    expect((await call('GET', '/v1/admin/media')).body).toMatchObject({ max: 1 });
  });

  it('refuses to delete an image a product uses, a hidden one included, or the logo', async () => {
    const { call, catalogs, store, relay } = await admin();
    const added = await call('POST', '/v1/admin/media', await png(32, 32));
    const entry = added.body.entry as { url: string; sha256: string };
    const path = `/v1/admin/media/${entry.sha256}`;
    // Not loaded yet: whether anything uses it is unknown, so nothing is removed.
    expect(await call('DELETE', path)).toEqual({ status: 503, body: { error: 'not_ready' } });
    catalogs.set(store.owner, { items: new Map(), config: {} } as unknown as StoreCatalog);
    // A product K hid still shows it once shown again: in use, though the catalog skips it.
    relay.events.push(
      finalizeEvent(
        buildCatalogItemEvent({
          d: 'soup',
          title: 'Soup',
          description: '',
          price: { amount: '5', currency: 'EUR' },
          images: [entry.url],
          visibility: 'hidden',
          createdAt: NOW - 10,
        }),
        store.catalogSecret,
      ),
    );
    expect((await call('DELETE', path)).body).toEqual({
      error: 'media_in_use',
      products: ['soup'],
      logo: false,
    });
    // Deleted on the relay (NIP-09): no longer in use by it.
    relay.events.push(
      finalizeEvent(
        {
          kind: 5,
          created_at: NOW,
          tags: [['a', `${KIND_PRODUCT}:${store.catalogKey}:soup`]],
          content: '',
        },
        store.catalogSecret,
      ),
    );
    // The logo alone.
    catalogs.set(store.owner, {
      items: new Map(),
      config: { storefront: { logo: entry.sha256 } },
    } as unknown as StoreCatalog);
    expect((await call('DELETE', path)).body).toEqual({
      error: 'media_in_use',
      products: [],
      logo: true,
    });
    catalogs.set(store.owner, { items: new Map(), config: {} } as unknown as StoreCatalog);
    expect((await call('DELETE', path)).status).toBe(200);
    expect((await call('DELETE', path)).status).toBe(404);
  });

  it('a relay that cannot be read answers 503 and removes nothing, never "no products use it"', async () => {
    const { call, catalogs, store, relay } = await admin();
    const added = await call('POST', '/v1/admin/media', await png(32, 32));
    const entry = added.body.entry as { sha256: string };
    catalogs.set(store.owner, { items: new Map(), config: {} } as unknown as StoreCatalog);
    const query = relay.query.bind(relay);
    relay.query = async () => {
      throw new Error('relay down');
    };
    const path = `/v1/admin/media/${entry.sha256}`;
    expect(await call('DELETE', path)).toEqual({ status: 503, body: { error: 'not_ready' } });
    relay.query = query;
    expect((await call('GET', '/v1/admin/media')).body.media).toHaveLength(1);
    expect((await call('DELETE', path)).status).toBe(200);
  });

  it('keeps an import file by its sniffed type, within the pending cap', async () => {
    const { call, blobs, store } = await admin();
    const uploaded = await call('POST', '/v1/admin/uploads', new TextEncoder().encode('a,b\n1,2'));
    expect(uploaded.body).toMatchObject({ type: 'text/plain', size: 7 });
    expect((await call('POST', '/v1/admin/uploads', new Uint8Array([0, 1, 2]))).body).toEqual({
      error: 'unsupported_file',
    });
    expect(await blobs.usage(store.owner, 'upload')).toBe(7);
  });
});
