import {
  ASKR_RELAYS,
  type CatalogItemInput,
  CatalogItemInputSchema,
  KIND_CATALOG_AUTH,
  KIND_CONFIG,
  LIMITS,
  PolicyInputSchema,
  type SyncDiff,
  type SyncRelayClient,
  parseConfig,
  setPolicy,
  syncCatalog,
} from '@elisym/askr';
import { tagValue, tagValues } from '@elisym/commerce';
import type { NostrEvent } from 'nostr-tools';
import * as z from 'zod';
import { randomId } from '../state/pg-state';
import type { CatalogRotation, CatalogSyncEnd, StoreDirectory } from '../state/stores';
import type { StoreRecord } from '../state/types';

const EventSchema = z.object({
  id: z.string(),
  pubkey: z.string(),
  created_at: z.number().int(),
  kind: z.number().int(),
  tags: z.array(z.array(z.string())),
  content: z.string(),
  sig: z.string(),
});

/** A bound on the products step 2 re-signs; the 8 MB body cap usually ends a long list first. */
const MAX_MIGRATED_ITEMS = 100_000;

/**
 * `POST /v1/admin/catalog-key/rotate` (owner catalog D5): one step of the server catalog key
 * rotation per request, each reaching the required relay before the next may start.
 *
 * - `begin`: make K' (or answer the one under way). `compromised` with the owner's revocation of
 *   the current K in `event`: K is revoked at once and connectors and admin writes pause.
 * - `authorize` (step 1): the owner's 30497 for K'.
 * - `migrate` (step 2): the products and policies the owner reviewed, re-signed as K'.
 * - `config` (step 3): the owner's 30496 naming K' wherever it named K.
 * - `swap` (step 4): the server's K becomes K'.
 * - `revoke` (step 5): the owner's revocation of the old K; the rotation ends.
 * - `abort` (before step 4): the owner's revocation of K'; K stays the store's key.
 */
const RotateRequestSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('begin'),
    compromised: z.boolean().optional(),
    event: EventSchema.optional(),
  }),
  z.object({ action: z.literal('authorize'), event: EventSchema }),
  z.object({
    action: z.literal('migrate'),
    items: z.array(z.unknown()).max(MAX_MIGRATED_ITEMS),
    policies: z.array(z.unknown()).max(LIMITS.MAX_POLICIES),
  }),
  z.object({ action: z.literal('config'), event: EventSchema }),
  z.object({ action: z.literal('swap') }),
  z.object({ action: z.literal('revoke'), event: EventSchema }),
  z.object({ action: z.literal('abort'), event: EventSchema }),
]);

export interface CatalogRotationDeps {
  directory: StoreDirectory;
  syncClient: SyncRelayClient;
  now: () => number;
  log: (message: string) => void;
  storeEventsChanged: () => void;
  /** Connectors re-read their stores (the swap, a compromised mark). */
  connectorsChanged: () => Promise<void>;
  syncPace?: number;
  /** Why an O-signed event may not be stored, as `POST /store/events` checks it. */
  refusal: (event: NostrEvent, store: StoreRecord) => Promise<string | undefined>;
  /** Run `work` under the store's catalog sync guard; undefined while another holds it. */
  withSyncGuard: (
    owner: string,
    work: (holder: string, release: (ended?: CatalogSyncEnd) => Promise<void>) => Promise<Response>,
  ) => Promise<Response | undefined>;
  /** The plan cap on a catalog write, as `POST /catalog` checks it. */
  overTier: (
    store: StoreRecord,
    items: readonly CatalogItemInput[],
    change: { mode: 'upsert'; hide: string[] },
  ) => Promise<Response | undefined>;
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Whether `event` is the owner's 30497 for `key`, granting (`hosted`) or revoking it. */
function isCatalogAuthOf(
  event: NostrEvent,
  owner: string,
  key: string,
  mode: 'hosted' | 'revoked',
): boolean {
  const modes = tagValues(event.tags, 'mode');
  return (
    event.kind === KIND_CATALOG_AUTH &&
    event.pubkey === owner &&
    tagValue(event.tags, 'd') === key &&
    modes.length === 1 &&
    modes[0] === mode
  );
}

/** The rotation route; `store` is the caller's own store. */
export function createCatalogRotation(
  deps: CatalogRotationDeps,
): (store: StoreRecord, body: string) => Promise<Response> {
  const answer = async (owner: string, status = 200, extra: Record<string, unknown> = {}) =>
    json({ rotation: await deps.directory.catalogRotation(owner), ...extra }, status);

  /**
   * Store an O-signed event and publish it to the required relay at once: the step counts only
   * on its OK. Copies to the other offer relays are best effort, logged when one fails.
   */
  const publishOwnerEvent = async (
    store: StoreRecord,
    event: NostrEvent,
  ): Promise<Response | undefined> => {
    const reason = await deps.refusal(event, store);
    if (reason !== undefined) {
      return json({ error: 'bad_event', reason, id: event.id }, 400);
    }
    const added = await deps.directory.addEvents(store.owner, [event]);
    if (!added.ok) {
      return added.reason === 'too_many_events'
        ? json({ error: 'too_many_events' }, 409)
        : json({ error: 'bad_event', reason: added.reason, id: added.id }, 400);
    }
    try {
      await deps.syncClient.publish(ASKR_RELAYS, event);
    } catch (error) {
      // Stored: the publisher retries it, and the step is sent again.
      deps.storeEventsChanged();
      return json({ error: 'publish_failed', message: errorText(error) }, 503);
    }
    await deps.directory.markPublished(event.id);
    deps.storeEventsChanged();
    const mirror = deps.syncClient.mirror;
    for (const relay of mirror?.relays ?? []) {
      try {
        await mirror?.publish(relay, event);
      } catch (error) {
        deps.log(`${relay} did not take rotation event ${event.id}: ${errorText(error)}`);
      }
    }
    return undefined;
  };

  const migrate = async (
    store: StoreRecord,
    rotation: CatalogRotation,
    next: string,
    rawItems: readonly unknown[],
    rawPolicies: readonly unknown[],
  ): Promise<Response> => {
    const items = z.array(CatalogItemInputSchema).safeParse(rawItems);
    const policies = z.array(PolicyInputSchema).safeParse(rawPolicies);
    if (!items.success || !policies.success) {
      return json({ error: 'invalid_items' }, 400);
    }
    if (rotation.step < 1 || rotation.step > 2) {
      return json({ error: 'wrong_step', rotation }, 409);
    }
    const secret = await deps.directory.nextCatalogSecret(store.owner, next);
    if (secret === undefined) {
      return json({ error: 'no_rotation' }, 409);
    }
    if (items.data.length === 0 && policies.data.length === 0) {
      await deps.directory.completeCatalogRotationStep(store.owner, next, 2);
      return answer(store.owner);
    }
    const started = await deps.withSyncGuard(store.owner, async (holder, release) => {
      const refused = await deps.overTier(store, items.data, { mode: 'upsert', hide: [] });
      if (refused !== undefined) {
        await release();
        return refused;
      }
      const options = {
        signer: secret,
        store: store.owner,
        items: items.data,
        mode: 'upsert' as const,
        client: deps.syncClient,
        ...(deps.syncPace === undefined ? {} : { pace: deps.syncPace }),
      };
      let diff: SyncDiff;
      try {
        diff = await syncCatalog({ ...options, dryRun: true });
      } catch (error) {
        await release();
        return json({ error: 'sync_refused', message: errorText(error) }, 409);
      }
      const syncId = randomId();
      await deps.directory.startCatalogSync(store.owner, holder, syncId, diff, deps.now());
      const run = async (): Promise<SyncDiff> => {
        for (const policy of policies.data) {
          await setPolicy({ signer: secret, store: store.owner, client: deps.syncClient, policy });
        }
        return syncCatalog(options);
      };
      // Paced like any sync: it runs on, still holding the guard, its status in GET /store.
      void run()
        .then(
          async (done) => {
            await deps.directory.completeCatalogRotationStep(store.owner, next, 2);
            return release({ state: 'done', diff: done });
          },
          (error: unknown) => release({ state: 'failed', diff, error: errorText(error) }),
        )
        .catch((error: unknown) => deps.log(`catalog key rotation step 2: ${errorText(error)}`));
      return answer(store.owner, 202, { started: true, syncId, diff });
    });
    return started ?? json({ error: 'sync_running' }, 409);
  };

  return async (store, body) => {
    const parsed = RotateRequestSchema.safeParse(parseJson(body));
    if (!parsed.success) {
      return json({ error: 'bad_request' }, 400);
    }
    // Every step writes the relay: only an active store does (K19).
    if (store.status !== 'active') {
      return json({ error: 'inactive' }, 409);
    }
    const request = parsed.data;
    let rotation = await deps.directory.catalogRotation(store.owner);
    if (request.action === 'begin') {
      if (request.compromised === true) {
        // Revoked at once: the compromised key's word leaves the catalog before anything else.
        const event = request.event;
        if (
          event === undefined ||
          !isCatalogAuthOf(event, store.owner, store.catalogKey, 'revoked')
        ) {
          return json({ error: 'bad_event', reason: 'not_a_revocation' }, 400);
        }
        if (rotation.step >= 4) {
          return json({ error: 'wrong_step', rotation }, 409);
        }
        const refused = await publishOwnerEvent(store, event);
        if (refused !== undefined) {
          return refused;
        }
      }
      rotation = await deps.directory.beginCatalogRotation(
        store.owner,
        request.compromised === true,
      );
      await deps.connectorsChanged();
      return answer(store.owner);
    }
    const next = rotation.next;
    const from = rotation.from;
    if (next === null || from === null) {
      return json({ error: 'no_rotation' }, 409);
    }
    switch (request.action) {
      case 'authorize': {
        if (rotation.step > 1) {
          return json({ error: 'wrong_step', rotation }, 409);
        }
        if (!isCatalogAuthOf(request.event, store.owner, next, 'hosted')) {
          return json({ error: 'bad_event', reason: 'not_the_new_key' }, 400);
        }
        const refused = await publishOwnerEvent(store, request.event);
        if (refused !== undefined) {
          return refused;
        }
        await deps.directory.completeCatalogRotationStep(store.owner, next, 1);
        return answer(store.owner);
      }
      case 'migrate':
        return migrate(store, rotation, next, request.items, request.policies);
      case 'config': {
        if (rotation.step < 2 || rotation.step > 3) {
          return json({ error: 'wrong_step', rotation }, 409);
        }
        const config = request.event.kind === KIND_CONFIG ? parseConfig(request.event) : undefined;
        if (
          config === undefined ||
          request.event.pubkey !== store.owner ||
          config.catalogKey === from ||
          config.policyKey === from
        ) {
          return json({ error: 'bad_event', reason: 'config_names_old_key' }, 400);
        }
        const refused = await publishOwnerEvent(store, request.event);
        if (refused !== undefined) {
          return refused;
        }
        await deps.directory.completeCatalogRotationStep(store.owner, next, 3);
        return answer(store.owner);
      }
      case 'swap': {
        if (!(await deps.directory.swapCatalogKey(store.owner, next))) {
          return json({ error: 'wrong_step', rotation }, 409);
        }
        deps.log(`store ${store.owner} swapped its catalog key ${from} for ${next}`);
        await deps.connectorsChanged();
        return answer(store.owner);
      }
      case 'revoke': {
        if (rotation.step !== 4) {
          return json({ error: 'wrong_step', rotation }, 409);
        }
        if (!isCatalogAuthOf(request.event, store.owner, from, 'revoked')) {
          return json({ error: 'bad_event', reason: 'not_a_revocation' }, 400);
        }
        const refused = await publishOwnerEvent(store, request.event);
        if (refused !== undefined) {
          return refused;
        }
        await deps.directory.finishCatalogRotation(store.owner, next);
        return answer(store.owner);
      }
      case 'abort': {
        if (rotation.step >= 4) {
          return json({ error: 'wrong_step', rotation }, 409);
        }
        if (!isCatalogAuthOf(request.event, store.owner, next, 'revoked')) {
          return json({ error: 'bad_event', reason: 'not_a_revocation' }, 400);
        }
        const refused = await publishOwnerEvent(store, request.event);
        if (refused !== undefined) {
          return refused;
        }
        await deps.directory.abortCatalogRotation(store.owner, next);
        await deps.connectorsChanged();
        return answer(store.owner);
      }
    }
  };
}
