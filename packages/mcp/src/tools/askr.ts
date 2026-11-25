/**
 * Askr catalog tools (7.2): a merchant's agent keeps an Askr store's products
 * and policies, signing with the agent's catalog key K (`elisym askr-key`).
 * Every write runs the same check as `syncCatalog`: the store owner must have
 * authorized K. Only K's own listings are ever touched, and no tool takes a
 * secret key as an argument.
 */
import {
  ASKR_RELAYS,
  CatalogItemFieldsSchema,
  FieldSchemaInputSchema,
  FieldValueError,
  LIMITS,
  type SyncDiff,
  type SyncRelayClient,
  configCandidates,
  connectSyncClient,
  type StoreSchema,
  delegateConfigFilters,
  readConfigDelegates,
  readStoreSchema,
  setFieldSchema,
  setPolicy,
  storeConfigFilters,
  syncCatalog,
} from '@elisym/askr';
import { nowSecs } from '@elisym/commerce';
import { nip19 } from 'nostr-tools';
import { getPublicKey } from 'nostr-tools/pure';
import * as z from 'zod';
import type { AgentInstance } from '../context.js';
import type { ToolDefinition } from './types.js';
import { defineTool, errorResult, textResult } from './types.js';

/**
 * Products per call. Publishing is paced at 10 events a second, so a call of
 * 200 updates takes about 20 s, and hiding 200 (two events each) about 40 s:
 * split larger changes into several calls.
 */
const MAX_PRODUCTS_PER_CALL = 200;

/** `syncCatalog`'s refusal when the owner has not authorized the key (exactly; a relay's own refusal reads otherwise). */
const NOT_AUTHORIZED = 'This key is not authorized as a catalog key by the store owner';

const NO_KEY =
  'This agent has no Askr catalog key. Run `elisym askr-key <agent> --store <owner npub>` in a ' +
  'terminal, authorize the printed key in the Askr admin, then restart the MCP server so it ' +
  'loads the key.';

/**
 * A product as the tools take it: the protocol's input without `createdAt`,
 * which the sync always sets itself. The whole input schema still checks each
 * product inside `syncCatalog`.
 */
// Preserved attrs are for writers republishing a listing they read; the agent writes whole products.
// Field names come from the store's schema, read on each call: at most 30 attrs outside it, and up
// to 90 attr tags in all (a multi-enum value is one tag each).
const ProductSchema = CatalogItemFieldsSchema.omit({
  createdAt: true,
  preservedAttrs: true,
  preservedSource: true,
  fieldNames: true,
}).extend({
  attrs: CatalogItemFieldsSchema.shape.attrs
    .unwrap()
    .max(LIMITS.MAX_ATTR_TAGS)
    .default([])
    .describe(
      `{name, value} pairs. A field of the store's schema (askr_set_fields) takes its own value ids ` +
        '(one pair per value of a multi-enum; "none" for none; "all-listed" when the list is ' +
        `complete); at most ${LIMITS.MAX_ATTRS} other attrs.`,
    ),
});

const ProductsSchema = z
  .array(ProductSchema)
  .min(1)
  .max(MAX_PRODUCTS_PER_CALL)
  .describe(
    `Products, at most ${MAX_PRODUCTS_PER_CALL} per call. Each: d (the product id, unique in the ` +
      'store), title, price {amount as a decimal string, currency}, and optionally summary, ' +
      'description, images (https), url (the product page, https, on one of the store origins or ' +
      'link origins, else not shown), topics, attrs, options, ' +
      'variants, visibility.',
  );

const UpsertSchema = z.object({
  products: ProductsSchema,
  dry_run: z.boolean().default(false).describe('Report what would change, publish nothing.'),
});

const HideSchema = z.object({
  ids: z
    .array(z.string().min(1))
    .min(1)
    .max(MAX_PRODUCTS_PER_CALL)
    .describe('The `d` ids of products to hide from the store.'),
  dry_run: z.boolean().default(false).describe('Report what would change, publish nothing.'),
});

const PreviewSchema = z.object({
  products: ProductsSchema,
  replace: z
    .boolean()
    .default(false)
    .describe(
      'true: `products` is the whole catalog, and every listed product missing from it would be ' +
        `hidden (a call takes at most ${MAX_PRODUCTS_PER_CALL} products, so a larger catalog ` +
        'cannot be previewed as a replace). false: only these products are compared.',
    ),
});

const SetFieldsSchema = z.object({
  fields: FieldSchemaInputSchema.shape.fields.describe(
    'The whole field schema, replacing the last one. Each field: name (the attr name products ' +
      'use), label, type (enum, multi-enum, bool, number, date, text), values [{id, label, ' +
      'aliases}] for enum types, retired (ids once used, never valid again), unit (numbers), ' +
      'facet (a filter on the storefront), onCard, strict (a wrong answer is costly, such as ' +
      'allergens: the assistant never reads unknown as "no").',
  ),
  unstrict: z
    .array(z.string().min(1).max(32))
    .max(LIMITS.MAX_RETIRED_VALUES)
    .default([])
    .describe(
      'Names to stop holding strict. A name once strict stays strict even if the schema drops ' +
        'it or marks it non-strict, until it is listed here.',
    ),
});

const PolicySchema = z.object({
  slug: z.string().min(1).describe('Policy id, such as "returns" or "shipping".'),
  title: z.string().min(1).describe('Policy title shown to visitors.'),
  body: z.string().min(1).describe('Policy text in markdown.'),
});

export interface AskrToolDeps {
  /** A relay client for one call; closed after it. */
  connect: () => Promise<SyncRelayClient & { close: () => void }>;
  /** The Askr server and its fetch, for the field schema; tests pass their own. */
  apiBase?: string;
  fetcher?: typeof fetch;
}

/** Points the tools at another Askr server (staging, self-hosted), as the CLI's `askr` does. */
const API_OVERRIDE_ENV = 'ELISYM_ASKR_API';

/** The tools' dependencies as `env` sets them: the relay, and the Askr server to ask. */
export function defaultAskrDeps(env: NodeJS.ProcessEnv = process.env): AskrToolDeps {
  const apiBase = env[API_OVERRIDE_ENV];
  return {
    ...(apiBase ? { apiBase } : {}),
    connect: () => {
      const [relay] = ASKR_RELAYS;
      if (relay === undefined) {
        throw new Error('No Askr relay configured');
      }
      return connectSyncClient(relay);
    },
  };
}

function messageOf(error: unknown): string {
  if (error instanceof z.ZodError) {
    return error.issues
      .map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`)
      .join('; ');
  }
  if (error instanceof FieldValueError) {
    return `${error.message}\nUse the value ids of the store's field schema, or change the schema with askr_set_fields.`;
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * Why visitors would not see what this key writes, or undefined when they
 * would: the store's config (30496, signed by the owner or an active config
 * delegate, 1.3) names the key its products (or policies) are read from.
 */
export async function configWarning(
  client: SyncRelayClient,
  store: string,
  key: string,
  role: 'products' | 'policies',
): Promise<string | undefined> {
  // Runs after the write succeeded: a failed read is a warning, never the call's result.
  const now = nowSecs();
  let events: Awaited<ReturnType<SyncRelayClient['query']>>;
  try {
    events = await queryAll(client, storeConfigFilters(store));
    const delegates = readConfigDelegates(events, store, now);
    events = [...events, ...(await queryAll(client, delegateConfigFilters(delegates)))];
  } catch {
    return 'Could not read the store config to check that visitors will see this.';
  }
  const config = configCandidates(events, store, { now })[0]?.config;
  if (config === undefined) {
    return 'The store has no published config yet: visitors see nothing until the owner finishes onboarding in the Askr admin.';
  }
  const named = role === 'products' ? config.catalogKey : config.policyKey;
  if (named !== key) {
    return `The store config reads its ${role} from another key: visitors will not see these ${role} until the owner names this catalog key as the store's ${role === 'products' ? 'product source' : 'policy key'} in the Askr admin.`;
  }
  return undefined;
}

/**
 * Why a write was checked against the relay's copy of the schema rather than the server's: that
 * copy lacks the store's sticky strict names (R9), so a value for a name the store still holds
 * strict may pass here and read as unknown.
 */
function schemaWarning(schema: StoreSchema | undefined): string | undefined {
  if (schema === undefined || schema.source === 'server') {
    return undefined;
  }
  return (
    `Checked against the field schema on the relay, not the Askr server's (${schema.fallback ?? 'no reason given'}): ` +
    'names the store still holds strict may be missing from it.'
  );
}

async function queryAll(
  client: SyncRelayClient,
  filters: ReturnType<typeof storeConfigFilters>,
): Promise<Awaited<ReturnType<SyncRelayClient['query']>>> {
  const reads = await Promise.all(filters.map((filter) => client.query(ASKR_RELAYS, filter)));
  return reads.flat();
}

function diffText(
  store: string,
  diff: SyncDiff,
  dryRun: boolean,
  warning: string | undefined,
  schema?: StoreSchema,
): string {
  const schemaNote = schemaWarning(schema);
  return JSON.stringify(
    {
      store: nip19.npubEncode(store),
      dry_run: dryRun,
      created: diff.created,
      updated: diff.updated,
      hidden: diff.hidden,
      unchanged: diff.unchanged,
      ...(schemaNote === undefined ? {} : { schema_warning: schemaNote }),
      ...(warning === undefined ? {} : { warning }),
    },
    null,
    2,
  );
}

/** The store's field schema for a write to be checked against; none when the store has none. */
function storeSchema(
  key: NonNullable<AgentInstance['askr']>,
  client: SyncRelayClient,
  deps: AskrToolDeps,
): Promise<StoreSchema | undefined> {
  return readStoreSchema({
    signer: key.secretKey,
    store: key.store,
    client,
    ...(deps.apiBase === undefined ? {} : { apiBase: deps.apiBase }),
    ...(deps.fetcher === undefined ? {} : { fetcher: deps.fetcher }),
  });
}

function publicKeyOf(key: NonNullable<AgentInstance['askr']>): string {
  return getPublicKey(key.secretKey);
}

/** Run `work` with the agent's catalog key and a relay client, as one tool result. */
async function withCatalogKey(
  agent: AgentInstance,
  deps: AskrToolDeps,
  work: (key: NonNullable<AgentInstance['askr']>, client: SyncRelayClient) => Promise<string>,
) {
  const key = agent.askr;
  if (key === undefined) {
    return errorResult(NO_KEY);
  }
  let client: (SyncRelayClient & { close: () => void }) | undefined;
  try {
    client = await deps.connect();
    return textResult(await work(key, client));
  } catch (error) {
    const message = messageOf(error);
    if (message === NOT_AUTHORIZED) {
      return errorResult(
        `The store owner has not authorized this agent's catalog key (${nip19.npubEncode(publicKeyOf(key))}). ` +
          'Authorize it in the Askr admin, then retry.',
      );
    }
    return errorResult(`Askr: ${message}`);
  } finally {
    client?.close();
  }
}

export function createAskrTools(deps: AskrToolDeps = defaultAskrDeps()): ToolDefinition[] {
  return [
    defineTool({
      name: 'askr_upsert_products',
      description:
        "Publish or update products in the Askr store this agent's catalog key writes. Only the " +
        'given products change; every other product stays as it is. Unchanged products are not ' +
        'republished. Returns the ids created, updated and unchanged.',
      schema: UpsertSchema,
      async handler(ctx, input) {
        ctx.toolRateLimiter.check();
        return withCatalogKey(ctx.active(), deps, async (key, client) => {
          const schema = await storeSchema(key, client, deps);
          const diff = await syncCatalog({
            signer: key.secretKey,
            store: key.store,
            items: input.products,
            mode: 'upsert',
            client,
            dryRun: input.dry_run,
            ...(schema === undefined ? {} : { schema: schema.schema }),
          });
          const warning = await configWarning(client, key.store, publicKeyOf(key), 'products');
          return diffText(key.store, diff, input.dry_run, warning, schema);
        });
      },
    }),
    defineTool({
      name: 'askr_hide_products',
      description:
        "Hide products from the Askr store this agent's catalog key writes, by their `d` ids. " +
        'An id that is not listed is skipped. Returns the ids hidden.',
      schema: HideSchema,
      async handler(ctx, input) {
        ctx.toolRateLimiter.check();
        return withCatalogKey(ctx.active(), deps, async (key, client) => {
          const diff = await syncCatalog({
            signer: key.secretKey,
            store: key.store,
            items: [],
            mode: 'upsert',
            hide: input.ids,
            client,
            dryRun: input.dry_run,
          });
          const warning = await configWarning(client, key.store, publicKeyOf(key), 'products');
          return diffText(key.store, diff, input.dry_run, warning);
        });
      },
    }),
    defineTool({
      name: 'askr_preview_diff',
      description:
        'Compare products with what the Askr store lists now and report what a sync would ' +
        'create, update and (with replace=true) hide. Publishes nothing.',
      schema: PreviewSchema,
      async handler(ctx, input) {
        ctx.toolRateLimiter.check();
        return withCatalogKey(ctx.active(), deps, async (key, client) => {
          const schema = await storeSchema(key, client, deps);
          const diff = await syncCatalog({
            signer: key.secretKey,
            store: key.store,
            items: input.products,
            mode: input.replace ? 'replace' : 'upsert',
            client,
            dryRun: true,
            ...(schema === undefined ? {} : { schema: schema.schema }),
          });
          const warning = await configWarning(client, key.store, publicKeyOf(key), 'products');
          return diffText(key.store, diff, true, warning, schema);
        });
      },
    }),
    defineTool({
      name: 'askr_set_fields',
      description:
        "Publish the Askr store's field schema: the product fields visitors filter by and the " +
        'assistant answers from, such as allergens or size. Strict fields are never guessed: a ' +
        'product without a value reads as "not specified". Replaces the whole schema. Returns ' +
        'any strict name the store still holds that the schema leaves undefined.',
      schema: SetFieldsSchema,
      async handler(ctx, input) {
        ctx.toolRateLimiter.check();
        return withCatalogKey(ctx.active(), deps, async (key, client) => {
          const result = await setFieldSchema({
            signer: key.secretKey,
            store: key.store,
            client,
            schema: { fields: input.fields },
            unstrict: input.unstrict,
            ...(deps.apiBase === undefined ? {} : { apiBase: deps.apiBase }),
            ...(deps.fetcher === undefined ? {} : { fetcher: deps.fetcher }),
          });
          const warning = await configWarning(client, key.store, publicKeyOf(key), 'products');
          return JSON.stringify(
            {
              store: nip19.npubEncode(key.store),
              event_id: result.event.id,
              fields: input.fields.length,
              unstricted: result.unstricted,
              ...(result.undefinedStrict.length === 0
                ? {}
                : {
                    strict_without_definition: result.undefinedStrict,
                    note: 'Every value of these reads as "not specified" until they are defined again or listed in unstrict.',
                  }),
              ...(result.serverWarning === undefined
                ? {}
                : {
                    server_warning: `Published, but ${result.serverWarning}.`,
                  }),
              ...(warning === undefined ? {} : { warning }),
            },
            null,
            2,
          );
        });
      },
    }),
    defineTool({
      name: 'askr_set_policy',
      description:
        'Publish or replace a policy (returns, shipping, warranty, FAQ) in the Askr store, if this ' +
        "agent's catalog key is the store's policy key. The store's assistant quotes it to visitors.",
      schema: PolicySchema,
      async handler(ctx, input) {
        ctx.toolRateLimiter.check();
        return withCatalogKey(ctx.active(), deps, async (key, client) => {
          const event = await setPolicy({
            signer: key.secretKey,
            store: key.store,
            client,
            policy: input,
          });
          const warning = await configWarning(client, key.store, publicKeyOf(key), 'policies');
          return JSON.stringify(
            {
              store: nip19.npubEncode(key.store),
              slug: input.slug,
              event_id: event.id,
              ...(warning === undefined ? {} : { warning }),
            },
            null,
            2,
          );
        });
      },
    }),
  ];
}

export const askrTools: ToolDefinition[] = createAskrTools();
