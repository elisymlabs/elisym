import type { StoreConfig, SyncRelayClient } from '@elisym/askr';
import { SYNC_HOLD_SECS, SYNC_RENEW_MS } from '../constants';
import { randomId } from '../state/pg-state';
import type { ConnectorRecord, ScheduledConnector, StoreDirectory } from '../state/stores';
import type { StoreRecord } from '../state/types';
import {
  MAX_REDIRECTS,
  PREVIEW_DEADLINE_MS,
  PREVIEW_RATE_LIMIT_WAIT_MS,
  PROOF_PAGE_CACHE_MS,
  PROOF_SLOT_WAIT_MS,
} from './constants';
import type { FetchGuardDeps } from './fetch-guard';
import { PageCache, RequestBudgetError, ShopHttp, ShopRateLimiter } from './http';
import { type ConnectorSyncResult, type ShopifyAppSource, syncConnector } from './runner';
import { ConnectorScheduler, type SchedulerTimers } from './scheduler';
import { type VerificationFailure, verifyOrigin } from './verification';

export interface ConnectorServiceDeps {
  directory: StoreDirectory;
  /** This instance's lease holder: only the stores it leases are synced here. */
  holder: string;
  client: SyncRelayClient;
  /** The store's current config (30496), as the worker's catalog cache reads it. */
  configFor: (owner: string) => StoreConfig | undefined;
  /**
   * The store's config read from the relay, when the cache does not have it:
   * the instance an admin call reaches may not lease the store (7.3).
   */
  readConfig?: (owner: string) => Promise<StoreConfig | undefined>;
  /** One per process, so the per-shop limit holds across stores (7.4). */
  limiter: ShopRateLimiter;
  /** Paces the site reads of owner key replacements (K21); one of its own by default. */
  proofLimiter?: ShopRateLimiter;
  /** How long a proof's page read answers later proofs (default `PROOF_PAGE_CACHE_MS`). */
  proofPageCacheMs?: number;
  fetch?: FetchGuardDeps;
  /**
   * The Shopify app on this instance (askr-shopify 3.5): the Admin API reads of a store's
   * installed shop, or why there are none. Unset: the app is off here, and connectors it
   * manages are neither scheduled nor synced.
   */
  shopifyApp?: { sourceFor(owner: string): Promise<ShopifyAppSource | string> };
  timers?: SchedulerTimers;
  now?: () => number;
  pace?: number;
  /** Wall-clock limit on one sync's shop reads (default `SYNC_DEADLINE_MS`). */
  syncDeadlineMs?: number;
  /** ...and on a preview's, which runs inside an admin request (default `PREVIEW_DEADLINE_MS`). */
  previewDeadlineMs?: number;
  log?: (message: string) => void;
}

/** `{origin}{path}` without a trailing slash, query or fragment: how a shop URL compares. */
export function shopIdentity(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/u, '')}`;
  } catch {
    return undefined;
  }
}

/** The refusal a sync gets before the store's config reached the worker's cache or the relay. */
export const CONFIG_NOT_LOADED = 'The store config is not loaded yet';

/**
 * Whether a sync outcome is retried soon without counting as a failure (askr-shopify 3.6): only a
 * Shopify app connector's sync that met its store config not loaded yet. Every other connector
 * and outcome keeps today's backoff.
 */
export function isShortRetryOutcome(
  connector: Pick<ConnectorRecord, 'via'>,
  result: ConnectorSyncResult,
): boolean {
  return (
    connector.via === 'shopify_app' &&
    result.status === 'error' &&
    result.message === CONFIG_NOT_LOADED
  );
}

/** Why the store's config does not let this connector sync, or undefined when it does (1.4). */
function configRefusal(
  config: StoreConfig | undefined,
  store: StoreRecord,
  connector: ConnectorRecord,
): string | undefined {
  if (config === undefined) {
    return CONFIG_NOT_LOADED;
  }
  if (config.source.kind !== 'connector' || config.source.platform !== connector.platform) {
    return `The store config does not name the ${connector.platform} connector as its product source`;
  }
  if (config.catalogKey !== store.catalogKey) {
    return "The store config does not name the server's catalog key";
  }
  // The widget adds to the cart of the shop the config names (6, 7.4): it must be this one. A
  // config the Shopify app's delegate signed follows the shop's domain on its own; it may lag the
  // connector until the relay has it (askr-shopify 3.5), and the shop's token proves the shop.
  if (
    connector.via === 'shopify_app' &&
    config.signer !== undefined &&
    config.signer !== config.owner
  ) {
    return undefined;
  }
  const shopUrl = config.source.shopUrl;
  if (connector.platform !== 'google' && shopUrl === undefined) {
    return 'The store config does not name the shop URL: sign the config again with the shop URL';
  }
  if (shopUrl !== undefined && shopIdentity(shopUrl) !== shopIdentity(connector.url)) {
    return 'The store config names another shop URL than the connector';
  }
  return undefined;
}

/**
 * The connectors runner (7.4, 9): a sync of one store's connector on demand
 * (the admin's first-import preview) and on the tier's interval once the
 * merchant enabled it, only for active stores (K19), with the store's
 * config origins for verification and the tier's product cap.
 */
export class ConnectorService {
  private readonly scheduler: ConnectorScheduler<ScheduledConnector>;

  private readonly proofLimiter: ShopRateLimiter;
  private readonly proofPages: PageCache;

  constructor(private readonly deps: ConnectorServiceDeps) {
    this.proofLimiter = deps.proofLimiter ?? new ShopRateLimiter();
    this.proofPages = new PageCache(deps.proofPageCacheMs ?? PROOF_PAGE_CACHE_MS);
    this.scheduler = new ConnectorScheduler<ScheduledConnector>({
      loadStores: () =>
        deps.directory.scheduledConnectors(
          deps.holder,
          Math.floor((deps.now?.() ?? Date.now()) / 1000),
          deps.shopifyApp !== undefined,
        ),
      sync: (connector) => this.syncScheduled(connector),
      saveStatus: (connector, result, at, nextRunAt) =>
        deps.directory.saveConnectorStatus(connector.owner, result, at, nextRunAt),
      ...(deps.timers ? { timers: deps.timers } : {}),
      ...(deps.now ? { now: deps.now } : {}),
      // A Shopify app store's first sync often meets its config still on its way to the relay
      // (askr-shopify 3.6); every other connector keeps today's backoff.
      isShortRetry: isShortRetryOutcome,
      onError: (error) =>
        deps.log?.(`connector sync failed: ${error instanceof Error ? error.message : 'unknown'}`),
    });
  }

  /**
   * Whether one of `origins` names `owner` (the connector's site proof, 7.4),
   * tried in order until one does: the proof of an owner key replacement (K21).
   * Paced by a limiter of its own, so replacements anyone may ask for never
   * hold up a shop's connector syncs.
   */
  async proveSite(
    origins: readonly string[],
    owner: string,
  ): Promise<{ proven: string } | { failures: VerificationFailure[] }> {
    const deadline = new AbortController();
    const timer = setTimeout(
      () => deadline.abort(),
      this.deps.previewDeadlineMs ?? PREVIEW_DEADLINE_MS,
    );
    const http = new ShopHttp({
      limiter: this.proofLimiter,
      // Two pages per origin, each with its redirects.
      maxRequests: origins.length * 2 * (MAX_REDIRECTS + 1),
      // A shop flooded with proofs answers this one "could not be read" at once, never after a
      // queue that would outlast the deadline.
      maxSlotWaitMs: PROOF_SLOT_WAIT_MS,
      // Shared by every proof: a flood of tries on one store reads its pages once a while.
      cache: this.proofPages,
      signal: deadline.signal,
      ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}),
    });
    const failures: VerificationFailure[] = [];
    try {
      for (const origin of origins) {
        let reason: VerificationFailure['reason'] | undefined;
        try {
          reason = await verifyOrigin(http, origin, owner);
        } catch (error) {
          // Out of time or requests: the origins not tried yet could not be read either.
          if (deadline.signal.aborted || error instanceof RequestBudgetError) {
            for (const untried of origins.slice(failures.length)) {
              failures.push({ origin: untried, reason: 'fetch_failed' });
            }
            break;
          }
          // One site busy or broken never stops the others from being tried.
          reason = 'fetch_failed';
        }
        if (reason === undefined) {
          return { proven: origin };
        }
        failures.push({ origin, reason });
      }
    } finally {
      clearTimeout(timer);
    }
    return { failures };
  }

  /** One sync of a store's connector; a dry run returns the preview without publishing. */
  async sync(
    store: StoreRecord,
    connector: ConnectorRecord,
    options: { dryRun: boolean; maxProducts: number },
  ): Promise<ConnectorSyncResult> {
    if (store.status !== 'active') {
      return { status: 'error', message: 'The store is not active' };
    }
    // The owner revoked K as compromised: nothing is written as it until a rotation swaps in K'.
    if (store.catalogKeyCompromised) {
      return {
        status: 'error',
        message: 'The catalog key was revoked as compromised: finish the catalog key rotation',
      };
    }
    const config = this.deps.configFor(store.owner) ?? (await this.deps.readConfig?.(store.owner));
    const refusal = configRefusal(config, store, connector);
    if (refusal !== undefined || config === undefined) {
      return { status: 'error', message: refusal ?? CONFIG_NOT_LOADED };
    }
    let shopifyApp: ShopifyAppSource | undefined;
    if (connector.via === 'shopify_app') {
      const source =
        this.deps.shopifyApp === undefined
          ? 'The Shopify app is not on here'
          : await this.deps.shopifyApp.sourceFor(store.owner);
      if (typeof source === 'string') {
        return { status: 'error', message: source };
      }
      shopifyApp = source;
    }
    return syncConnector({
      platform: connector.platform,
      url: connector.url,
      owner: store.owner,
      serverKey: store.catalogSecretKey,
      client: this.deps.client,
      origins: config.origins,
      linkOrigins: config.linkOrigins,
      limiter: this.deps.limiter,
      maxItems: options.maxProducts,
      importPolicies: connector.importPolicies,
      ...(connector.currency === undefined ? {} : { currency: connector.currency }),
      ...(shopifyApp === undefined ? {} : { shopifyApp }),
      ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}),
      ...(this.deps.pace === undefined ? {} : { pace: this.deps.pace }),
      ...this.deadline(options.dryRun),
      ...(options.dryRun ? { dryRun: true } : {}),
    });
  }

  private deadline(dryRun: boolean): { deadlineMs?: number; maxRateLimitWaitMs?: number } {
    if (dryRun) {
      return {
        deadlineMs: this.deps.previewDeadlineMs ?? PREVIEW_DEADLINE_MS,
        maxRateLimitWaitMs: PREVIEW_RATE_LIMIT_WAIT_MS,
      };
    }
    return this.deps.syncDeadlineMs === undefined ? {} : { deadlineMs: this.deps.syncDeadlineMs };
  }

  private async syncScheduled(connector: ScheduledConnector): Promise<ConnectorSyncResult> {
    const store = await this.deps.directory.store(connector.owner);
    if (store === undefined) {
      return { status: 'error', message: 'The store is gone' };
    }
    // The store's catalog sync guard (7.3): never alongside an admin catalog sync or preview.
    const holder = randomId();
    const nowSecs = () => Math.floor((this.deps.now?.() ?? Date.now()) / 1000);
    if (
      !(await this.deps.directory.claimCatalogSync(store.owner, holder, nowSecs(), SYNC_HOLD_SECS))
    ) {
      return { status: 'error', message: 'Another catalog sync of this store is running' };
    }
    const renewal = setInterval(() => {
      this.deps.directory
        .renewCatalogSync(store.owner, holder, nowSecs(), SYNC_HOLD_SECS)
        .then((held) => {
          if (!held) {
            this.deps.log?.(`catalog sync guard of ${store.owner} was lost while its sync ran`);
          }
        })
        .catch((error: unknown) =>
          this.deps.log?.(
            `connector sync guard renewal failed: ${error instanceof Error ? error.message : 'unknown'}`,
          ),
        );
    }, SYNC_RENEW_MS);
    try {
      return await this.sync(store, connector, {
        dryRun: false,
        maxProducts: connector.maxProducts,
      });
    } finally {
      clearInterval(renewal);
      await this.deps.directory.releaseCatalogSync(store.owner, holder, nowSecs());
    }
  }

  start(): Promise<void> {
    return this.scheduler.start();
  }

  /** Re-read the enabled connectors (a store or connector changed). */
  refresh(): Promise<void> {
    return this.scheduler.refresh();
  }

  runNow(owner: string): void {
    this.scheduler.runNow(owner);
  }

  stop(): void {
    this.scheduler.stop();
  }
}
