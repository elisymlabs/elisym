import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { ASKR_API_BASE, ASKR_RELAYS, type StoreConfig } from '@elisym/askr';
import { getPublicKey } from 'nostr-tools/pure';
import { hexToBytes } from 'nostr-tools/utils';
import { type AdminFile, createAdminPages, createShopifyPage, loadAdminFiles } from './admin/pages';
import { createStripeGateway } from './billing/stripe';
import { type CliDeps, migratesFirst, runCli } from './cli';
import {
  billingFromEnv,
  freeTierFromEnv,
  mirrorRelaysFromEnv,
  freeTierWarning,
  publicBaseOf,
  serveConfigFromEnv,
  shopifyFromEnv,
  turnReserveFromEnv,
  workerSettings,
} from './config';
import { ShopRateLimiter } from './connectors/http';
import { ConnectorService } from './connectors/service';
import type { Db } from './db/db';
import { STORES_CHANNEL } from './db/db';
import { KeyVault } from './db/keys';
import { migrate } from './db/migrations';
import { createPgDb } from './db/pg';
import { createGateway } from './gateway/gateway';
import { serveGateway } from './gateway/http';
import { createRoutes } from './gateway/routes';
import { createStoreDocs, statusFromDirectory } from './gateway/store-docs-http';
import { WidgetVersions, widgetBundle } from './gateway/widget';
import { StoreEventPublisher } from './publisher';
import { createServerPool } from './relay/pool';
import { poolSyncClient } from './relay/sync-client';
import { ShopifyApp } from './shopify/app';
import { ShopifyClient } from './shopify/client';
import { ShopDirectory } from './shopify/shops';
import { reserveWarning } from './state/budget';
import { PgState } from './state/pg-state';
import { StoreDirectory } from './state/stores';
import type { PriceSource } from './stats';
import { listedAddress } from './worker/catalog';
import { readStoreConfig } from './worker/config-read';
import { Worker } from './worker/worker';

const STORE_POLL_MS = 60_000;
/** How often the Shopify app works off webhooks and expires onboardings (a webhook also runs it). */
const SHOPIFY_JOBS_MS = 30_000;

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`${name} is required`);
  }
  return value;
}

/** The built widget, from `ASKR_WIDGET_FILE` or the workspace's `@elisym/askr-widget`. */
function widgetScript(): string {
  const path =
    process.env.ASKR_WIDGET_FILE ??
    createRequire(import.meta.url).resolve('@elisym/askr-widget/widget.js');
  return readFileSync(path, 'utf8');
}

/**
 * The built admin app (7.3), from `ASKR_ADMIN_DIR` or the workspace's
 * `@elisym/askr-admin`; none means the admin is not served here.
 */
function adminFiles(log: (message: string) => void): Map<string, AdminFile> | undefined {
  const configured = process.env.ASKR_ADMIN_DIR;
  if (configured !== undefined) {
    // Named on purpose: a wrong directory stops the server rather than serving no admin.
    return loadAdminFiles(configured);
  }
  try {
    const installed = createRequire(import.meta.url).resolve('@elisym/askr-admin/package.json');
    return loadAdminFiles(join(dirname(installed), 'dist'));
  } catch (error) {
    log(
      `the admin app is not installed or not built: /admin/ is not served (${error instanceof Error ? error.message : 'unknown'})`,
    );
    return undefined;
  }
}

/** The master key (9) from a Docker secret file or the environment, never from the database. */
function masterKey(): string {
  const file = process.env.ASKR_MASTER_KEY_FILE;
  return file ? readFileSync(file, 'utf8').trim() : required('ASKR_MASTER_KEY');
}

async function serve(db: Db, vault: KeyVault): Promise<void> {
  const log = (message: string) => console.error(message);
  const relayUrl = process.env.ASKR_RELAY_URL ?? ASKR_RELAYS[0] ?? '';
  const gatewaySecretKey = hexToBytes(required('ASKR_GATEWAY_SECRET'));
  const state = new PgState(db, vault, log);
  const directory = new StoreDirectory(db, vault);
  // Refuses to start on a bad model setting or a max_tokens the reservation cannot pay for.
  const config = serveConfigFromEnv(process.env);
  // Refuses to start on a bad Free setting or an old ASKR_AUTO_TIER* name; unset, Free answers
  // `free_unavailable` and only the operator activates stores (6.1).
  const freeTier = freeTierFromEnv(process.env);
  // Refuses to start on one Stripe secret without the other; neither turns billing off.
  const billingSecrets = billingFromEnv(process.env, (path) => readFileSync(path, 'utf8'));
  // Refuses to start on some but not all Shopify settings; none turns the Shopify app off.
  const shopifySecrets = shopifyFromEnv(process.env, (path) => readFileSync(path, 'utf8'));
  // A tier whose monthly budget is below one turn's reservation still answers, one turn at a time.
  for (const { tier } of await directory.listTiers()) {
    const warning = reserveWarning(tier, config.reserveUsd);
    if (warning !== undefined) {
      log(`warning: ${warning}`);
    }
  }
  if (freeTier !== undefined) {
    log(
      `Free is self-serve on the tier ${freeTier.tier} (the merchant chooses it): at most ${freeTier.perDay} a day, ${freeTier.maxActive} active`,
    );
    const warning = await freeTierWarning(freeTier, directory);
    if (warning !== undefined) {
      log(warning);
    }
  }
  let leasedBy: Worker | undefined;
  const pool = createServerPool((pubkey) => leasedBy?.isLeased(pubkey) ?? false);
  const worker = new Worker({
    relayUrl,
    state,
    pool,
    gatewayKeys: [getPublicKey(gatewaySecretKey)],
    ...workerSettings(config, undefined, log),
    log,
  });
  leasedBy = worker;
  // Refuses to start on a malformed ASKR_MIRROR_RELAYS.
  const mirrorRelays = mirrorRelaysFromEnv(process.env, relayUrl);
  const publisher = new StoreEventPublisher({ directory, pool, relayUrl, mirrorRelays, log });
  const catalogs = worker.catalogs;
  const syncClient = poolSyncClient(pool, relayUrl, { mirrorRelays });
  // A trailing slash is stripped once at startup, so NIP-98 `u` compares exactly.
  const publicBase = publicBaseOf(process.env.ASKR_PUBLIC_BASE ?? ASKR_API_BASE);
  let storesChanged: () => void = () => undefined;
  const shopify =
    shopifySecrets === undefined
      ? undefined
      : new ShopifyApp({
          secrets: shopifySecrets,
          db,
          shops: new ShopDirectory(db, vault),
          directory,
          client: new ShopifyClient(shopifySecrets),
          syncClient,
          publicBase,
          ...(freeTier === undefined ? {} : { freeTier }),
          storesChanged: () => storesChanged(),
          log,
        });
  const connectors = new ConnectorService({
    directory,
    holder: worker.holderId,
    client: syncClient,
    configFor: (owner) => catalogs.get(owner)?.config,
    readConfig: (owner) => readStoreConfig(pool, relayUrl, owner, Math.floor(Date.now() / 1000)),
    limiter: new ShopRateLimiter(),
    ...(shopify === undefined ? {} : { shopifyApp: shopify }),
    log,
  });

  let server: Server | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let shopifyTimer: ReturnType<typeof setInterval> | undefined;
  let unlisten: (() => Promise<void>) | undefined;
  let shuttingDown = false;
  async function stopServing(): Promise<void> {
    server?.close();
    clearInterval(pollTimer);
    clearInterval(shopifyTimer);
    connectors.stop();
    await unlisten?.().catch(() => undefined);
    // Turns in flight get a bounded wait, then the leases are given up so another instance
    // takes the stores at once (5.8).
    await worker.shutdown();
    await db.close();
  }
  const shutdown = () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    stopServing()
      .catch((error: unknown) =>
        log(`shutdown: ${error instanceof Error ? error.message : 'unknown'}`),
      )
      .finally(() => process.exit(0));
  };
  // Installed before anything starts, so a signal during startup still releases the leases.
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);

  await worker.start();
  const onStoresChanged = () => {
    // Serve a newly active store first, then publish its stored events (7.3) and sync its connector.
    worker
      .refreshLeases()
      .then(() => publisher.run())
      .then(() => connectors.refresh())
      .catch((error: unknown) => {
        log(`store change handling failed: ${error instanceof Error ? error.message : 'unknown'}`);
      });
  };
  if (shuttingDown) {
    return;
  }
  unlisten = await db.listen(STORES_CHANNEL, onStoresChanged);
  if (shuttingDown) {
    return;
  }
  storesChanged = onStoresChanged;
  // The poll covers a notify missed while the listening connection was down (7.3).
  pollTimer = setInterval(onStoresChanged, STORE_POLL_MS);
  if (shopify !== undefined) {
    shopifyTimer = setInterval(() => shopify.kickJobs(), SHOPIFY_JOBS_MS);
  }
  onStoresChanged();
  await connectors.start();
  if (shuttingDown) {
    connectors.stop();
    return;
  }
  // Kept in the database, so its pinned path stays served after the next release (6).
  const widget = widgetBundle(widgetScript());
  const widgetVersions = new WidgetVersions(db);
  await widgetVersions.record(widget, Math.floor(Date.now() / 1000));
  const gateway = createGateway({
    state,
    gatewaySecretKey,
    widget: { current: widget, earlier: (id, mayQuery) => widgetVersions.script(id, mayQuery) },
    configFor: (owner): StoreConfig | undefined => catalogs.get(owner)?.config,
    listedAddress: (owner, address) => listedAddress(catalogs.get(owner), address),
    isUnservable: (owner) => worker.isUnservable(owner),
  });
  // The public store files for AI agents: from the worker's cached catalogs, never the model.
  const storeDocs = createStoreDocs({
    statusOf: statusFromDirectory(directory),
    catalogFor: (owner) => catalogs.get(owner),
    isUnservable: (owner) => worker.isUnservable(owner),
    publicBase,
  });
  const files = adminFiles(log);
  const adminPages = files === undefined ? undefined : createAdminPages(files, relayUrl);
  // The embedded admin is served only where the Shopify app is on and the admin is built in.
  const shopifyPage =
    files === undefined || shopifySecrets === undefined
      ? undefined
      : createShopifyPage(files, relayUrl, shopifySecrets.apiKey);
  const { handler, billing } = createRoutes({
    db,
    directory,
    publicBase,
    syncClient,
    storeEventsChanged: onStoresChanged,
    connectors,
    ...(freeTier === undefined ? {} : { freeTier }),
    billingSecrets,
    stripeFor: (secretKey) => createStripeGateway(secretKey),
    ...(adminPages === undefined ? {} : { adminPages }),
    ...(shopify === undefined
      ? {}
      : {
          shopify: async (input) => shopifyPage?.(input) ?? (await shopify.handle(input)),
        }),
    storeDocs,
    gateway,
    log,
  });
  log(
    shopify === undefined
      ? 'the Shopify app is off (no ASKR_SHOPIFY_* settings)'
      : 'the Shopify app is on',
  );
  log(
    billing === undefined
      ? 'billing is off (no ASKR_STRIPE_SECRET_KEY_FILE): paid plans go through us'
      : 'billing is on: paid plans through Stripe Checkout',
  );
  server = serveGateway(handler, {
    port: Number(process.env.PORT ?? '8787'),
    trustProxy: process.env.ASKR_TRUST_PROXY === '1',
  });
}

/**
 * The plan prices for `stats`: off without the Stripe secrets, else one read-only Stripe call.
 * A secrets setting the server would refuse throws here, and `stats` reports it as a failed read.
 */
async function loadPlanPrices(): Promise<PriceSource> {
  const billingSecrets = billingFromEnv(process.env, (path) => readFileSync(path, 'utf8'));
  if (billingSecrets === undefined) {
    return { kind: 'off' };
  }
  return {
    kind: 'loaded',
    prices: await createStripeGateway(billingSecrets.secretKey).planPrices(),
  };
}

function cliDeps(db: Db, vault: KeyVault, args: readonly string[]): CliDeps {
  const directory = new StoreDirectory(db, vault);
  const reserveUsd = turnReserveFromEnv(process.env);
  if (args[0] !== 'stats') {
    return { directory, reserveUsd };
  }
  const freeTier = freeTierFromEnv(process.env);
  return {
    directory,
    reserveUsd,
    db,
    ...(freeTier === undefined ? {} : { freeTier }),
    loadPrices: loadPlanPrices,
  };
}

async function main(): Promise<void> {
  const db = createPgDb(required('DATABASE_URL'));
  const vault = new KeyVault(masterKey());
  const args = process.argv.slice(2);
  if (migratesFirst(args)) {
    await migrate(db);
  }
  if (args.length > 0) {
    try {
      console.log(await runCli(args, cliDeps(db, vault, args)));
    } finally {
      await db.close();
    }
    return;
  }
  await serve(db, vault);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
