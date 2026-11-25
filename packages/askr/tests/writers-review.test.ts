import { createHash } from 'node:crypto';
import type { NostrEvent } from 'nostr-tools';
import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../src/admin-auth';
import { FIELD_SCHEMA_D_TAG, KIND_FIELD_SCHEMA, LIMITS } from '../src/constants';
import { buildCatalogAuth } from '../src/events/catalog-auth';
import {
  type CatalogItemInput,
  buildCatalogItemEvent,
  parseCatalogItem,
} from '../src/events/catalog-item';
import {
  type FieldSchemaInput,
  FieldSchemaInputSchema,
  buildFieldSchemaEvent,
  effectiveFieldSchema,
} from '../src/events/field-schema';
import { FieldValueError, readStoreSchema, setFieldSchema, syncCatalog } from '../src/sync';
import { MemoryRelay, NOW, sign, testKey } from './fixtures';

const owner = testKey();
const catalog = testKey();
const API = 'https://api.test';
const attr = (name: string, value: string) => ({ name, value });

const BASE: CatalogItemInput = {
  d: 'a',
  title: 'A',
  price: { amount: '1', currency: 'USD' },
};

const SCHEMA_INPUT: FieldSchemaInput = {
  fields: [
    {
      name: 'size',
      label: 'Size',
      type: 'enum',
      strict: true,
      values: [
        { id: 's', label: 'S' },
        { id: 'm', label: 'M' },
      ],
    },
    {
      name: 'allergens',
      label: 'Allergens',
      type: 'multi-enum',
      strict: true,
      values: [
        { id: 'milk', label: 'Milk' },
        { id: 'nuts', label: 'Nuts' },
      ],
    },
  ],
};
const SCHEMA = effectiveFieldSchema(FieldSchemaInputSchema.parse(SCHEMA_INPUT));

function relayWithGrant(): MemoryRelay {
  const relay = new MemoryRelay();
  relay.events.push(
    sign(buildCatalogAuth({ key: catalog.pubkey, mode: 'self-host', createdAt: NOW - 100 }), owner),
  );
  return relay;
}

describe('the listing builder (4.2, R2, S2)', () => {
  it('refuses a name with new values mixed into preserved ones', () => {
    expect(() =>
      buildCatalogItemEvent({
        ...BASE,
        attrs: [attr('size', 's')],
        preservedAttrs: [attr('size', 'm')],
        preservedSource: [attr('size', 'm')],
      }),
    ).toThrow('mixes new values with preserved ones');
    // A name written back as it was, split at the 30th tag, builds.
    expect(() =>
      buildCatalogItemEvent({
        ...BASE,
        attrs: [attr('allergens', 'milk')],
        preservedAttrs: [attr('allergens', 'nuts')],
        preservedSource: [attr('allergens', 'milk'), attr('allergens', 'nuts')],
      }),
    ).not.toThrow();
    // One value short of the source is a mix too.
    expect(() =>
      buildCatalogItemEvent({
        ...BASE,
        attrs: [attr('allergens', 'milk')],
        preservedAttrs: [attr('allergens', 'nuts')],
        preservedSource: [
          attr('allergens', 'milk'),
          attr('allergens', 'nuts'),
          attr('allergens', 'x'),
        ],
      }),
    ).toThrow('mixes');
  });

  it('needs the source of preserved attrs, each as often as the source has it', () => {
    expect(() => buildCatalogItemEvent({ ...BASE, preservedAttrs: [attr('a', 'x')] })).toThrow(
      'preserved attributes need the listing',
    );
    expect(() =>
      buildCatalogItemEvent({
        ...BASE,
        preservedAttrs: [attr('a', 'x'), attr('a', 'x')],
        preservedSource: [attr('a', 'x')],
      }),
    ).toThrow('a preserved attribute must be one the source listing has');
    expect(() =>
      buildCatalogItemEvent({
        ...BASE,
        preservedAttrs: [attr('a', 'x'), attr('a', 'x')],
        preservedSource: [attr('a', 'x'), attr('a', 'x')],
      }),
    ).not.toThrow();
  });

  it('takes the schema names of an effective schema with sticky names', () => {
    const names = (count: number) => Array.from({ length: count }, (_, index) => `n${index}`);
    const most = LIMITS.MAX_SCHEMA_FIELDS + LIMITS.MAX_ATTR_TAGS;
    expect(() => buildCatalogItemEvent({ ...BASE, fieldNames: names(most) })).not.toThrow();
    expect(() => buildCatalogItemEvent({ ...BASE, fieldNames: names(most + 1) })).toThrow();
  });

  it('never lists a reserved name as dropped', () => {
    const template = buildCatalogItemEvent({ ...BASE, createdAt: NOW - 10 });
    template.tags.push(
      ['attr', 'sku', ''],
      ['attr', 'source-id', 'x'.repeat(LIMITS.ATTR_VALUE_CHARS + 1)],
      ['attr', 'note', ''],
    );
    const item = parseCatalogItem(sign(template, catalog), { now: NOW });
    expect(item?.droppedAttrNames).toEqual(['note']);
  });
});

describe('syncCatalog checks what it publishes (4.2)', () => {
  it('checks preserved tags with the new ones', async () => {
    await expect(
      syncCatalog({
        signer: catalog.secretKey,
        store: owner.pubkey,
        client: relayWithGrant(),
        now: NOW,
        sleep: async () => {},
        schema: SCHEMA,
        items: [
          {
            ...BASE,
            attrs: [attr('allergens', 'milk')],
            preservedAttrs: [attr('size', 'xl')],
            preservedSource: [attr('size', 'xl')],
          },
        ],
      }),
    ).rejects.toThrow(FieldValueError);
  });

  it('publishes under an effective schema of more than 30 names', async () => {
    const fields = Array.from({ length: LIMITS.MAX_SCHEMA_FIELDS }, (_, index) => ({
      name: `f${index}`,
      label: `F${index}`,
      type: 'text' as const,
    }));
    // More sticky names than a listing has attr tags: only the names an item uses go with it.
    const sticky = Array.from({ length: LIMITS.MAX_ATTR_TAGS + 1 }, (_, index) => `s${index}`);
    const wide = effectiveFieldSchema(FieldSchemaInputSchema.parse({ fields }), sticky);
    const relay = relayWithGrant();
    const free = Array.from({ length: LIMITS.MAX_ATTRS }, (_, index) => attr(`free${index}`, 'v'));
    const diff = await syncCatalog({
      signer: catalog.secretKey,
      store: owner.pubkey,
      client: relay,
      now: NOW,
      sleep: async () => {},
      schema: wide,
      items: [{ ...BASE, attrs: [...free, attr('f0', 'x')] }],
    });
    expect(diff.created).toEqual(['a']);
  });
});

type Answer = Response | (() => Response) | Error;

function server(answer: Answer) {
  return (async () => {
    if (answer instanceof Error) {
      throw answer;
    }
    return typeof answer === 'function' ? answer() : answer.clone();
  }) as typeof fetch;
}

function schemaEvent(content: string, createdAt: number, author = catalog): NostrEvent {
  return sign(
    {
      kind: KIND_FIELD_SCHEMA,
      created_at: createdAt,
      tags: [['d', FIELD_SCHEMA_D_TAG]],
      content,
    },
    author,
  );
}

function read(relay: MemoryRelay, fetcher: typeof fetch) {
  return readStoreSchema({
    signer: catalog.secretKey,
    store: owner.pubkey,
    client: relay,
    now: NOW,
    apiBase: API,
    fetcher,
  });
}

describe('readStoreSchema (4.2, 4.1)', () => {
  const published = buildFieldSchemaEvent({ ...SCHEMA_INPUT, createdAt: NOW - 50 });

  it('reads a server answer larger than an event may be', async () => {
    const fields = Array.from({ length: LIMITS.MAX_SCHEMA_FIELDS }, (_, fieldIndex) => ({
      name: `f${fieldIndex}`,
      label: 'L'.repeat(64),
      type: 'enum',
      values: Array.from({ length: 40 }, (_, valueIndex) => ({
        id: `v${valueIndex}`,
        label: 'V'.repeat(64),
      })),
      retired: [],
      facet: false,
      onCard: false,
      strict: false,
    }));
    const body = JSON.stringify({ schema: { fields }, stickyStrictNames: [], undefinedStrict: [] });
    expect(body.length).toBeGreaterThan(LIMITS.SCHEMA_BYTES);
    const result = await read(relayWithGrant(), server(new Response(body)));
    expect(result?.source).toBe('server');
    expect(result?.schema.fields).toHaveLength(LIMITS.MAX_SCHEMA_FIELDS);
  });

  it('puts the server’s placeholders back from the sticky names only', async () => {
    const answer = Response.json({
      schema: {
        fields: [
          ...SCHEMA.fields,
          { name: 'halal', label: 'halal', type: 'text', strict: true },
          { name: 'gone', label: 'gone', type: 'text', strict: true },
        ],
      },
      stickyStrictNames: ['halal', 'size', 'allergens'],
      undefinedStrict: ['halal', 'gone'],
    });
    const result = await read(relayWithGrant(), server(answer));
    expect(result?.schema.fields.map((field) => field.name)).toEqual([
      'size',
      'allergens',
      'halal',
    ]);
    expect(result?.schema.undefinedStrict).toEqual(['halal']);
    expect(result?.fallback).toBeUndefined();
  });

  it('says why it fell back to the relay', async () => {
    const relay = relayWithGrant();
    relay.events.push(sign(published, catalog));
    const notReady = await read(
      relay,
      server(Response.json({ error: 'not_ready' }, { status: 503 })),
    );
    expect(notReady?.source).toBe('relay');
    expect(notReady?.fallback).toContain('503');
    const unreadable = await read(relay, server(Response.json({ schema: { fields: 'x' } })));
    expect(unreadable?.fallback).toBe("the server's schema could not be read");
    const offline = await read(relay, server(new Error('offline')));
    expect(offline?.fallback).toContain('offline');
  });

  it('takes the newest readable schema K signed, never another author’s', async () => {
    const relay = relayWithGrant();
    relay.events.push(sign(published, catalog));
    relay.events.push(schemaEvent('{ broken', NOW - 10));
    relay.events.push(
      schemaEvent(
        JSON.stringify({ v: 1, fields: [{ name: 'evil', label: 'E', type: 'text' }] }),
        NOW - 5,
        owner,
      ),
    );
    const down = server(new Error('offline'));
    const result = await read(relay, down);
    expect(result?.schema.fields.map((field) => field.name)).toEqual(['size', 'allergens']);
    // Nothing readable at all: no schema.
    const empty = relayWithGrant();
    empty.events.push(schemaEvent('{ broken', NOW - 10));
    expect(await read(empty, down)).toBeUndefined();
  });
});

describe('setFieldSchema (4.5, R9)', () => {
  it('warns whenever the strict names could not be read from the server', async () => {
    const relay = relayWithGrant();
    const result = await setFieldSchema({
      signer: catalog.secretKey,
      store: owner.pubkey,
      client: relay,
      now: NOW,
      apiBase: API,
      fetcher: server(new Error('offline')),
      schema: SCHEMA_INPUT,
    });
    expect(relay.published).toContain(result.event);
    expect(result.undefinedStrict).toEqual([]);
    expect(result.serverWarning).toContain('offline');
    const notReady = await setFieldSchema({
      signer: catalog.secretKey,
      store: owner.pubkey,
      client: relayWithGrant(),
      now: NOW,
      apiBase: API,
      fetcher: server(() => Response.json({ error: 'not_ready' }, { status: 503 })),
      schema: SCHEMA_INPUT,
    });
    expect(notReady.serverWarning).toContain('503');
  });

  it('dates the schema after its newest version and its newest deletion', async () => {
    const relay = relayWithGrant();
    relay.events.push(schemaEvent(JSON.stringify({ v: 1, fields: [] }), NOW + 50));
    relay.events.push(
      sign(
        {
          kind: 5,
          created_at: NOW + 80,
          tags: [['a', `${KIND_FIELD_SCHEMA}:${catalog.pubkey}:${FIELD_SCHEMA_D_TAG}`]],
          content: '',
        },
        catalog,
      ),
    );
    const result = await setFieldSchema({
      signer: catalog.secretKey,
      store: owner.pubkey,
      client: relay,
      now: NOW,
      apiBase: API,
      fetcher: server(new Error('offline')),
      schema: SCHEMA_INPUT,
    });
    expect(result.event.created_at).toBe(NOW + 81);
    const fresh = await setFieldSchema({
      signer: catalog.secretKey,
      store: owner.pubkey,
      client: relayWithGrant(),
      now: NOW,
      apiBase: API,
      fetcher: server(new Error('offline')),
      schema: SCHEMA_INPUT,
    });
    expect(fresh.event.created_at).toBe(NOW);
  });
});

describe('sha256Hex', () => {
  it('hashes bytes as bytes and text as UTF-8', async () => {
    const bytes = new Uint8Array([0xff, 0x00, 0x80]);
    expect(await sha256Hex(bytes)).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(await sha256Hex('ÿ')).toBe(createHash('sha256').update('ÿ', 'utf8').digest('hex'));
    expect(await sha256Hex(new Uint8Array([0xff]))).not.toBe(await sha256Hex('ÿ'));
  });
});
