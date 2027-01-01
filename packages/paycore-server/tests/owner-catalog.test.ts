import {
  KIND_CATALOG_AUTH,
  KIND_DELETION,
  KIND_PRODUCT,
  KIND_STORE_AUTH,
  KIND_STORE_PROFILE,
  REQUIRED_RELAY,
  buildStoreAuthEvent,
  buildStoreRevocationEvent,
  storeAuthAddress,
  tagValue,
} from '@elisym/commerce';
import { checkedGrants } from '@hosted-admin/move-flow';
import { OFFER_RELAYS } from '@merchant-node/constants';
import { emptyLedger } from '@merchant-node/ledger';
import type { Product } from '@merchant-node/products';
import { buildListingEvent } from '@merchant-node/store-events';
import { publishTerms } from '@merchant-node/terms';
import { type Filter, type NostrEvent, matchFilter } from 'nostr-tools';
import { finalizeEvent } from 'nostr-tools/pure';
import { describe, expect, it } from 'vitest';
import { chain } from '../../merchant-node/tests/fixtures';
import { listingRefusalCode } from '../src/admin/request-results';
import { ALERT_KINDS, foreignRepriceFromLog, raiseForeignRepriceAlert } from '../src/alerts';
import type { Db } from '../src/db/db';
import { SetupPassFailed, runStoreSetupPass } from '../src/node/setup-pass';
import { type CatalogWatchPool, anchoredOwner } from '../src/node/supervisor';
import { commitOwnerEvent, prepareOwnerEvent } from '../src/owner-events';
import { pendingForeignVersions } from '../src/relay/catalog';
import { newHolderId } from '../src/state/leases';
import { PgLedgerStore, parseLedger, serializeLedger } from '../src/state/ledger-store';
import { moveGrants, moveStore } from '../src/state/moves';
import { onSaleCatalogDs, watchedCatalog } from '../src/state/stores';
import { profilesOn, simulateMove, switchedAt } from './helpers/node-move';
import {
  D,
  type Key,
  NOW,
  PRODUCT,
  SOLANA_PAYOUTS,
  USDC_DEVNET_CAIP19,
  PAYOUT,
  RELAY,
  key,
  lease,
  publishedStore,
  seedStore,
  testSetupDeps,
  testSupervisor,
  vault,
} from './helpers/node-store';
import { RelayWorld } from './helpers/node-world';
import { movableStore, moveDeps, preparedMove, signMove } from './move-fixtures';
import { freshDb } from './pglite-db';
import { OPERATOR, NOW as STORE_NOW, ownerKeys } from './stores-fixtures';

const OTHER_D = 'notes-202';

/** A published store seeded in a fresh database, leased, with a handle on its ledger. */
async function published(products: Product[] = [PRODUCT], world = new RelayWorld()) {
  const db = await freshDb();
  const keys = vault();
  const seed = await publishedStore(world, SOLANA_PAYOUTS, products);
  await seedStore(db, keys, seed);
  const holder = newHolderId();
  const [leased] = await lease(db, holder);
  const open = () =>
    new PgLedgerStore(db, () => NOW).open(seed.owner.pubkey, leased?.epoch ?? 0, holder);
  return { db, keys, world, seed, owner: seed.owner.pubkey, open, holder, epoch: leased?.epoch };
}

/** The owner's catalog-key authorization (30497) of `writer`, signed by `owner`. */
function grant(owner: Key, writer: string, createdAt = NOW - 600): NostrEvent {
  return finalizeEvent(
    buildStoreAuthEvent({
      storePubkey: writer,
      mode: 'self-host',
      kind: KIND_CATALOG_AUTH,
      createdAt,
    }),
    owner.secretKey,
  );
}

/** A version of `product` written by catalog key `writer` at `createdAt` (an Askr edit). */
function foreignVersion(writer: Key, product: Product, createdAt = NOW - 60): NostrEvent {
  return buildListingEvent(product, SOLANA_PAYOUTS, writer.secretKey, createdAt);
}

/** The store's own listings of `d` on the relays. */
function ownListings(world: RelayWorld, store: Key, d: string): NostrEvent[] {
  return world.events.filter(
    (event) =>
      event.kind === KIND_PRODUCT &&
      event.pubkey === store.pubkey &&
      tagValue(event.tags, 'd') === d,
  );
}

function newestProfile(world: RelayWorld, store: Key): NostrEvent | undefined {
  return world.events
    .filter((event) => event.kind === KIND_STORE_PROFILE && event.pubkey === store.pubkey)
    .sort((left, right) => right.created_at - left.created_at)[0];
}

async function done(result: Awaited<ReturnType<typeof runStoreSetupPass>>) {
  if (result.kind !== 'done') {
    throw new Error('the pass found no payout list');
  }
  return result;
}

describe('the setup pass over the owner catalog (P2, D6, D11)', () => {
  it('catalog off: another writer is not a writer; the edit goes out, the profile declares no catalog', async () => {
    const { db, keys, world, seed, owner, open } = await published();
    const writer = key();
    world.add(grant(seed.owner, writer.pubkey));
    world.add(foreignVersion(writer, { ...PRODUCT, priceUsd: '3' }));
    await db.query("update products set price_usd = '2' where owner = $1", [owner]);

    const result = await done(
      await runStoreSetupPass(testSetupDeps(db, keys, world), owner, await open()),
    );

    expect(result.outcomes).toEqual([{ d: D, onSale: true, listing: 'out' }]);
    expect(newestProfile(world, seed.store)?.tags.some((tag) => tag[0] === 'catalog')).toBe(false);
  });

  it('catalog on: an edit over a newer foreign version is refused for that product alone, with the pull hint', async () => {
    const { db, keys, world, seed, owner, open } = await published([
      PRODUCT,
      { ...PRODUCT, d: OTHER_D, dir: OTHER_D, file: `products/${OTHER_D}` },
    ]);
    const writer = key();
    world.add(grant(seed.owner, writer.pubkey));
    world.add(foreignVersion(writer, { ...PRODUCT, priceUsd: '3' }));
    await db.query("update products set price_usd = '2' where owner = $1", [owner]);
    const logs: string[] = [];

    const result = await done(
      await runStoreSetupPass(
        testSetupDeps(db, keys, world, {
          catalogEnabled: true,
          log: (line) => logs.push(line),
        }),
        owner,
        await open(),
      ),
    );

    const refused = result.outcomes.find((outcome) => outcome.d === D);
    expect(refused).toMatchObject({ listing: 'refused', foreign: true });
    expect(refused?.problem).toBe(
      `products/${D} is older than the version by ${writer.pubkey}: run \`elisym-merchant pull ${D}\` or edit it from the current version`,
    );
    expect(listingRefusalCode(refused?.problem ?? '')).toBe('foreign_newer');
    // The other product is the store's own: its edit went out.
    expect(result.outcomes.find((outcome) => outcome.d === OTHER_D)?.listing).toBe('out');
    expect(ownListings(world, seed.store, D)).toHaveLength(1);
    expect(logs.some((line) => line.includes(`warning: products/${D} is older than`))).toBe(true);
    // D11: the profile declares the owner catalog.
    expect(newestProfile(world, seed.store)?.tags).toContainEqual(['catalog', '1']);
  });

  it("publishes an edit made from the foreign version: the row's based_on wins over the ledger's draft", async () => {
    const { db, keys, world, seed, owner, open } = await published();
    const writer = key();
    world.add(grant(seed.owner, writer.pubkey));
    const version = foreignVersion(writer, { ...PRODUCT, priceUsd: '3' });
    world.add(version);
    await db.query("update products set price_usd = '2', based_on = $2 where owner = $1", [
      owner,
      version.id,
    ]);

    const result = await done(
      await runStoreSetupPass(
        testSetupDeps(db, keys, world, { catalogEnabled: true }),
        owner,
        await open(),
      ),
    );

    expect(result.outcomes).toEqual([{ d: D, onSale: true, listing: 'out' }]);
    const [newest] = ownListings(world, seed.store, D).sort(
      (left, right) => right.created_at - left.created_at,
    );
    expect(newest?.created_at).toBeGreaterThan(version.created_at);
  });

  it('winding down sells out only the products whose effective version is the store own (D5)', async () => {
    const products = [
      PRODUCT,
      { ...PRODUCT, d: OTHER_D, dir: OTHER_D, file: `products/${OTHER_D}` },
    ];
    for (const catalogEnabled of [true, false]) {
      const { db, keys, world, seed, owner, open } = await published(products);
      const writer = key();
      world.add(grant(seed.owner, writer.pubkey));
      world.add(foreignVersion(writer, { ...PRODUCT, priceUsd: '3' }));
      await db.query("update stores set status = 'suspending' where owner = $1", [owner]);

      const result = await done(
        await runStoreSetupPass(
          testSetupDeps(db, keys, world, { catalogEnabled }),
          owner,
          await open(),
        ),
      );

      const own = result.outcomes.find((outcome) => outcome.d === OTHER_D);
      expect(own).toMatchObject({ onSale: false, listing: 'out' });
      const foreign = result.outcomes.find((outcome) => outcome.d === D);
      if (catalogEnabled) {
        // The writer's version stands: no sold-out listing over it.
        expect(foreign).toMatchObject({ listing: 'unchanged', foreign: true });
        expect(ownListings(world, seed.store, D)).toHaveLength(1);
      } else {
        expect(foreign).toMatchObject({ onSale: false, listing: 'out' });
        expect(ownListings(world, seed.store, D)).toHaveLength(2);
      }
    }
  });

  it('refuses the pass when the owner revoked the store (D10), the ledger left as it was', async () => {
    const { db, keys, world, seed, owner, open } = await published();
    world.add(
      finalizeEvent(buildStoreRevocationEvent(seed.store.pubkey, NOW - 10), seed.owner.secretKey),
    );
    await db.query("update products set price_usd = '2' where owner = $1", [owner]);
    await expect(
      runStoreSetupPass(testSetupDeps(db, keys, world), owner, await open()),
    ).rejects.toThrow(SetupPassFailed);
    expect(ownListings(world, seed.store, D)).toHaveLength(1);
  });

  it("refuses the pass when the owner catalog's authorizations cannot be read through EOSE", async () => {
    const { db, keys, world, owner, open } = await published();
    for (const relay of ['wss://relay.elisym.network', 'wss://relay.damus.io']) {
      world.eoseRefused.add(relay);
    }
    await expect(
      runStoreSetupPass(testSetupDeps(db, keys, world), owner, await open()),
    ).rejects.toThrow('could not be read in full');
  });
});

describe('a move carries the writer grants (P3)', () => {
  async function movedStore() {
    const store = await published();
    const move = await simulateMove(store.db, store.keys, store.seed);
    const open = () =>
      new PgLedgerStore(store.db, () => NOW).open(move.next.pubkey, store.epoch ?? 0, store.holder);
    const writer = key();
    const carried = grant(move.next, writer.pubkey, NOW - 20);
    await store.db.query(
      `insert into catalog_grants (id, owner, writer, event, committed_at)
       values ($1, $2, $3, $4::jsonb, $5)`,
      [carried.id, move.next.pubkey, writer.pubkey, JSON.stringify(carried), NOW - 20],
    );
    return { ...store, ...move, open, carried };
  }

  async function requiredAt(db: Db, id: string): Promise<number | null | undefined> {
    const [row] = await db.query<{ required_at: number | null }>(
      'select required_at from catalog_grants where id = $1',
      [id],
    );
    return row?.required_at;
  }

  it('holds the switch until every grant reached the required relay, then switches', async () => {
    const { db, keys, world, seed, next, moveId, open, carried } = await movedStore();
    world.refuse = (event, relay) => event.id === carried.id && relay === REQUIRED_RELAY;

    const first = await done(
      await runStoreSetupPass(testSetupDeps(db, keys, world), next.pubkey, await open()),
    );
    expect(first.moveSwitchPending).toBe(true);
    expect(profilesOn(world, seed.store)[0]?.owner).toBe(seed.owner.pubkey);
    expect(await switchedAt(db, moveId)).toBeNull();
    expect(await requiredAt(db, carried.id)).toBeNull();

    world.refuse = () => false;
    const second = await done(
      await runStoreSetupPass(
        testSetupDeps(db, keys, world, { now: () => NOW + 10 }),
        next.pubkey,
        await open(),
      ),
    );
    expect(second.moveSwitchPending).toBe(false);
    expect(profilesOn(world, seed.store)[0]?.owner).toBe(next.pubkey);
    expect(await switchedAt(db, moveId)).not.toBeNull();
    expect(await requiredAt(db, carried.id)).toBe(NOW + 10);
  });

  it('builds a grant per active 30497 of the former owner, keeping its mode; skips revoked and held ones', () => {
    const owner = key();
    const to = key();
    const [kept, revoked, held] = [key(), key(), key()];
    const ownerAuthority = [
      grant(owner, kept.pubkey),
      grant(owner, revoked.pubkey),
      finalizeEvent(
        buildStoreRevocationEvent(revoked.pubkey, NOW - 100, KIND_CATALOG_AUTH),
        owner.secretKey,
      ),
      grant(owner, held.pubkey),
    ];
    const toAuthority = [grant(to, held.pubkey, NOW - 50)];
    const result = moveGrants({ ownerAuthority, toAuthority }, owner.pubkey, to.pubkey, NOW);
    expect(result.ok).toBe(true);
    const grants = result.ok ? result.grants : [];
    expect(grants.map((template) => tagValue(template.tags, 'd'))).toEqual([kept.pubkey]);
    expect(grants[0]).toMatchObject({ kind: KIND_CATALOG_AUTH, created_at: NOW });
    expect(grants[0]?.tags).toContainEqual(['mode', 'self-host']);
    // Without the former owner's authorizations read, nothing is carried.
    expect(moveGrants({}, owner.pubkey, to.pubkey, NOW)).toEqual({ ok: true, grants: [] });
  });

  it('refuses a grant of a key the new owner revoked (D10)', () => {
    const owner = key();
    const to = key();
    const writer = key();
    const result = moveGrants(
      {
        ownerAuthority: [grant(owner, writer.pubkey)],
        toAuthority: [
          finalizeEvent(
            {
              kind: KIND_DELETION,
              created_at: NOW - 5,
              tags: [['a', storeAuthAddress(to.pubkey, writer.pubkey, KIND_CATALOG_AUTH)]],
              content: '',
            },
            to.secretKey,
          ),
        ],
      },
      owner.pubkey,
      to.pubkey,
      NOW,
    );
    expect(result).toMatchObject({ ok: false, error: 'revoked' });
  });

  it('prepare hands the grant templates, commit takes them signed and commits them for the new owner', async () => {
    const db = await freshDb();
    const store = await movableStore(db);
    const deps = moveDeps(db, store.directory);
    const to = ownerKeys();
    const writer = key();
    const ownerKey: Key = { pubkey: store.owner.pubkey, secretKey: store.owner.secret };
    const facts = { ownerAuthority: [grant(ownerKey, writer.pubkey, STORE_NOW - 600)] };
    const templates = await preparedMove(deps, store, to, facts);
    expect(templates.grants).toHaveLength(1);
    // The hosted admin's local check takes the grants this server builds, as they are.
    expect(
      checkedGrants(templates.grants, { owner: store.owner.pubkey, to: to.pubkey }, STORE_NOW),
    ).toEqual(templates.grants);
    const signed = signMove(templates, store.owner, to);
    // The grants left out: the signed move is not the prepared one.
    expect(
      await moveStore(deps, store.owner.pubkey, { to: to.pubkey, ...signed }, facts),
    ).toMatchObject({ ok: false, error: 'mismatch' });
    const grants = templates.grants.map((template) => finalizeEvent({ ...template }, to.secret));
    const result = await moveStore(
      deps,
      store.owner.pubkey,
      { to: to.pubkey, ...signed, grants },
      facts,
    );
    expect(result).toMatchObject({ ok: true, owner: to.pubkey });
    expect(await db.query('select owner, writer, required_at from catalog_grants')).toEqual([
      { owner: to.pubkey, writer: writer.pubkey, required_at: null },
    ]);
  });

  it('prepare and commit refuse a store the new owner revoked (D10)', async () => {
    const db = await freshDb();
    const store = await movableStore(db);
    const deps = moveDeps(db, store.directory);
    const to = ownerKeys();
    const toKey: Key = { pubkey: to.pubkey, secretKey: to.secret };
    const revocation = finalizeEvent(
      buildStoreRevocationEvent(store.storePubkey, STORE_NOW - 5),
      toKey.secretKey,
    );
    await expect(preparedMove(deps, store, to, { toAuthority: [revocation] })).rejects.toThrow(
      'prepare refused: revoked',
    );
    const templates = await preparedMove(deps, store, to);
    expect(
      await moveStore(
        deps,
        store.owner.pubkey,
        { to: to.pubkey, ...signMove(templates, store.owner, to) },
        { toAuthority: [revocation] },
      ),
    ).toMatchObject({ ok: false, error: 'revoked' });
  });

  it('the node anchors on the former owner until the move switched', () => {
    expect(anchoredOwner('new', [])).toBe('new');
    expect(anchoredOwner('new', [{ owner: 'old', switchedAt: undefined }])).toBe('old');
    expect(anchoredOwner('new', [{ owner: 'old', switchedAt: NOW }])).toBe('new');
  });
});

describe('owner events refuse a revoked store (D10)', () => {
  it('prepare and commit of a 30490 refuse when the owner revoked or deleted the store authorization', async () => {
    const db = await freshDb();
    const store = await movableStore(db);
    const owner = store.owner.pubkey;
    const deps = { db, operator: OPERATOR, now: () => STORE_NOW };
    const revocation = finalizeEvent(
      buildStoreRevocationEvent(store.storePubkey, STORE_NOW - 5),
      store.owner.secret,
    );
    expect(
      await prepareOwnerEvent(deps, owner, KIND_STORE_AUTH, { authority: [revocation] }),
    ).toMatchObject({ ok: false, error: 'revoked' });
    const prepared = await prepareOwnerEvent(deps, owner, KIND_STORE_AUTH, { authority: [] });
    if (!prepared.ok) {
      throw new Error(prepared.error);
    }
    const signed = finalizeEvent({ ...prepared.template }, store.owner.secret);
    const deletion = finalizeEvent(
      {
        kind: KIND_DELETION,
        created_at: STORE_NOW - 5,
        tags: [['a', storeAuthAddress(owner, store.storePubkey)]],
        content: '',
      },
      store.owner.secret,
    );
    expect(await commitOwnerEvent(deps, owner, signed, { authority: [deletion] })).toMatchObject({
      ok: false,
      error: 'revoked',
    });
    expect(await commitOwnerEvent(deps, owner, signed, { authority: [] })).toMatchObject({
      ok: true,
    });
  });
});

describe('product_cap counts the owner catalog (D8)', () => {
  function ledgerWithForeign(storePubkey: string, ds: readonly string[], offered: boolean) {
    const state = emptyLedger();
    state.catalog = { drafts: {}, watched: {}, foreignReprices: [] };
    for (const d of ds) {
      state.catalog.watched[d] = { id: d.padEnd(64, '0'), author: 'k'.repeat(64), createdAt: NOW };
      if (offered) {
        state.terms = publishTerms(
          state.terms,
          { d, caip19: USDC_DEVNET_CAIP19, payout: PAYOUT, amount: '1000000' },
          NOW - 100,
          NOW - 100,
        );
      }
    }
    state.catalog.watched.socks = { id: 's'.repeat(64), author: storePubkey, createdAt: NOW };
    return state;
  }

  it('counts the own rows on sale and every other writer product the watcher offers terms for', () => {
    const state = ledgerWithForeign('s', ['k1', 'k2'], true);
    const rows = [
      { d: 'socks', on_sale: true },
      { d: 'k1', on_sale: true },
      { d: 'off', on_sale: false },
    ];
    expect([...onSaleCatalogDs(rows, state, 's', 'new')].sort()).toEqual(['k1', 'k2', 'socks']);
    expect([...onSaleCatalogDs(rows, state, 's', 'k2')].sort()).toEqual(['k1', 'socks']);
    // Not offered (not payable, hidden): not on sale.
    expect([
      ...onSaleCatalogDs(rows, ledgerWithForeign('s', ['k1', 'k2'], false), 's', 'new'),
    ]).toEqual(['socks']);
    expect(watchedCatalog(state, 's').map((entry) => [entry.d, entry.own, entry.onSale])).toEqual([
      ['k1', false, true],
      ['k2', false, true],
      ['socks', true, false],
    ]);
  });

  it("refuses a product put on sale once the owner catalog's on-sale products reach the tier cap", async () => {
    const db = await freshDb();
    const store = await movableStore(db);
    // Tier cap 5: `socks` and four products another writer sells through the store.
    await db.query('update ledgers set state = $2 where owner = $1', [
      store.owner.pubkey,
      serializeLedger(ledgerWithForeign(store.storePubkey, ['k1', 'k2', 'k3', 'k4'], true)),
    ]);
    const input = { title: 'New', description: 'New.', priceUsd: '1' };
    expect(await store.directory.putProduct(store.owner.pubkey, 'new', input)).toMatchObject({
      ok: false,
      error: 'product_cap',
    });
    await db.query('update ledgers set state = $2 where owner = $1', [
      store.owner.pubkey,
      serializeLedger(ledgerWithForeign(store.storePubkey, ['k1', 'k2', 'k3'], true)),
    ]);
    expect(await store.directory.putProduct(store.owner.pubkey, 'new', input)).toMatchObject({
      ok: true,
    });
  });
});

describe('the D2 foreign reprice alert', () => {
  it("reads the watcher's warning line and raises one open alert, refreshed per reprice", async () => {
    const author = 'a'.repeat(64);
    const line = `warning: ${author} repriced ${D} from 10 to 30 USD (a large change): every catalog key sets PayCore prices`;
    const reprice = foreignRepriceFromLog(line);
    expect(reprice).toEqual({
      d: D,
      author,
      fromUsd: '10',
      toUsd: '30',
      reason: 'large_change',
    });
    expect(foreignRepriceFromLog('catalog: the terms of x follow its current version')).toBe(
      undefined,
    );
    const db = await freshDb();
    const store = await movableStore(db);
    const lines: string[] = [];
    if (reprice === undefined) {
      throw new Error('no reprice');
    }
    await raiseForeignRepriceAlert(db, store.owner.pubkey, reprice, {
      now: NOW,
      log: (entry) => lines.push(entry),
    });
    await raiseForeignRepriceAlert(db, store.owner.pubkey, reprice, {
      now: NOW + 1,
      log: (entry) => lines.push(entry),
    });
    expect(
      await db.query('select kind, count from alerts where owner = $1 and cleared_at is null', [
        store.owner.pubkey,
      ]),
    ).toEqual([{ kind: ALERT_KINDS.foreignReprice, count: 2 }]);
    expect(lines).toHaveLength(2);
  });
});

/**
 * A public pool on `world` for the catalog watcher: subscriptions and
 * EOSE-tracked reads answer from what the world stores (newest first, honoring
 * `until` and `limit`), every relay asked recorded.
 */
function publicCatalogPool(world: RelayWorld): CatalogWatchPool & {
  relays: string[];
  destroyed: boolean;
} {
  const serve = (filter: Filter, onevent: (event: NostrEvent) => void) => {
    const matched = world.events
      .filter((event) => matchFilter(filter, event))
      .sort((left, right) => right.created_at - left.created_at)
      .slice(0, filter.limit ?? Number.POSITIVE_INFINITY);
    for (const event of matched) {
      onevent(event);
    }
  };
  const pool = {
    relays: [] as string[],
    destroyed: false,
    subscribe(
      relays: string[],
      filter: Filter,
      params: { onevent: (event: NostrEvent) => void; oneose?: () => void },
    ) {
      pool.relays.push(...relays);
      queueMicrotask(() => {
        if (!pool.destroyed) {
          serve(filter, params.onevent);
          params.oneose?.();
        }
      });
      return { close: () => undefined };
    },
    subscribeEose(
      relays: string[],
      filter: Filter,
      params: { onevent: (event: NostrEvent) => void; onclose?: (reasons: string[]) => void },
    ) {
      pool.relays.push(...relays);
      queueMicrotask(() => {
        if (!pool.destroyed) {
          serve(filter, params.onevent);
          params.onclose?.(['closed automatically on eose']);
        }
      });
      return { close: () => undefined };
    },
    destroy() {
      pool.destroyed = true;
    },
  };
  return pool;
}

describe('the catalog watcher of a hosted store (P3, P8)', () => {
  it('watches the offer relays with its own public pool, the store pool on its inbox relays only', async () => {
    const world = new RelayWorld();
    const db = await freshDb();
    const keys = vault();
    const seed = await publishedStore(world);
    await seedStore(db, keys, seed);
    const writer = key();
    world.add(grant(seed.owner, writer.pubkey));
    world.add(
      foreignVersion(writer, {
        ...PRODUCT,
        d: 'k-mug',
        dir: 'k-mug',
        file: 'products/k-mug',
        priceUsd: '7',
      }),
    );
    const catalogPools: ReturnType<typeof publicCatalogPool>[] = [];
    const holder = newHolderId();
    const { supervisor } = testSupervisor(db, keys, holder, world, chain({}).rpc, {
      catalogEnabled: true,
      catalogPools: () => {
        const pool = publicCatalogPool(world);
        catalogPools.push(pool);
        return pool;
      },
    });
    supervisor.reconcile(await lease(db, holder));
    await supervisor.idle();
    expect(supervisor.nodeOf(seed.owner.pubkey)).toBeDefined();
    const watchedOf = async () => {
      const rows = await db.query<{ state: string }>('select state from ledgers where owner = $1', [
        seed.owner.pubkey,
      ]);
      return parseLedger(rows[0]?.state ?? '', seed.owner.pubkey).catalog?.watched['k-mug'];
    };
    for (let turn = 0; turn < 100 && (await watchedOf()) === undefined; turn += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    // The other writer's product is watched (and saved): its terms follow its version.
    expect(await watchedOf()).toMatchObject({ author: writer.pubkey });
    expect(catalogPools).toHaveLength(1);
    expect(new Set(catalogPools[0]?.relays)).toEqual(new Set(OFFER_RELAYS));
    // The store's own pool holds subscriptions on its inbox relays only.
    expect(world.liveRelays()).toEqual([RELAY]);

    await supervisor.shutdown();
    expect(catalogPools[0]?.destroyed).toBe(true);
  });

  it('opens no catalog pool while the server does not sell the owner catalog (D11)', async () => {
    const world = new RelayWorld();
    const db = await freshDb();
    const keys = vault();
    const seed = await publishedStore(world);
    await seedStore(db, keys, seed);
    let opened = 0;
    const holder = newHolderId();
    const { supervisor } = testSupervisor(db, keys, holder, world, chain({}).rpc, {
      catalogPools: () => {
        opened += 1;
        return publicCatalogPool(world);
      },
    });
    supervisor.reconcile(await lease(db, holder));
    await supervisor.idle();
    expect(supervisor.nodeOf(seed.owner.pubkey)).toBeDefined();
    expect(opened).toBe(0);
    await supervisor.shutdown();
  });
});

describe('pending foreign versions (the admin warning)', () => {
  it("names another writer's version or own-listing deletion dated beyond the skew window, never the store's own", () => {
    const store = key();
    const writer = key();
    const stranger = key();
    const far = NOW + 3 * 3600;
    const pendingVersion = foreignVersion(writer, { ...PRODUCT, priceUsd: '9' }, far);
    const near = foreignVersion(writer, { ...PRODUCT, d: OTHER_D }, NOW + 10);
    const ownFar = foreignVersion(store, { ...PRODUCT, d: 'own' }, far);
    const strangerFar = foreignVersion(stranger, { ...PRODUCT, d: 'x' }, far);
    const tombstone = finalizeEvent(
      {
        kind: KIND_DELETION,
        created_at: far + 1,
        tags: [['a', `${KIND_PRODUCT}:${writer.pubkey}:gone`]],
        content: '',
      },
      writer.secretKey,
    );
    const writers = new Set([store.pubkey, writer.pubkey]);
    expect(
      pendingForeignVersions(
        [pendingVersion, near, ownFar, strangerFar, tombstone],
        writers,
        store.pubkey,
        NOW,
      ),
    ).toEqual([
      { d: D, author: writer.pubkey, createdAt: far },
      { d: 'gone', author: writer.pubkey, createdAt: far + 1 },
    ]);
  });
});
