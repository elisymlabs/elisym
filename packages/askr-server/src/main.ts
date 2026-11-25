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
  freeTierWarning,
  publicBaseOf,
  serveConfigFromEnv,
  shopifyFromEnv,
  turnReserveFromEnv,
  workerSettings,
  positiveInteger,
  jobModelFromEnv,
  providerFor,
} from './config';
import { ShopRateLimiter } from './connectors/http';
import { ConnectorService } from './connectors/service';
import { recheckVerifiedOrigins } from './connectors/site-recheck';
import type { Db } from './db/db';
import { STORES_CHANNEL } from './db/db';
import { KeyVault } from './db/keys';
import { migrate } from './db/migrations';
import { createPgDb } from './db/pg';
import { createGateway } from './gateway/gateway';
import { serveGateway } from './gateway/http';
import { createQrRoute } from './gateway/qr';
import { createRoutes } from './gateway/routes';
import { createStoreDocs, statusFromDirectory } from './gateway/store-docs-http';
import { createStorefrontApi } from './gateway/storefront';
import { WidgetVersions, widgetBundle } from './gateway/widget';
import { ImportRunner } from './imports/runner';
import { DEFAULT_MEDIA_BASE, MediaDirectory } from './media/media';
import { DEFAULT_MEDIA_MISSES_PER_IP_PER_MINUTE, createMediaRoute } from './media/route';
import { ParserPool } from './parser/pool';
import { StoreEventPublisher } from './publisher';
import { createServerPool } from './relay/pool';
import { poolSyncClient } from './relay/sync-client';
import { ShopifyApp } from './shopify/app';
import { ShopifyClient } from './shopify/client';
import { ShopDirectory } from './shopify/shops';
import { BlobStore } from './state/blobs';
import { reserveWarning } from './state/budget';
import { ImportDirectory } from './state/imports';
import { JobBudget } from './state/job-budget';
import { PgState } from './state/pg-state';
import { StorefrontDirectory } from './state/storefront';
import { StoreDirectory } from './state/stores';
import { TranslationDirectory } from './state/translations';
import type { PriceSource } from './stats';
import { TranslationRunner, translatedLanguages } from './translations/runner';
import { catalogStrings } from './translations/strings';
import { isListed } from './worker/catalog';
import { readStoreConfig } from './worker/config-read';
import { Worker } from './worker/worker';

/** How often site proofs due for a re-read are looked for (3). */
const SITE_RECHECK_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const STORE_POLL_MS = 60_000;
/** Media images that may wait for an encoding child; past it an upload is answered busy (5.6). */
const MEDIA_MAX_WAITING = 8;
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
  const storefrontDirectory = new StorefrontDirectory(db);
  const blobs = new BlobStore(db);
  const mediaBase = (process.env.ASKR_MEDIA_BASE ?? DEFAULT_MEDIA_BASE).replace(/\/+$/, '');
  const media = new MediaDirectory(db, blobs, mediaBase);
  const jobBudget = new JobBudget(db);
  const imports = new ImportDirectory(db);
  const translations = new TranslationDirectory(db);
  let translationRunner: TranslationRunner | undefined;
  // Refuses to start on a half-set import model; unset, imports read only Askr CSV files.
  const jobModel = jobModelFromEnv(process.env);
  const parser = new ParserPool({
    concurrency: positiveInteger(
      'ASKR_PARSER_CONCURRENCY',
      process.env.ASKR_PARSER_CONCURRENCY ?? '1',
    ),
  });
  // Media images are decoded in children of their own (5.7, N15), never in this process, and never
  // queued behind an import's parse; past MEDIA_MAX_WAITING waiting, an upload is answered busy.
  const mediaEncoder = new ParserPool({
    concurrency: positiveInteger(
      'ASKR_MEDIA_CONCURRENCY',
      process.env.ASKR_MEDIA_CONCURRENCY ?? '1',
    ),
    maxWaiting: MEDIA_MAX_WAITING,
  });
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
    side: {
      storedSchema: (owner) => storefrontDirectory.storedSchema(owner),
      recordSchema: (owner, catalogKey, reading) =>
        storefrontDirectory.recordSchema(owner, catalogKey, reading),
      sweep: async (now) => {
        // A dead job's reservation is charged in full past its deadline (5.8).
        await jobBudget.sweep(now);
        await imports.sweep(now);
        await translations.sweep(now);
        return storefrontDirectory.sweep(now);
      },
      touch: (owner, now) => storefrontDirectory.touchStorefront(owner, now),
      pruneVerified: (owner, origins) => storefrontDirectory.pruneVerified(owner, origins),
      onLoaded: (owner) => {
        translationRunner?.enqueueFor(owner).catch((error: unknown) => {
          log(
            `translations of ${owner} not queued: ${error instanceof Error ? error.message : 'unknown'}`,
          );
        });
      },
    },
    log,
  });
  leasedBy = worker;
  const publisher = new StoreEventPublisher({ directory, pool, relayUrl, log });
  const catalogs = worker.catalogs;
  /** The storefront languages a store may have translated: its config's, capped by its plan (7, Q1). */
  const languagesFor = async (owner: string): Promise<string[]> => {
    const catalog = catalogs.get(owner);
    if (catalog === undefined) {
      return [];
    }
    const limits = await storefrontDirectory.storeLimits(owner);
    return translatedLanguages(catalog, limits?.storefrontLanguages ?? 0);
  };
  /**
   * Once a day (N21): queue the translations still missing (a run stopped by its cap or the job
   * budget does not wait for the next catalog change), and drop machine translations no string
   * of the store uses any more, or of languages it no longer shows. Overrides always stay.
   */
  const dailyTranslationWork = async () => {
    for (const [owner, catalog] of catalogs) {
      const langs = await languagesFor(owner);
      await translations.prune(owner, langs, [...catalogStrings(catalog).keys()]);
      await translationRunner?.enqueueFor(owner);
    }
  };
  const syncClient = poolSyncClient(pool, relayUrl);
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
  let recheckTimer: ReturnType<typeof setInterval> | undefined;
  let importRunner: ImportRunner | undefined;
  let dailyTimer: ReturnType<typeof setInterval> | undefined;
  let shopifyTimer: ReturnType<typeof setInterval> | undefined;
  let unlisten: (() => Promise<void>) | undefined;
  let shuttingDown = false;
  async function stopServing(): Promise<void> {
    server?.close();
    clearInterval(pollTimer);
    clearInterval(recheckTimer);
    importRunner?.stop();
    translationRunner?.stop();
    clearInterval(dailyTimer);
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
  // Import jobs (5.3): one at a time per instance, each of a store this instance leases.
  importRunner = new ImportRunner({
    imports,
    blobs,
    parser,
    jobs: jobBudget,
    ...(jobModel === undefined
      ? {}
      : {
          model: {
            provider: providerFor(jobModel.model, undefined, log),
            price: jobModel.price,
            maxUsd: jobModel.importMaxUsd,
          },
        }),
    storeFor: (owner) => {
      const catalog = catalogs.get(owner);
      const side = worker.sides.get(owner);
      return catalog === undefined || side === undefined
        ? undefined
        : {
            schema: side.schema.schema,
            language: catalog.config.language,
            currency: catalog.config.currency,
          };
    },
    // Only jobs of stores whose catalog is loaded here are claimed; one claimed in a race with an
    // unload goes back to the queue, its attempt unspent.
    servedOwners: () => [...catalogs.keys()].filter((owner) => worker.sides.has(owner)),
    holder: worker.holderId,
    log,
  });
  importRunner.start();
  // Storefront translations (7): only with a job model; queued on catalog loads and once a day.
  if (jobModel !== undefined) {
    translationRunner = new TranslationRunner({
      translations,
      jobs: jobBudget,
      model: {
        provider: providerFor(jobModel.model, undefined, log),
        price: jobModel.price,
        maxUsd: jobModel.translationMaxUsd,
      },
      catalogFor: (owner) => catalogs.get(owner),
      languagesFor,
      holder: worker.holderId,
      log,
    });
    translationRunner.start();
    for (const owner of catalogs.keys()) {
      void translationRunner.enqueueFor(owner).catch(() => undefined);
    }
  }
  dailyTimer = setInterval(() => {
    void dailyTranslationWork().catch((error: unknown) => {
      log(`daily translation work failed: ${error instanceof Error ? error.message : 'unknown'}`);
    });
  }, DAY_MS);
  // Site proofs of QR code targets, re-read when due (3, N19).
  recheckTimer = setInterval(() => {
    recheckVerifiedOrigins({
      storefront: storefrontDirectory,
      proveSite: (origins, owner) => connectors.proveSite(origins, owner),
      configFor: (owner) => catalogs.get(owner)?.config,
      servedOwners: () => [...catalogs.keys()],
      now: () => Math.floor(Date.now() / 1000),
      log,
    }).catch((error: unknown) => {
      log(`site re-check failed: ${error instanceof Error ? error.message : 'unknown'}`);
    });
  }, SITE_RECHECK_MS);
  // Kept in the database, so its pinned path stays served after the next release (6).
  const widget = widgetBundle(widgetScript());
  const widgetVersions = new WidgetVersions(db);
  await widgetVersions.record(widget, Math.floor(Date.now() / 1000));
  const gateway = createGateway({
    state,
    gatewaySecretKey,
    widget: { current: widget, earlier: (id, mayQuery) => widgetVersions.script(id, mayQuery) },
    configFor: (owner): StoreConfig | undefined => catalogs.get(owner)?.config,
    isListed: (owner, address) => isListed(catalogs.get(owner), address),
    isUnservable: (owner) => worker.isUnservable(owner),
    sideFor: (owner) => worker.sides.get(owner),
    storefrontBaseFor: (owner) => catalogs.get(owner)?.storefrontBase,
    qrCodeOwner: async (id) => (await storefrontDirectory.activeQrCode(id))?.owner,
  });
  const qr = createQrRoute({
    activeQrCode: (id) => storefrontDirectory.activeQrCode(id),
    store: (owner) => state.store(owner),
    configFor: (owner) => catalogs.get(owner)?.config,
    verifiedOrigins: (owner) => storefrontDirectory.verifiedOrigins(owner),
    recordOpen: (owner, id, ipHash, now) =>
      storefrontDirectory.recordQrOpen(owner, id, ipHash, now),
    touch: (owner, now) => storefrontDirectory.touchStorefront(owner, now),
    secretKey: gatewaySecretKey,
  });
  const storefrontApi = createStorefrontApi({
    lookupSlug: (slug, now) => storefrontDirectory.lookupSlug(slug, now),
    store: (owner) => state.store(owner),
    catalogFor: (owner) => catalogs.get(owner),
    sideFor: (owner) => worker.sides.get(owner),
    isUnservable: (owner) => worker.isUnservable(owner),
    report: (owner, reason, ipHash, now) => storefrontDirectory.report(owner, reason, ipHash, now),
    mediaUrl: async (owner, sha256) => {
      const publicId = await media.existingPublicId(owner);
      return publicId === undefined ? undefined : media.urlOf(publicId, sha256);
    },
    secretKey: gatewaySecretKey,
  });
  // Media on its own host (5.6): every request for that host is answered here and nowhere else.
  const mediaRoute = createMediaRoute({
    host: new URL(mediaBase).host,
    read: (publicId, sha256) => media.read(publicId, sha256),
    missesPerIpPerMinute: positiveInteger(
      'ASKR_MEDIA_REQUESTS_PER_IP_PER_MIN',
      process.env.ASKR_MEDIA_REQUESTS_PER_IP_PER_MIN ??
        String(DEFAULT_MEDIA_MISSES_PER_IP_PER_MINUTE),
    ),
  });
  media.onRemoved = (publicId, sha256) => mediaRoute.invalidate(publicId, sha256);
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
    storefront: {
      directory: storefrontDirectory,
      sideFor: (owner) => worker.sides.get(owner),
      catalogFor: (owner) => catalogs.get(owner),
      media,
      encodeMedia: (bytes) => mediaEncoder.encodeMedia(bytes),
      blobs,
      imports,
      translations,
      reloadStore: (owner) => worker.reloadStore(owner),
    },
    billingSecrets,
    stripeFor: (secretKey) => createStripeGateway(secretKey),
    ...(adminPages === undefined ? {} : { adminPages }),
    ...(shopify === undefined
      ? {}
      : {
          shopify: async (input) => shopifyPage?.(input) ?? (await shopify.handle(input)),
        }),
    storeDocs,
    storefrontApi,
    qr,
    media: mediaRoute,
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
    return { directory, storefront: new StorefrontDirectory(db), reserveUsd };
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
