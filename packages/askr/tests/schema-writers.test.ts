import { verifyEvent } from 'nostr-tools/pure';
import { describe, expect, it } from 'vitest';
import { KIND_HTTP_AUTH } from '../src/admin-auth';
import { KIND_FIELD_SCHEMA } from '../src/constants';
import { buildCatalogAuth } from '../src/events/catalog-auth';
import { parseCatalogItem } from '../src/events/catalog-item';
import {
  type FieldSchemaInput,
  attrProblems,
  effectiveFieldSchema,
  parseFieldSchema,
} from '../src/events/field-schema';
import { FieldValueError, readStoreSchema, setFieldSchema, syncCatalog } from '../src/sync';
import { MemoryRelay, NOW, sign, testKey } from './fixtures';

const owner = testKey();
const catalog = testKey();
const API = 'https://api.test';

const SCHEMA: FieldSchemaInput = {
  fields: [
    {
      name: 'allergens',
      label: 'Allergens',
      type: 'multi-enum',
      values: [
        { id: 'milk', label: 'Milk' },
        { id: 'nuts', label: 'Nuts' },
      ],
      strict: true,
    },
    { name: 'spice', label: 'Spice', type: 'enum', values: [{ id: 'hot', label: 'Hot' }] },
    { name: 'vegan', label: 'Vegan', type: 'bool' },
    { name: 'kcal', label: 'Calories', type: 'number' },
    { name: 'note', label: 'Note', type: 'text' },
  ],
};

function relayWithGrant(): MemoryRelay {
  const relay = new MemoryRelay();
  relay.events.push(
    sign(buildCatalogAuth({ key: catalog.pubkey, mode: 'self-host', createdAt: NOW - 100 }), owner),
  );
  return relay;
}

function parsedSchema() {
  const relay = relayWithGrant();
  return { relay, schema: effectiveFieldSchema(parseFieldSchemaOf(SCHEMA), []) };
}

function parseFieldSchemaOf(input: FieldSchemaInput) {
  const fields = input.fields.map((field) => ({
    name: field.name,
    label: field.label,
    type: field.type,
    values: (field.values ?? []).map((value) => ({ ...value, aliases: [] })),
    retired: [],
    facet: false,
    onCard: false,
    strict: field.strict ?? false,
  }));
  return { fields };
}

const attr = (name: string, value: string) => ({ name, value });

describe('attrProblems (4.2)', () => {
  const schema = effectiveFieldSchema(parseFieldSchemaOf(SCHEMA), ['halal']);

  it('accepts what reads back as stated, free attrs unchecked', () => {
    expect(
      attrProblems(schema, [
        attr('allergens', 'milk'),
        attr('allergens', 'nuts'),
        attr('allergens', 'all-listed'),
        attr('spice', 'none'),
        attr('vegan', 'yes'),
        attr('kcal', '-12.5'),
        attr('note', 'anything'),
        attr('colour', 'whatever'),
      ]),
    ).toEqual([]);
    expect(attrProblems(schema, [attr('allergens', 'none')])).toEqual([]);
  });

  it('names every value that would read as unknown', () => {
    expect(
      attrProblems(schema, [
        attr('allergens', 'gluten'),
        attr('allergens', 'none'),
        attr('spice', 'hot'),
        attr('spice', 'mild'),
        attr('vegan', 'true'),
        attr('kcal', '1e3'),
        attr('halal', 'yes'),
      ]),
    ).toEqual([
      'Allergens (allergens): "gluten" is not one of milk, nuts',
      'Allergens (allergens): "none" stands alone',
      'Spice (spice) takes one value, not hot, mild',
      'Vegan (vegan): "true" is not yes or no',
      'Calories (kcal): "1e3" is not a plain number',
      'halal (halal) is strict but has no definition: define it in the field schema or unstrict it',
    ]);
    expect(attrProblems(schema, [attr('allergens', 'all-listed')])).toEqual([
      'Allergens (allergens): "all-listed" needs at least one value',
    ]);
    expect(attrProblems(schema, [attr('spice', 'mild')])).toEqual([
      'Spice (spice): "mild" is not one of hot',
    ]);
  });
});

describe('syncCatalog with the store schema (4.2)', () => {
  it('refuses a bad value before publishing anything', async () => {
    const { relay, schema } = parsedSchema();
    const before = relay.published.length;
    const sync = syncCatalog({
      signer: catalog.secretKey,
      store: owner.pubkey,
      client: relay,
      now: NOW,
      schema,
      items: [
        {
          d: 'a',
          title: 'A',
          price: { amount: '1', currency: 'USD' },
          attrs: [attr('vegan', 'yes')],
        },
        {
          d: 'b',
          title: 'B',
          price: { amount: '1', currency: 'USD' },
          attrs: [attr('vegan', 'maybe')],
        },
      ],
    });
    await expect(sync).rejects.toBeInstanceOf(FieldValueError);
    await expect(sync).rejects.toThrow('b: Vegan (vegan): "maybe" is not yes or no');
    expect(relay.published.length).toBe(before);
  });

  it('lets schema values past the 30 free attrs through', async () => {
    const { relay, schema } = parsedSchema();
    const free = Array.from({ length: 30 }, (_, index) => attr(`free${index}`, 'x'));
    await syncCatalog({
      signer: catalog.secretKey,
      store: owner.pubkey,
      client: relay,
      now: NOW,
      sleep: async () => {},
      schema,
      items: [
        {
          d: 'a',
          title: 'A',
          price: { amount: '1', currency: 'USD' },
          attrs: [...free, attr('allergens', 'milk')],
        },
      ],
    });
    const [listing] = relay.published;
    if (listing === undefined) {
      throw new Error('nothing published');
    }
    expect(parseCatalogItem(listing)?.rawAttrs).toContainEqual(attr('allergens', 'milk'));
  });
});

describe('the field schema from a writer (4.5, N11)', () => {
  function server(sticky: string[]) {
    const calls: { method: string; url: string; body: string; authorKind: number }[] = [];
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const header = new Headers(init?.headers).get('authorization') ?? '';
      const event = JSON.parse(atob(header.replace('Nostr ', '')));
      expect(verifyEvent(event)).toBe(true);
      expect(event.pubkey).toBe(catalog.pubkey);
      calls.push({
        method: init?.method ?? 'GET',
        url: String(input),
        body: String(init?.body ?? ''),
        authorKind: event.kind,
      });
      if (String(input).includes('/unstrict')) {
        const names: string[] = JSON.parse(String(init?.body)).names;
        sticky = sticky.filter((name) => !names.includes(name));
        return Response.json({ removed: names });
      }
      return Response.json({
        schema: { fields: [] },
        hash: 'h',
        stickyStrictNames: sticky,
        undefinedStrict: sticky,
      });
    }) as typeof fetch;
    return { fetcher, calls };
  }

  it('publishes the schema as K, unstricts on the server and reports strict names left undefined', async () => {
    const relay = relayWithGrant();
    const { fetcher, calls } = server(['allergens', 'halal', 'kosher']);
    const result = await setFieldSchema({
      signer: catalog.secretKey,
      store: owner.pubkey,
      client: relay,
      now: NOW,
      apiBase: API,
      fetcher,
      schema: SCHEMA,
      unstrict: ['kosher'],
    });
    expect(result.event.kind).toBe(KIND_FIELD_SCHEMA);
    expect(result.event.pubkey).toBe(catalog.pubkey);
    expect(parseFieldSchema(result.event)?.fields.map((field) => field.name)).toEqual([
      'allergens',
      'spice',
      'vegan',
      'kcal',
      'note',
    ]);
    expect(result.unstricted).toEqual(['kosher']);
    expect(result.undefinedStrict).toEqual(['halal']);
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `POST ${API}/v1/admin/schema/unstrict?store=${owner.pubkey}`,
      `GET ${API}/v1/admin/schema?store=${owner.pubkey}`,
    ]);
    expect(calls.every((call) => call.authorKind === KIND_HTTP_AUTH)).toBe(true);
  });

  it('refuses a key the owner has not authorized', async () => {
    await expect(
      setFieldSchema({
        signer: catalog.secretKey,
        store: owner.pubkey,
        client: new MemoryRelay(),
        now: NOW,
        apiBase: API,
        fetcher: server([]).fetcher,
        schema: SCHEMA,
      }),
    ).rejects.toThrow('not authorized');
  });

  it('a server that cannot be asked: the schema is out, and the result says so', async () => {
    const relay = relayWithGrant();
    const down = (async () => new Response('', { status: 503 })) as typeof fetch;
    const result = await setFieldSchema({
      signer: catalog.secretKey,
      store: owner.pubkey,
      client: relay,
      now: NOW,
      apiBase: API,
      fetcher: down,
      schema: SCHEMA,
      unstrict: ['x'],
    });
    expect(relay.published).toContain(result.event);
    expect(result.serverWarning).toContain('503');
  });

  it('a sticky name in another case is the published field, never left undefined (round 3 F4)', async () => {
    const { fetcher } = server(['Allergens', 'halal']);
    const result = await setFieldSchema({
      signer: catalog.secretKey,
      store: owner.pubkey,
      client: relayWithGrant(),
      now: NOW,
      apiBase: API,
      fetcher,
      schema: SCHEMA,
    });
    expect(result.undefinedStrict).toEqual(['halal']);
  });

  it('a field named "Allergens" with a sticky "allergens" is one field, never left undefined', async () => {
    const { fetcher } = server(['allergens', 'halal']);
    const capital: FieldSchemaInput = {
      fields: SCHEMA.fields.map((field) =>
        field.name === 'allergens' ? { ...field, name: 'Allergens' } : field,
      ),
    };
    const options = {
      signer: catalog.secretKey,
      store: owner.pubkey,
      client: relayWithGrant(),
      now: NOW,
      apiBase: API,
      fetcher,
    };
    const result = await setFieldSchema({ ...options, schema: capital });
    expect(result.undefinedStrict).toEqual(['halal']);
    const answer = (async () =>
      Response.json({
        schema: { fields: [{ ...capital.fields[0], strict: false }] },
        hash: 'h',
        stickyStrictNames: ['allergens'],
        undefinedStrict: [],
      })) as typeof fetch;
    const read = await readStoreSchema({ ...options, fetcher: answer });
    expect(read?.schema.fields.map((field) => [field.name, field.strict])).toEqual([
      ['Allergens', true],
    ]);
    expect(read?.schema.undefinedStrict).toEqual([]);
  });

  it('an unstrict refused as schema_busy says to run it again; another 409 says refused', async () => {
    const answering = (status: number, body: string) =>
      (async (input: RequestInfo | URL) =>
        String(input).includes('/unstrict')
          ? new Response(body, { status })
          : Response.json({
              schema: { fields: [] },
              hash: 'h',
              stickyStrictNames: [],
              undefinedStrict: [],
            })) as typeof fetch;
    const run = async (fetcher: typeof fetch) =>
      (
        await setFieldSchema({
          signer: catalog.secretKey,
          store: owner.pubkey,
          client: relayWithGrant(),
          now: NOW,
          apiBase: API,
          fetcher,
          schema: SCHEMA,
          unstrict: ['kosher'],
        })
      ).serverWarning;
    expect(await run(answering(409, JSON.stringify({ error: 'schema_busy' })))).toBe(
      "the server was busy saving this store's fields, so nothing was unstricted: run it again to unstrict",
    );
    expect(await run(answering(409, JSON.stringify({ error: 'inactive' })))).toBe(
      'the server refused the unstrict list (409)',
    );
    expect(await run(answering(409, '<html>'))).toBe('the server refused the unstrict list (409)');
    expect(await run(answering(409, 'null'))).toBe('the server refused the unstrict list (409)');
    expect(await run(answering(503, JSON.stringify({ error: 'schema_busy' })))).toBe(
      'the server refused the unstrict list (503)',
    );
  });

  it('a failure of its own words reads plain; a fallback reason loses its end stop (Y5, Y6)', async () => {
    /** A relay that stops answering once the schema is out. */
    class FailingAfterPublish extends MemoryRelay {
      override async query(...args: Parameters<MemoryRelay['query']>) {
        if (this.published.length > 0) {
          throw new Error('relay parser failed');
        }
        return super.query(...args);
      }
    }
    const relay = new FailingAfterPublish();
    relay.events.push(...relayWithGrant().events);
    const down = (async () => new Response('', { status: 503 })) as typeof fetch;
    const failed = await setFieldSchema({
      signer: catalog.secretKey,
      store: owner.pubkey,
      client: relay,
      now: NOW,
      apiBase: API,
      fetcher: down,
      schema: SCHEMA,
    });
    expect(failed.serverWarning).toBe(
      'the server answer could not be read; run it again to check the strict names',
    );
    const offline = (async () => {
      throw new Error('offline.');
    }) as typeof fetch;
    const fallback = await setFieldSchema({
      signer: catalog.secretKey,
      store: owner.pubkey,
      client: relayWithGrant(),
      now: NOW,
      apiBase: API,
      fetcher: offline,
      schema: SCHEMA,
    });
    expect(fallback.serverWarning).toBe(
      'strict names without a definition could not be checked: the server could not be asked: offline',
    );
  });

  it('a server answer it cannot read, or a failure ending in a stop, reads as one plain reason (F10, K9)', async () => {
    const unreadable = (async (input: RequestInfo | URL) =>
      String(input).includes('/unstrict')
        ? new Response('<html>oops', { status: 200 })
        : Response.json({
            schema: { fields: [] },
            hash: 'h',
            stickyStrictNames: [],
            undefinedStrict: [],
          })) as typeof fetch;
    const run = (fetcher: typeof fetch) =>
      setFieldSchema({
        signer: catalog.secretKey,
        store: owner.pubkey,
        client: relayWithGrant(),
        now: NOW,
        apiBase: API,
        fetcher,
        schema: SCHEMA,
        unstrict: ['kosher'],
      });
    expect((await run(unreadable)).serverWarning).toBe(
      'the server answered the unstrict list with something unreadable',
    );
    const stopped = (async () => {
      throw new Error('socket closed.');
    }) as typeof fetch;
    expect((await run(stopped)).serverWarning).toBe(
      'the server could not be asked to unstrict: socket closed',
    );
    const silent = (async () => {
      throw new Error('');
    }) as typeof fetch;
    expect((await run(silent)).serverWarning).toBe(
      'the server could not be asked to unstrict: no reason given',
    );
  });

  it('reads the server schema with its sticky names, or the relay copy when the server is out', async () => {
    const relay = relayWithGrant();
    const { fetcher } = server(['halal']);
    const fromServer = await readStoreSchema({
      signer: catalog.secretKey,
      store: owner.pubkey,
      client: relay,
      now: NOW,
      apiBase: API,
      fetcher,
    });
    expect(fromServer?.source).toBe('server');
    expect(fromServer?.schema.undefinedStrict).toEqual(['halal']);

    const down = (async () => {
      throw new Error('offline');
    }) as typeof fetch;
    const nothing = await readStoreSchema({
      signer: catalog.secretKey,
      store: owner.pubkey,
      client: relay,
      now: NOW,
      apiBase: API,
      fetcher: down,
    });
    expect(nothing).toBeUndefined();
    await setFieldSchema({
      signer: catalog.secretKey,
      store: owner.pubkey,
      client: relay,
      now: NOW,
      apiBase: API,
      fetcher: down,
      schema: SCHEMA,
    });
    const fromRelay = await readStoreSchema({
      signer: catalog.secretKey,
      store: owner.pubkey,
      client: relay,
      now: NOW,
      apiBase: API,
      fetcher: down,
    });
    expect(fromRelay?.source).toBe('relay');
    expect(fromRelay?.schema.fields.map((field) => field.name)).toContain('allergens');
  });
});
