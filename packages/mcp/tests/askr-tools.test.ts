import {
  type SyncRelayClient,
  buildCatalogAuth,
  buildCatalogItemEvent,
  buildConfigEvent,
} from '@elisym/askr';
import type { Filter, NostrEvent } from 'nostr-tools';
import { matchFilter } from 'nostr-tools/filter';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { bytesToHex } from 'nostr-tools/utils';
import { describe, expect, it } from 'vitest';
import { AgentContext, type AgentInstance } from '../src/context.js';
import { teardownRegistry } from '../src/server.js';
import { buildAgentInstance, scrubAgent } from '../src/tools/agent.js';
import { createAskrTools, defaultAskrDeps } from '../src/tools/askr.js';
import type { ToolResult } from '../src/tools/types.js';

const NOW = Math.floor(Date.now() / 1000);

class MemoryRelay implements SyncRelayClient {
  readonly events: NostrEvent[] = [];
  readonly published: NostrEvent[] = [];
  closed = 0;
  async query(_relays: readonly string[], filter: Filter): Promise<NostrEvent[]> {
    return this.events.filter((event) => matchFilter(filter, event));
  }
  async publish(_relays: readonly string[], event: NostrEvent): Promise<void> {
    this.published.push(event);
    this.events.push(event);
  }
  close(): void {
    this.closed += 1;
  }
}

interface World {
  ctx: AgentContext;
  relay: MemoryRelay;
  owner: Uint8Array;
  catalog: Uint8Array;
  agent: AgentInstance;
}

function world(
  options: {
    authorize?: boolean;
    config?: 'this-key' | 'other-key' | 'none';
    key?: boolean;
    otherPolicyKey?: boolean;
    configAt?: number;
  } = {},
): World {
  const owner = generateSecretKey();
  const catalog = generateSecretKey();
  const relay = new MemoryRelay();
  const ownerPubkey = getPublicKey(owner);
  if (options.authorize !== false) {
    relay.events.push(
      finalizeEvent(
        buildCatalogAuth({ key: getPublicKey(catalog), mode: 'self-host', createdAt: NOW - 100 }),
        owner,
      ),
    );
  }
  const configFor = options.config ?? 'this-key';
  if (configFor !== 'none') {
    const named =
      configFor === 'this-key' ? getPublicKey(catalog) : getPublicKey(generateSecretKey());
    relay.events.push(
      finalizeEvent(
        buildConfigEvent(
          {
            assistant: getPublicKey(generateSecretKey()),
            origins: ['https://shop.example.com'],
            name: 'Example Shop',
            language: 'en',
            currency: 'USD',
            source: { kind: 'catalog' },
            catalogKey: named,
            ...(options.otherPolicyKey ? { policyKey: getPublicKey(generateSecretKey()) } : {}),
            private: {},
            createdAt: options.configAt ?? NOW - 50,
          },
          owner,
        ),
        owner,
      ),
    );
  }
  const agent = {
    client: {} as never,
    identity: {} as never,
    name: 'merchant',
    network: 'devnet',
    security: {},
    ...(options.key === false ? {} : { askr: { secretKey: catalog, store: ownerPubkey } }),
  } as AgentInstance;
  const ctx = new AgentContext();
  ctx.register(agent);
  return { ctx, relay, owner, catalog, agent };
}

/** No Askr server: every schema read falls back to the relay. */
const NO_SERVER = (async () => new Response('', { status: 404 })) as typeof fetch;

function tools(relay: MemoryRelay, fetcher: typeof fetch = NO_SERVER) {
  const list = createAskrTools({
    connect: async () => relay,
    apiBase: 'https://api.test',
    fetcher,
  });
  return (name: string) => {
    const found = list.find((tool) => tool.name === name);
    if (found === undefined) {
      throw new Error(`no tool ${name}`);
    }
    return found;
  };
}

function text(result: ToolResult): string {
  return result.content.map((part) => part.text).join('\n');
}

const SOCKS = { d: 'socks', title: 'Wool socks', price: { amount: '12', currency: 'USD' } };
const HAT = { d: 'hat', title: 'Hat', price: { amount: '20', currency: 'USD' } };

describe('Askr catalog tools', () => {
  it('upserts products, leaves the others, and reports the diff', async () => {
    const run = world();
    const tool = tools(run.relay);
    const first = await tool('askr_upsert_products').handler(run.ctx, {
      products: [SOCKS, HAT],
      dry_run: false,
    });
    expect(first.isError).toBeUndefined();
    expect(JSON.parse(text(first))).toMatchObject({ created: ['socks', 'hat'], dry_run: false });
    expect(JSON.parse(text(first))).not.toHaveProperty('warning');
    const second = await tool('askr_upsert_products').handler(run.ctx, {
      products: [{ ...SOCKS, price: { amount: '13', currency: 'USD' } }],
      dry_run: false,
    });
    expect(JSON.parse(text(second))).toMatchObject({ updated: ['socks'], hidden: [] });
    expect(run.relay.published.every((event) => event.pubkey === getPublicKey(run.catalog))).toBe(
      true,
    );
    expect(run.relay.closed).toBe(2);
  });

  it('hides by id and previews a replace without publishing', async () => {
    const run = world();
    const tool = tools(run.relay);
    await tool('askr_upsert_products').handler(run.ctx, { products: [SOCKS, HAT], dry_run: false });
    const published = run.relay.published.length;
    const preview = await tool('askr_preview_diff').handler(run.ctx, {
      products: [SOCKS],
      replace: true,
    });
    expect(JSON.parse(text(preview))).toMatchObject({
      dry_run: true,
      hidden: ['hat'],
      unchanged: ['socks'],
    });
    const upsertPreview = await tool('askr_preview_diff').handler(run.ctx, {
      products: [SOCKS],
      replace: false,
    });
    expect(JSON.parse(text(upsertPreview))).toMatchObject({ hidden: [], unchanged: ['socks'] });
    expect(run.relay.published).toHaveLength(published);
    const hidden = await tool('askr_hide_products').handler(run.ctx, {
      ids: ['hat'],
      dry_run: false,
    });
    expect(JSON.parse(text(hidden))).toMatchObject({ hidden: ['hat'] });
    expect(run.relay.published.slice(published).map((event) => event.kind)).toEqual([30402, 5]);
  });

  it('sets a policy signed by the catalog key', async () => {
    const run = world();
    const result = await tools(run.relay)('askr_set_policy').handler(run.ctx, {
      slug: 'returns',
      title: 'Returns',
      body: '30 days.',
    });
    expect(JSON.parse(text(result))).toMatchObject({ slug: 'returns' });
    expect(run.relay.published.at(-1)?.kind).toBe(30495);
    expect(run.relay.published.at(-1)?.pubkey).toBe(getPublicKey(run.catalog));
  });

  it('warns when the store config reads from another key, or there is no config', async () => {
    const other = world({ config: 'other-key' });
    const result = await tools(other.relay)('askr_upsert_products').handler(other.ctx, {
      products: [SOCKS],
      dry_run: false,
    });
    expect(JSON.parse(text(result)).warning).toMatch(/another key/);
    const policy = await tools(other.relay)('askr_set_policy').handler(other.ctx, {
      slug: 'returns',
      title: 'Returns',
      body: '30 days.',
    });
    expect(JSON.parse(text(policy)).warning).toMatch(/policies from another key/);
    const none = world({ config: 'none' });
    const preview = await tools(none.relay)('askr_preview_diff').handler(none.ctx, {
      products: [SOCKS],
      replace: false,
    });
    expect(JSON.parse(text(preview)).warning).toMatch(/no published config/);
  });

  it('refuses without a key, and names the key the owner must authorize', async () => {
    const keyless = world({ key: false });
    const missing = await tools(keyless.relay)('askr_upsert_products').handler(keyless.ctx, {
      products: [SOCKS],
      dry_run: false,
    });
    expect(missing.isError).toBe(true);
    expect(text(missing)).toMatch(/askr-key/);

    const unauthorized = world({ authorize: false });
    const refused = await tools(unauthorized.relay)('askr_upsert_products').handler(
      unauthorized.ctx,
      { products: [SOCKS], dry_run: false },
    );
    expect(refused.isError).toBe(true);
    expect(text(refused)).toMatch(/has not authorized this agent's catalog key \(npub1/);
    expect(unauthorized.relay.published).toEqual([]);
    expect(unauthorized.relay.closed).toBe(1);
  });

  it('never touches another key, even one listing the same d', async () => {
    const run = world();
    const stranger = generateSecretKey();
    run.relay.events.push(
      finalizeEvent(buildCatalogItemEvent({ ...SOCKS, createdAt: NOW - 10 }), stranger),
    );
    const hidden = await tools(run.relay)('askr_hide_products').handler(run.ctx, {
      ids: ['socks'],
      dry_run: false,
    });
    expect(JSON.parse(text(hidden))).toMatchObject({ hidden: [] });
    expect(run.relay.published).toEqual([]);
  });

  it('a product only the rules across fields refuse is a readable error, not a publish', async () => {
    // Duplicate option names pass the tool's field schema; the whole input schema in
    // the sync refuses them, and the agent reads "path: message", not a zod dump.
    const run = world();
    const tool = tools(run.relay);
    const result = await tool('askr_upsert_products').handler(run.ctx, {
      products: [
        {
          ...SOCKS,
          options: [
            { name: 'size', values: ['S'] },
            { name: 'size', values: ['M'] },
          ],
        },
      ],
      dry_run: false,
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('options: option names must be unique');
    expect(text(result)).not.toContain('"code"');
    expect(run.relay.published).toHaveLength(0);
  });

  it('a product input the protocol refuses is an error, not a publish', async () => {
    const run = world();
    const [tool] = createAskrTools({ connect: async () => run.relay, fetcher: NO_SERVER }).filter(
      (candidate) => candidate.name === 'askr_upsert_products',
    );
    const parsed = tool?.schema.safeParse({
      products: [{ ...SOCKS, price: { amount: '12.5.1', currency: 'USD' } }],
    });
    expect(parsed?.success).toBe(false);
    const tooMany = tool?.schema.safeParse({
      products: Array.from({ length: 201 }, (_unused, index) => ({ ...SOCKS, d: `p${index}` })),
    });
    expect(tooMany?.success).toBe(false);
  });

  it('loads the catalog key with the agent and zeroes it on teardown', async () => {
    const secret = generateSecretKey();
    const store = getPublicKey(generateSecretKey());
    const instance = await buildAgentInstance('merchant', {
      nostrSecretKey: bytesToHex(generateSecretKey()),
      askrCatalogSecretKey: bytesToHex(secret),
      askrStore: store,
      network: 'devnet',
    });
    expect(instance.askr?.store).toBe(store);
    const loaded = instance.askr?.secretKey;
    expect(loaded && getPublicKey(loaded)).toBe(getPublicKey(secret));
    const ctx = new AgentContext();
    ctx.register(instance);
    await scrubAgent(ctx, instance);
    expect(loaded?.every((byte) => byte === 0)).toBe(true);

    const malformed = await buildAgentInstance('merchant', {
      nostrSecretKey: bytesToHex(generateSecretKey()),
      askrCatalogSecretKey: 'not-hex',
      askrStore: store,
      network: 'devnet',
    });
    expect(malformed.askr).toBeUndefined();
    const storeless = await buildAgentInstance('merchant', {
      nostrSecretKey: bytesToHex(generateSecretKey()),
      askrCatalogSecretKey: bytesToHex(secret),
      network: 'devnet',
    });
    expect(storeless.askr).toBeUndefined();
    for (const agent of [malformed, storeless]) {
      agent.client.close();
    }
  });

  it('a dry run publishes nothing, for an upsert and a hide alike', async () => {
    const run = world();
    const tool = tools(run.relay);
    await tool('askr_upsert_products').handler(run.ctx, { products: [SOCKS], dry_run: false });
    const published = run.relay.published.length;
    const upsert = await tool('askr_upsert_products').handler(run.ctx, {
      products: [HAT, { ...SOCKS, price: { amount: '99', currency: 'USD' } }],
      dry_run: true,
    });
    expect(JSON.parse(text(upsert))).toMatchObject({
      dry_run: true,
      created: ['hat'],
      updated: ['socks'],
    });
    const hide = await tool('askr_hide_products').handler(run.ctx, {
      ids: ['socks'],
      dry_run: true,
    });
    expect(JSON.parse(text(hide))).toMatchObject({ dry_run: true, hidden: ['socks'] });
    expect(run.relay.published).toHaveLength(published);
  });

  it("warns about policies by the config's policy key, not its catalog key", async () => {
    const run = world({ otherPolicyKey: true });
    const tool = tools(run.relay);
    const products = await tool('askr_upsert_products').handler(run.ctx, {
      products: [SOCKS],
      dry_run: false,
    });
    expect(JSON.parse(text(products))).not.toHaveProperty('warning');
    const policy = await tool('askr_set_policy').handler(run.ctx, {
      slug: 'returns',
      title: 'Returns',
      body: '30 days.',
    });
    expect(JSON.parse(text(policy)).warning).toMatch(/policies from another key/);
  });

  it('a config dated in the future does not count yet', async () => {
    const run = world({ configAt: NOW + 3_600 });
    const result = await tools(run.relay)('askr_upsert_products').handler(run.ctx, {
      products: [SOCKS],
      dry_run: false,
    });
    expect(JSON.parse(text(result)).warning).toMatch(/no published config/);
  });

  it('a config that cannot be read after a successful write is a warning, not a failure', async () => {
    const run = world();
    let reads = 0;
    const query = run.relay.query.bind(run.relay);
    run.relay.query = async (relays, filter) => {
      if (filter.kinds?.includes(30496)) {
        reads += 1;
        throw new Error('relay hiccup');
      }
      return query(relays, filter);
    };
    const result = await tools(run.relay)('askr_upsert_products').handler(run.ctx, {
      products: [SOCKS],
      dry_run: false,
    });
    expect(result.isError).toBeUndefined();
    expect(reads).toBe(1);
    expect(JSON.parse(text(result))).toMatchObject({ created: ['socks'] });
    expect(JSON.parse(text(result)).warning).toMatch(/Could not read the store config/);
  });

  it('server teardown zeroes the catalog key', async () => {
    const run = world();
    const key = run.agent.askr?.secretKey;
    run.agent.client = { close: () => undefined } as never;
    run.agent.identity = { scrub: () => undefined } as never;
    await teardownRegistry(run.ctx);
    expect(key?.every((byte) => byte === 0)).toBe(true);
  });

  it("a relay's own refusal is not mistaken for a missing authorization", async () => {
    const run = world();
    run.relay.publish = async () => {
      throw new Error('restricted: not authorized to write here');
    };
    const result = await tools(run.relay)('askr_upsert_products').handler(run.ctx, {
      products: [SOCKS],
      dry_run: false,
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/^Askr: restricted: not authorized/);
    expect(text(result)).not.toMatch(/Authorize it in the Askr admin/);
  });

  it('askr_set_fields publishes the schema as K and reports strict names left undefined', async () => {
    const run = world();
    const asked: string[] = [];
    const server = (async (input: RequestInfo | URL, init?: RequestInit) => {
      asked.push(`${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`);
      if (String(input).includes('/unstrict')) {
        return Response.json({ removed: ['kosher'] });
      }
      return Response.json({
        schema: { fields: [] },
        hash: 'h',
        stickyStrictNames: ['allergens', 'halal'],
        undefinedStrict: ['allergens', 'halal'],
      });
    }) as typeof fetch;
    const result = await tools(
      run.relay,
      server,
    )('askr_set_fields').handler(run.ctx, {
      fields: [
        {
          name: 'allergens',
          label: 'Allergens',
          type: 'multi-enum',
          values: [{ id: 'milk', label: 'Milk' }],
          strict: true,
        },
      ],
      unstrict: ['kosher'],
    });
    expect(result.isError).toBeUndefined();
    const body = JSON.parse(text(result));
    expect(body).toMatchObject({
      fields: 1,
      unstricted: ['kosher'],
      strict_without_definition: ['halal'],
    });
    expect(asked).toEqual(['POST /v1/admin/schema/unstrict', 'GET /v1/admin/schema']);
    const [schemaEvent] = run.relay.published;
    expect(schemaEvent?.kind).toBe(30499);
    expect(schemaEvent?.pubkey).toBe(getPublicKey(run.catalog));
    const refused = tools(run.relay)('askr_set_fields').schema.safeParse({
      fields: [{ name: 'size', label: 'Size', type: 'enum', values: [] }],
    });
    expect(refused.success).toBe(false);
  });

  it('upserts check values against the store schema and refuse a bad one', async () => {
    const run = world();
    const tool = tools(run.relay);
    await tool('askr_set_fields').handler(run.ctx, {
      fields: [
        {
          name: 'allergens',
          label: 'Allergens',
          type: 'multi-enum',
          values: [{ id: 'milk', label: 'Milk' }],
          strict: true,
        },
      ],
      unstrict: [],
    });
    const before = run.relay.published.length;
    const bad = await tool('askr_upsert_products').handler(run.ctx, {
      products: [{ ...SOCKS, attrs: [{ name: 'allergens', value: 'nuts' }] }],
      dry_run: false,
    });
    expect(bad.isError).toBe(true);
    expect(text(bad)).toContain('socks: Allergens (allergens): "nuts" is not one of milk');
    expect(text(bad)).toContain('askr_set_fields');
    expect(run.relay.published.length).toBe(before);
    // Past the 30 free attrs, schema values still go through.
    const free = Array.from({ length: 30 }, (_unused, index) => ({
      name: `f${index}`,
      value: 'x',
    }));
    const good = await tool('askr_upsert_products').handler(run.ctx, {
      products: [{ ...SOCKS, attrs: [...free, { name: 'allergens', value: 'milk' }] }],
      dry_run: false,
    });
    expect(good.isError).toBeUndefined();
    expect(JSON.parse(text(good))).toMatchObject({ created: ['socks'] });
  });

  describe('the store schema from the Askr server (4.2, N11)', () => {
    const MILK_ONLY = {
      name: 'allergens',
      label: 'Allergens',
      type: 'multi-enum',
      values: [{ id: 'milk', label: 'Milk', aliases: [] }],
      retired: [],
      facet: false,
      onCard: false,
      strict: true,
    };

    function server(run: World, answer: () => Response) {
      const asked: { url: URL; authorKind: number; signer: string }[] = [];
      const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const header = new Headers(init?.headers).get('authorization') ?? '';
        const event = JSON.parse(atob(header.replace('Nostr ', '')));
        asked.push({ url: new URL(String(input)), authorKind: event.kind, signer: event.pubkey });
        return answer();
      }) as typeof fetch;
      return { fetcher, asked, owner: getPublicKey(run.owner) };
    }

    it('reads it as K naming the store, and refuses a value for a strict name with no definition', async () => {
      const run = world();
      const { fetcher, asked, owner } = server(run, () =>
        Response.json({
          schema: { fields: [MILK_ONLY] },
          hash: 'h',
          stickyStrictNames: ['allergens', 'halal'],
          undefinedStrict: ['halal'],
        }),
      );
      const tool = tools(run.relay, fetcher);
      const refused = await tool('askr_upsert_products').handler(run.ctx, {
        products: [{ ...SOCKS, attrs: [{ name: 'halal', value: 'yes' }] }],
        dry_run: false,
      });
      expect(refused.isError).toBe(true);
      expect(text(refused)).toContain(
        'socks: halal (halal) is strict but has no definition: define it in the field schema or unstrict it',
      );
      expect(text(refused)).toContain(
        "Use the value ids of the store's field schema, or change the schema with askr_set_fields.",
      );
      expect(run.relay.published).toHaveLength(0);
      const [read] = asked;
      expect(read?.url.origin).toBe('https://api.test');
      expect(read?.url.pathname).toBe('/v1/admin/schema');
      expect(read?.url.searchParams.get('store')).toBe(owner);
      expect(read?.authorKind).toBe(27235);
      expect(read?.signer).toBe(getPublicKey(run.catalog));

      const preview = await tool('askr_preview_diff').handler(run.ctx, {
        products: [{ ...SOCKS, attrs: [{ name: 'allergens', value: 'nuts' }] }],
        replace: false,
      });
      expect(preview.isError).toBe(true);
      expect(text(preview)).toContain('"nuts" is not one of milk');
    });

    it('falls back to the relay copy when the server answers 404', async () => {
      const run = world();
      const tool = tools(run.relay);
      await tool('askr_set_fields').handler(run.ctx, { fields: [MILK_ONLY], unstrict: [] });
      const preview = await tool('askr_preview_diff').handler(run.ctx, {
        products: [{ ...SOCKS, attrs: [{ name: 'allergens', value: 'nuts' }] }],
        replace: false,
      });
      expect(preview.isError).toBe(true);
    });

    it('askr_set_fields reports its event, a server it could not ask, and the config warning', async () => {
      const run = world({ config: 'other-key' });
      const down = (async () => new Response('', { status: 503 })) as typeof fetch;
      const result = await tools(
        run.relay,
        down,
      )('askr_set_fields').handler(run.ctx, {
        fields: [MILK_ONLY],
        unstrict: ['kosher'],
      });
      expect(result.isError).toBeUndefined();
      const body = JSON.parse(text(result));
      expect(body.event_id).toBe(run.relay.published[0]?.id);
      expect(body.server_warning).toContain('503');
      expect(body.warning).toContain('reads its products from another key');
      expect(body).not.toHaveProperty('strict_without_definition');
    });

    it('says when a write was checked against the relay copy, and why', async () => {
      const run = world();
      const tool = tools(run.relay);
      await tool('askr_set_fields').handler(run.ctx, { fields: [MILK_ONLY], unstrict: [] });
      const milk = { ...SOCKS, attrs: [{ name: 'allergens', value: 'milk' }] };
      const upsert = await tool('askr_upsert_products').handler(run.ctx, {
        products: [milk],
        dry_run: true,
      });
      expect(upsert.isError).toBeUndefined();
      expect(JSON.parse(text(upsert)).schema_warning).toBe(
        "Checked against the field schema on the relay, not the Askr server's (the server answered 404): names the store still holds strict may be missing from it.",
      );
      const preview = await tool('askr_preview_diff').handler(run.ctx, {
        products: [milk],
        replace: false,
      });
      expect(JSON.parse(text(preview)).schema_warning).toContain('the server answered 404');
      // From the server: no warning.
      const { fetcher } = server(run, () =>
        Response.json({
          schema: { fields: [MILK_ONLY] },
          hash: 'h',
          stickyStrictNames: ['allergens'],
          undefinedStrict: [],
        }),
      );
      const fromServer = await tools(
        run.relay,
        fetcher,
      )('askr_upsert_products').handler(run.ctx, {
        products: [milk],
        dry_run: true,
      });
      expect(JSON.parse(text(fromServer))).not.toHaveProperty('schema_warning');
    });

    it('askr_set_fields names what the server did, not "could not be asked" when it answered', async () => {
      const run = world();
      const notFound = await tools(run.relay)('askr_set_fields').handler(run.ctx, {
        fields: [MILK_ONLY],
        unstrict: [],
      });
      expect(JSON.parse(text(notFound)).server_warning).toBe(
        'Published, but strict names without a definition could not be checked: the server answered 404.',
      );
      const refusing = (async () => new Response('', { status: 403 })) as typeof fetch;
      const refused = await tools(
        run.relay,
        refusing,
      )('askr_set_fields').handler(run.ctx, {
        fields: [MILK_ONLY],
        unstrict: ['kosher'],
      });
      expect(JSON.parse(text(refused)).server_warning).toBe(
        'Published, but the server refused the unstrict list (403).',
      );
      const offline = (async () => {
        throw new Error('fetch failed');
      }) as typeof fetch;
      const unasked = await tools(
        run.relay,
        offline,
      )('askr_set_fields').handler(run.ctx, {
        fields: [MILK_ONLY],
        unstrict: ['kosher'],
      });
      expect(JSON.parse(text(unasked)).server_warning).toBe(
        'Published, but the server could not be asked to unstrict: fetch failed.',
      );
    });

    it('askr_set_fields: no config warning when only the policy key differs; rate limited', async () => {
      const run = world({ otherPolicyKey: true });
      const tool = tools(run.relay)('askr_set_fields');
      const result = await tool.handler(run.ctx, { fields: [MILK_ONLY], unstrict: [] });
      expect(JSON.parse(text(result))).not.toHaveProperty('warning');
      for (let index = 0; index < 20; index += 1) {
        try {
          run.ctx.toolRateLimiter.check();
        } catch {
          break;
        }
      }
      await expect(tool.handler(run.ctx, { fields: [MILK_ONLY], unstrict: [] })).rejects.toThrow(
        'Rate limit exceeded',
      );
    });
  });
});

describe('the default dependencies', () => {
  it('point at the Askr server ELISYM_ASKR_API names, and the default one without it', () => {
    expect(defaultAskrDeps({ ELISYM_ASKR_API: 'https://staging.askr.test' }).apiBase).toBe(
      'https://staging.askr.test',
    );
    expect(defaultAskrDeps({})).not.toHaveProperty('apiBase');
    expect(defaultAskrDeps({ ELISYM_ASKR_API: '' })).not.toHaveProperty('apiBase');
  });
});
