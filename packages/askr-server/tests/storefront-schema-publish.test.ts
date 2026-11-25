import { FIELD_SCHEMA_D_TAG, KIND_FIELD_SCHEMA, parseFieldSchema } from '@elisym/askr';
import type { StoreCatalog } from '@elisym/askr-agent';
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure';
import { describe, expect, it } from 'vitest';
import { createAdminApi } from '../src/admin/api';
import { KIND_HTTP_AUTH, sha256Hex } from '../src/admin/nip98';
import { ShopRateLimiter } from '../src/connectors/http';
import { ConnectorService } from '../src/connectors/service';
import { StorefrontDirectory } from '../src/state/storefront';
import { MemoryRelay } from './connectors/helpers';
import { HOLDER, NOW, stateWith, storeRecord, syntheticStore } from './fixtures';

const BASE = 'https://api.askr.test';
const SCHEMA = {
  fields: [
    {
      name: 'allergens',
      label: 'Allergens',
      type: 'multi-enum',
      strict: true,
      values: [{ id: 'milk', label: 'Milk' }],
    },
  ],
};

async function setup(source: 'admin' | 'catalog', status: 'active' | 'pending' = 'active') {
  const store = syntheticStore();
  const seeded = await stateWith([storeRecord(store, status)]);
  const relay = new MemoryRelay();
  const storefront = new StorefrontDirectory(seeded.db);
  const reloads: string[] = [];
  const api = createAdminApi({
    directory: seeded.directory,
    publicBase: BASE,
    syncClient: relay,
    storeEventsChanged: () => undefined,
    connectors: new ConnectorService({
      directory: seeded.directory,
      holder: HOLDER,
      client: relay,
      configFor: () => undefined,
      limiter: new ShopRateLimiter(0),
    }),
    storefront: {
      directory: storefront,
      sideFor: () => undefined,
      reloadStore: (owner) => reloads.push(owner),
      catalogFor: () => ({ config: { source: { kind: source } } }) as unknown as StoreCatalog,
    } as never,
    now: () => NOW,
  });
  const call = async (body: unknown) => {
    const text = JSON.stringify(body);
    const path = '/v1/admin/schema';
    const event = finalizeEvent(
      {
        kind: KIND_HTTP_AUTH,
        created_at: NOW,
        tags: [
          ['u', `${BASE}${path}`],
          ['method', 'PUT'],
          ['payload', sha256Hex(text)],
          ['nonce', Buffer.from(generateSecretKey()).toString('hex')],
        ],
        content: '',
      },
      store.ownerSecret,
    );
    const response = await api({
      request: new Request(`http://internal${path}`, {
        method: 'PUT',
        headers: {
          authorization: `Nostr ${Buffer.from(JSON.stringify(event)).toString('base64')}`,
        },
        body: text,
      }),
      clientAddress: '203.0.113.9',
    });
    return { status: response?.status, body: (await response?.json()) as Record<string, unknown> };
  };
  return { store, seeded, relay, storefront, reloads, call };
}

describe('PUT /v1/admin/schema (4.5)', () => {
  it('publishes the schema signed by the server K, unstricts what the merchant removed, reloads', async () => {
    const { call, relay, store, seeded, storefront, reloads } = await setup('admin');
    await seeded.db.query("insert into schema_strict_names (owner, name) values ($1, 'halal')", [
      store.owner,
    ]);
    const result = await call({ schema: SCHEMA, unstrict: ['halal'] });
    expect(result.status).toBe(200);
    const [event] = relay.published;
    expect(event?.pubkey).toBe(store.catalogKey);
    expect(event?.kind).toBe(KIND_FIELD_SCHEMA);
    expect(event?.tags).toContainEqual(['d', FIELD_SCHEMA_D_TAG]);
    expect(event && parseFieldSchema(event)?.fields.map((field) => field.name)).toEqual([
      'allergens',
    ]);
    expect((await storefront.storedSchema(store.owner)).stickyStrictNames).toEqual([]);
    expect(reloads).toEqual([store.owner]);
  });

  it('refuses a bad schema, a catalog-source store and an inactive one', async () => {
    const admin = await setup('admin');
    expect(
      (await admin.call({ schema: { fields: [{ name: 'x', label: 'X', type: 'enum' }] } })).body,
    ).toMatchObject({ error: 'bad_schema' });
    expect((await (await setup('catalog')).call({ schema: SCHEMA })).body).toEqual({
      error: 'schema_by_merchant_key',
    });
    expect((await (await setup('admin', 'pending')).call({ schema: SCHEMA })).body).toEqual({
      error: 'inactive',
    });
  });
});
