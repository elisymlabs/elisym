import { createHash } from 'node:crypto';
import { authorityCandidates, catalogWriters, productAddress } from '@elisym/commerce';
import type { Eip1193Client } from '@elisym/pay-core/evm';
import { type Rpc, type SolanaRpcApi, createSolanaRpc } from '@solana/kit';
import { type EventTemplate, finalizeEvent } from 'nostr-tools/pure';
import { type ForeignReprice, applyOwnerCatalog } from './catalog-terms';
import { type MerchantConfig, hasSolanaRail } from './config';
import {
  CATCH_UP_INTERVAL_MS,
  OFFER_RELAYS,
  SOLANA_MEDIUMS,
  WEBHOOK_DEADLINE_SECS,
  WEBHOOK_TICK_MS,
} from './constants';
import { deliverOrder, publishSelfCopy } from './deliver';
import { type Eip3009Context, storeMediums } from './eip3009';
import type { TreasuryRefresh } from './fee';
import { storeIdentity } from './intake';
import { type LedgerState, type WebhookOutbox, catalogLedger } from './ledger';
import { CatalogListener, InboxListener, type ListenerPool } from './listener';
import { type Product, intakeProductIds } from './products';
import type { PublishPool } from './publish';
import { MerchantRuntime } from './runtime';
import { SelfCopies } from './self-copies';
import { tempoContextFor } from './tempo';
import { type FetchLike, WebhookSender, type WebhookTarget, foreignRepriceBody } from './webhook';

/** How often `watchedSince` is moved on while the catalog gate is live (and saved). */
export const WATCHED_SINCE_EVERY_MS = 60_000;

/** Sent or failed catalog webhooks are dropped from the ledger this long after their deadline. */
const CATALOG_WEBHOOK_KEEP_SECS = WEBHOOK_DEADLINE_SECS;

/** The default Solana RPC when the config names none. */
const DEFAULT_SOLANA_RPC_URL = 'https://api.devnet.solana.com';

export interface StoreNodeWebhook {
  target: WebhookTarget;
  userAgent: string;
  /** The HTTP client for the requests; a host passes one that refuses private addresses. */
  fetch?: FetchLike;
}

export interface StoreNodeDeps {
  pool: ListenerPool & PublishPool;
  config: MerchantConfig;
  products: ReadonlyMap<string, Product>;
  /** The ledger, already opened, upgraded and checked against the relays. */
  state: LedgerState;
  storePubkey: string;
  storeSecretKey: Uint8Array;
  /** Write `state` to storage; awaited before anything is sent. */
  save: () => void | Promise<void>;
  /** A Solana RPC client shared by the host's stores; default: one built from `config.rpcUrl`. */
  solanaRpc?: Rpc<SolanaRpcApi>;
  /** A Tempo RPC client shared by the host's stores; default: one built from `config.tempo`. */
  tempoClient?: Eip1193Client;
  /** Read the fee config and record its treasuries in `state`, at the start of each sweep. */
  refreshTreasuries: () => Promise<TreasuryRefresh>;
  /** The Ethereum, Arbitrum and Base contexts, already behind their start check. */
  eip3009: Eip3009Context[];
  /** Present when the store has a webhook: payments then queue it in the save that records them. */
  outbox?: WebhookOutbox;
  webhook?: StoreNodeWebhook;
  log: (message: string) => void;
  now: () => number;
  /**
   * This store must stop: the fee config RPC serves another cluster, or (with
   * `haltOnSaveFailure`) a save failed. The CLI stops the process.
   */
  stop: (problem: string) => void;
  /**
   * A failed save halts this store for good (no task, timer or subscription
   * goes on) and calls `stop`: for a host whose storage refuses a writer that
   * lost its lease, so it reloads instead of going on with unsaved memory.
   * Without it the failure is logged and the store goes on; its next save
   * writes the whole ledger again (the CLI, writing one file).
   */
  haltOnSaveFailure?: boolean;
  /**
   * Relays read for orders besides `config.inboxRelays`, never written to:
   * the inbox a host just moved away from, where buyers holding its old
   * inbox list (10050) still send. Replies and copies go to
   * `config.inboxRelays` only. They count for the resume point like the
   * inbox relays (a wrap there is never skipped on a restart).
   */
  extraListenRelays?: readonly string[];
  /**
   * The owner key buyers anchor this store on (during a hosted owner move, the
   * former owner until the switch): the catalog watcher reads that owner's
   * catalog and records its terms (P3). Without it no watcher runs.
   */
  ownerPubkey?: string;
  /**
   * The store sells the owner catalog (`config.catalog`, D11). Off: the watcher
   * reads the store's own listings only, as buyers then do.
   */
  catalogEnabled?: boolean;
  /** Where the catalog is watched (default: every offer relay). */
  catalogRelays?: readonly string[];
  /** Products refused under case folding (D7): their terms are never recorded. */
  refusedDs?: ReadonlySet<string>;
  /** Told of every foreign reprice worth reporting (D2): a host raises its operator alert here. */
  onForeignReprice?: (reprices: readonly ForeignReprice[]) => void;
  /**
   * The pool the catalog watcher subscribes with (default: `pool`): a host whose
   * store pool talks to inbox relays only passes a public, unauthenticated one.
   */
  catalogPool?: ListenerPool;
  /** `RuntimeDeps.quietSweepSaveSecs`: a host whose saves rewrite the whole ledger skips quiet sweeps' saves. */
  quietSweepSaveSecs?: number;
  /**
   * Wait this long before the first sweep (then every `CATCH_UP_INTERVAL_MS`
   * from it): a host running many stores spreads their sweeps over the
   * interval, so their RPC calls do not arrive as one burst. Default 0: the
   * first sweep runs at once (the CLI).
   */
  firstSweepDelayMs?: number;
}

/** One running store: its runtime and the handle that stops it. */
export interface StoreNode {
  readonly runtime: MerchantRuntime;
  readonly selfCopies: SelfCopies;
  /**
   * Stop for good: no new task is taken, every timer and subscription ends, and
   * it resolves once the task in progress (with its save) is done. Sends already
   * running off the queue (a webhook request, a repeated completion, the copies
   * queue) may still finish; their outcome is not saved, so a webhook is sent
   * again by the next run (at least once, deduplicated by its event id).
   */
  stop: () => Promise<void>;
}

/** Answers a relay's NIP-42 challenge with the store key. */
export function storeAuth(storeSecretKey: Uint8Array) {
  return async (template: EventTemplate) => finalizeEvent(template, storeSecretKey);
}

/**
 * Run one store: listen on its inbox relays, sweep the chains, deliver and send
 * webhooks. Every ledger change runs on this store's one queue, and is saved
 * before anything is sent. Nothing here touches the process (signals, exit,
 * env): the host decides. Rejects, listening to nothing, when the first save
 * (where it resumes from) fails.
 */
export async function startStoreNode(deps: StoreNodeDeps): Promise<StoreNode> {
  const { pool, config, state, storePubkey, storeSecretKey, outbox, log, now } = deps;
  // Parsed before anything starts: a bad URL refuses the start, never a running store.
  const webhookOrigin =
    deps.webhook === undefined ? undefined : new URL(deps.webhook.target.url).origin;
  let stopped = false;
  let catalogListener: CatalogListener | undefined;
  const timeouts = new Set<ReturnType<typeof setTimeout>>();
  const intervals = new Set<ReturnType<typeof setInterval>>();

  let queue: Promise<void> = Promise.resolve();
  const enqueue = (task: () => Promise<void>) => {
    if (stopped) {
      return;
    }
    queue = queue
      .then(async () => {
        if (!stopped) {
          await task();
        }
      })
      .catch((error: unknown) => {
        log(`error: ${errorText(error)}`);
      });
  };
  const later = (ms: number, task: () => void) => {
    if (stopped) {
      return;
    }
    const handle = setTimeout(() => {
      timeouts.delete(handle);
      task();
    }, ms);
    timeouts.add(handle);
  };
  const every = (ms: number, task: () => void) => {
    intervals.add(setInterval(task, ms));
  };

  const tempoContext = tempoContextFor(config, storePubkey);
  const tempo =
    tempoContext === undefined
      ? undefined
      : {
          ...tempoContext,
          ...(deps.tempoClient === undefined ? {} : { client: deps.tempoClient }),
          now,
          ...(outbox === undefined ? {} : { outbox }),
        };
  const mediums = storeMediums(
    hasSolanaRail(config) ? SOLANA_MEDIUMS[config.network] : undefined,
    tempo?.medium,
    deps.eip3009,
  );
  const auth = storeAuth(storeSecretKey);
  const save = async () => {
    try {
      await deps.save();
    } catch (error) {
      if (deps.haltOnSaveFailure === true && !stopped) {
        halt();
        deps.stop(`the ledger could not be saved: ${errorText(error)}`);
      }
      throw error;
    }
  };
  // The store's copies of its replies go to every inbox relay, whichever took the buyer copy.
  const selfCopies = new SelfCopies({
    publish: publishSelfCopy({ pool, inboxRelays: config.inboxRelays, auth, log }),
    log,
    later,
  });
  const store = storeIdentity(
    storePubkey,
    [
      ...intakeProductIds(deps.products),
      // Every owner-catalog `d` the store recorded terms for (stopped kept for history).
      ...new Set(state.terms.map((period) => period.terms.d)),
      ...Object.keys(state.catalog?.watched ?? {}),
    ],
    mediums,
  );
  const runtime = new MerchantRuntime({
    state,
    store,
    storeSecretKey,
    // With no Solana payout the Solana catch-up has no terms to scan and reads nothing.
    context: {
      rpc: deps.solanaRpc ?? createSolanaRpc(config.rpcUrl ?? DEFAULT_SOLANA_RPC_URL),
      network: config.network,
      now,
      ...(outbox === undefined ? {} : { outbox }),
    },
    ...(tempo === undefined ? {} : { tempo }),
    eip3009: deps.eip3009,
    // No Solana payout configured: the Solana sweep reads nothing (no cluster to guess).
    ...(hasSolanaRail(config) ? {} : { catchUp: async () => ({ paid: [], incomplete: [] }) }),
    refreshTreasuries: deps.refreshTreasuries,
    stop: deps.stop,
    save,
    // Completion needs no product: the status carries only the receipt.
    deliver: async (order, skip) =>
      await deliverOrder(
        { pool, inboxRelays: config.inboxRelays, storeSecretKey, auth, log, now },
        order,
        skip,
      ),
    selfCopies,
    inboxRelayCount: config.inboxRelays.length,
    ...(deps.quietSweepSaveSecs === undefined
      ? {}
      : { quietSweepSaveSecs: deps.quietSweepSaveSecs }),
    log,
    now,
    later: (ms, task) => {
      later(ms, () => enqueue(task));
    },
  });
  const startedAt = now();
  const listenRelays = [...new Set([...config.inboxRelays, ...(deps.extraListenRelays ?? [])])];

  const listener = new InboxListener({
    pool,
    storePubkey,
    auth,
    onWrap: (wrap) => {
      if (runtime.admit(wrap)) {
        enqueue(() => runtime.handleWrap(wrap));
      }
    },
    log,
    now,
  });

  let sweepQueued = false;
  const sweep = () => {
    // A slow sweep never piles up behind itself on the queue.
    if (sweepQueued) {
      return;
    }
    sweepQueued = true;
    // Every wrap received before now is already on the queue, ahead of this sweep.
    const allLive = listener.allLive(listenRelays);
    const queuedAt = now();
    enqueue(async () => {
      sweepQueued = false;
      await runtime.sweep(allLive, queuedAt);
    });
  };

  // Resume from the last moment every inbox relay was read through. Recorded before
  // listening, so a run that never reads every relay through does not restart "from now".
  const resumeFrom = Math.min(state.resumeAt ?? startedAt, startedAt);
  state.resumeAt = resumeFrom;
  try {
    await deps.save();
  } catch (error) {
    halt();
    throw error;
  }
  for (const relay of listenRelays) {
    listener.listen(relay, resumeFrom);
  }
  log(`store ${storePubkey} listening on ${listenRelays.join(', ')}`);
  const firstSweepDelayMs = deps.firstSweepDelayMs ?? 0;
  if (firstSweepDelayMs > 0) {
    later(firstSweepDelayMs, () => {
      if (stopped) {
        return;
      }
      sweep();
      every(CATCH_UP_INTERVAL_MS, sweep);
    });
  } else {
    sweep();
    every(CATCH_UP_INTERVAL_MS, sweep);
  }
  if (deps.webhook !== undefined && webhookOrigin !== undefined) {
    startWebhooks({ ...deps, save }, deps.webhook, store, enqueue, every);
    log(`webhook to ${webhookOrigin} (order.paid)`);
  }
  catalogListener =
    deps.ownerPubkey === undefined
      ? undefined
      : startCatalogWatcher(
          { ...deps, ownerPubkey: deps.ownerPubkey, save },
          store.productAddresses,
          enqueue,
          every,
        );

  return {
    runtime,
    selfCopies,
    stop: async () => {
      halt();
      await queue;
    },
  };

  /** End every timer and subscription and take no task again (the one running finishes). */
  function halt(): void {
    if (stopped) {
      return;
    }
    stopped = true;
    listener.close();
    catalogListener?.close();
    for (const handle of timeouts) {
      clearTimeout(handle);
    }
    timeouts.clear();
    for (const handle of intervals) {
      clearInterval(handle);
    }
    intervals.clear();
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Send the webhooks due, every `WEBHOOK_TICK_MS`. Each pick runs on the queue,
 * between tasks, so it only sees entries already saved; the requests run off
 * it, and each outcome is queued back and saved.
 */
function startWebhooks(
  deps: StoreNodeDeps,
  webhook: StoreNodeWebhook,
  store: { storePubkey: string },
  enqueue: (task: () => Promise<void>) => void,
  every: (ms: number, task: () => void) => void,
): void {
  const { state, save, log, now } = deps;
  const sender = new WebhookSender({
    state,
    store,
    target: webhook.target,
    commit: (change) => {
      enqueue(async () => {
        change();
        await save();
      });
    },
    log,
    now,
    userAgent: webhook.userAgent,
    ...(webhook.fetch === undefined ? {} : { fetch: webhook.fetch }),
  });
  // Like the sweep: a busy queue holds one pick, never a pile of them.
  let tickQueued = false;
  const tick = () => {
    if (tickQueued) {
      return;
    }
    tickQueued = true;
    enqueue(async () => {
      tickQueued = false;
      void sender.tick();
    });
  };
  tick();
  every(WEBHOOK_TICK_MS, tick);
}

/** The id of a `catalog.foreign_reprice` event: the same for every send of one reprice. */
function repriceEventId(storePubkey: string, address: string, version: string): string {
  return createHash('sha256')
    .update(`catalog.foreign_reprice:${storePubkey}:${address}:${version}`, 'utf8')
    .digest('hex');
}

/**
 * Watch the owner catalog (P3) and keep the store's terms in step with it: a
 * recompute on every change the relays send, once the gate's relay set is
 * read through, and on a timer at the next moment the catalog changes by the
 * clock alone. `watchedSince` moves on (and is saved) while the gate is live.
 */
function startCatalogWatcher(
  deps: StoreNodeDeps & { ownerPubkey: string; save: () => Promise<void> },
  liveAddresses: Set<string>,
  enqueue: (task: () => Promise<void>) => void,
  every: (ms: number, task: () => void) => void,
): CatalogListener {
  const { state, storePubkey, log, now, ownerPubkey } = deps;
  const ledger = catalogLedger(state);
  const watchedSince = ledger.watchedSince ?? state.resumeAt ?? now();
  // `liveAddresses` is the intake's set: a `d` the catalog brings in becomes orderable here.
  const optedIn = deps.config.webhook?.events?.includes('catalog.foreign_reprice') === true;
  let queued = false;
  let cancelWake: (() => void) | undefined;
  const listener: CatalogListener = new CatalogListener({
    pool: deps.catalogPool ?? deps.pool,
    relays: deps.catalogRelays ?? OFFER_RELAYS,
    owner: ownerPubkey,
    storedFloor: watchedSince,
    log,
    now,
    onChange: () => request(),
  });
  const request = () => {
    if (queued) {
      return;
    }
    queued = true;
    enqueue(async () => {
      queued = false;
      await recompute();
    });
  };
  const recompute = async () => {
    if (!listener.gateLive()) {
      return;
    }
    const at = now();
    const events = listener.all();
    const writers = catalogWriters(events, ownerPubkey, at);
    // A new writer set reopens the subscriptions: recomputed once they are read through again.
    if (
      listener.watch(authorityCandidates(events, ownerPubkey), writers.ok ? writers.writers : [])
    ) {
      return;
    }
    ledger.watchedSince = at;
    const result = applyOwnerCatalog({
      state,
      owner: ownerPubkey,
      storePubkey,
      events,
      firstSeen: (id) => listener.firstSeen(id),
      watchedSince,
      catalogEnabled: deps.catalogEnabled === true,
      ...(deps.refusedDs === undefined ? {} : { refused: deps.refusedDs }),
      now: at,
    });
    for (const d of result.ds) {
      liveAddresses.add(productAddress({ storePubkey, d }));
    }
    for (const warning of result.warnings) {
      log(`warning: ${warning}`);
    }
    for (const d of result.changed) {
      log(`catalog: the terms of ${d} follow its current version`);
    }
    if (result.reprices.length > 0) {
      deps.onForeignReprice?.(result.reprices);
    }
    for (const reprice of result.reprices) {
      log(
        `warning: ${reprice.author} repriced ${reprice.d} from ${reprice.fromUsd} to ${reprice.toUsd} USD (${reprice.reason === 'large_change' ? 'a large change' : 'many reprices within an hour'}): every catalog key sets PayCore prices`,
      );
      if (optedIn) {
        const version = state.catalog?.watched[reprice.d]?.id ?? String(at);
        const eventId = repriceEventId(storePubkey, reprice.address, version);
        const webhooks = (ledger.webhooks ??= []);
        if (!webhooks.some((queuedHook) => queuedHook.entry.eventId === eventId)) {
          webhooks.push({
            name: 'catalog.foreign_reprice',
            label: reprice.address,
            entry: {
              state: 'pending',
              eventId,
              createdAt: at,
              deadline: at + WEBHOOK_DEADLINE_SECS,
              attempts: 0,
              nextAt: at,
            },
            body: foreignRepriceBody({
              eventId,
              storePubkey,
              address: reprice.address,
              author: reprice.author,
              fromUsd: reprice.fromUsd,
              toUsd: reprice.toUsd,
              ...(reprice.changeBps === undefined ? {} : { changeBps: reprice.changeBps }),
              reason: reprice.reason,
              at,
            }),
          });
        }
      }
    }
    if (ledger.webhooks !== undefined) {
      ledger.webhooks = ledger.webhooks.filter(
        (hook) =>
          hook.entry.state === 'pending' || hook.entry.deadline + CATALOG_WEBHOOK_KEEP_SECS > at,
      );
    }
    cancelWake?.();
    cancelWake = undefined;
    if (result.nextWake !== undefined) {
      const wakeAt = result.nextWake;
      let cancelled = false;
      cancelWake = () => {
        cancelled = true;
      };
      listener.schedule(
        () => {
          if (!cancelled) {
            request();
          }
        },
        Math.max(0, (wakeAt - now()) * 1000 + 1000),
      );
    }
    await deps.save();
  };
  every(WATCHED_SINCE_EVERY_MS, () => {
    enqueue(async () => {
      if (listener.gateLive()) {
        ledger.watchedSince = now();
        await deps.save();
      }
    });
  });
  listener.watch([], []);
  return listener;
}
