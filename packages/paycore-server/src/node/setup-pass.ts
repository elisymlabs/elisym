/**
 * The server's setup pass (sub-plan step 11): merchant-node's `runSetupPass`
 * over a store's rows, run on its control queue (the node stopped, a fresh
 * ledger handle). The store key signs the profile and the inbox list (10050)
 * at the pass's start; the payout list (10133) and the authorization (30490)
 * are the newest the owner signed and the server committed, never re-signed.
 * It is the only path that publishes an owner event the first time, and the
 * only one that marks it `recorded`: a 10133 when its payout list went out
 * (the ledger's `state.payto` then holds its payouts string, P9), a 30490
 * when it went out. A store winding down (step 15) publishes sold out every
 * listing whose owner-catalog version is its own (D5): a product another
 * writer's version stands for is that writer's, left as it is. The products
 * are judged against the owner catalog (D6) when the server sells it
 * (`catalogEnabled`, D11), with each row's `based_on`; a product that cannot
 * be published is refused alone (its outcome's `problem`), never the pass.
 * The 10050 names the merchant's draft inbox relays; the store
 * switches to them (`store_config.inbox_relays`, what its node listens on)
 * only in the save of a pass whose 10050 a default relay took, where buyers
 * read it - before that, orders still come to the relays buyers know.
 *
 * While the store switches to a new owner key (its latest move has no
 * `switched_at`), the pass signs two profiles: one naming the former owner,
 * one naming the new owner. The new owner's profile goes out only once the
 * new owner's 10133 and 30490 reached a default relay in this pass, else the
 * former owner's does: buyers never read a profile naming an owner whose
 * payout list they cannot find. The save of the pass whose new-owner profile
 * reached a default relay sets `switched_at` (that profile's date). The move
 * carries the former owner's writer grants (`catalog_grants`, O''s 30497s):
 * the profile naming the new owner waits until each reached the required
 * relay too, so products those writers wrote never drop out at the switch.
 */
import {
  KIND_INBOX_RELAYS,
  KIND_PAYTO,
  KIND_STORE_AUTH,
  KIND_STORE_PROFILE,
  REQUIRED_RELAY,
  assertNotRevoked,
  isCatalogD,
  ownerListing,
} from '@elisym/commerce';
import type { Network } from '@elisym/pay-core';
import { readOwnerCatalog } from '@merchant-node/catalog-reads';
import { OFFER_RELAYS } from '@merchant-node/constants';
import { feeDeclaration } from '@merchant-node/fee';
import type { Product } from '@merchant-node/products';
import { publishToRelays, setupPublisher } from '@merchant-node/publish';
import { type ListingOutcome, nodeWriters, runSetupPass } from '@merchant-node/setup-ledger';
import { buildStoreSignedEvents } from '@merchant-node/store-events';
import { storeAuth } from '@merchant-node/store-node';
import type { NostrEvent } from 'nostr-tools';
import { getPublicKey } from 'nostr-tools/pure';
import { ALERT_KINDS, clearAlert } from '../alerts';
import type { NetworkTreasuries } from '../chain/treasuries';
import type { Db, Queryable } from '../db/db';
import type { KeyVault } from '../db/keys';
import type { StorePools } from '../relay/pools';
import type { StoreStatus } from '../state/leases';
import type { LedgerHandle } from '../state/ledger-store';
import { latestMove } from '../state/move-rows';
import { canonicalPayouts } from '../state/stores';
import {
  StartRefused,
  TERMS_STAND_SECS,
  WINDING_DOWN_STATUSES,
  allowedInboxRelays,
  allowedOnly,
  readBasedOn,
  readProducts,
} from './load';

export interface SetupPassDeps {
  db: Db;
  vault: KeyVault;
  /** The store's relay pools: its node is stopped while the pass runs, so its pool is free. */
  pools: Pick<StorePools, 'open' | 'close'>;
  treasuries: Pick<NetworkTreasuries, 'refreshFor'>;
  /** `PAYCORE_INBOX_RELAYS` (P7). */
  inboxRelayAllowlist: readonly string[];
  /** Where offers go besides the inbox relays (default: merchant-node's `OFFER_RELAYS`). */
  offerRelays?: readonly string[];
  /**
   * PAYCORE_CATALOG (D11): the stores sell their owner's catalog - profiles
   * declare it and products are judged against every writer's versions.
   * Default off: each store's own listings only.
   */
  catalogEnabled?: boolean;
  /** The relay a moving store's writer grants must reach before the switch (default: commerce's `REQUIRED_RELAY`). */
  requiredRelay?: string;
  log?: (message: string) => void;
  /** Seconds. */
  now: () => number;
}

export interface SetupPassOptions {
  /**
   * An `admin_requests` id marked applied in the pass's save - unless the
   * committed payout list was never recorded and did not go out this time
   * (`payoutListPending`), the inbox relays did not switch, or a move did
   * not switch (`moveSwitchPending`): the request then stays pending, retried.
   */
  appliedRequest?: string;
}

export type SetupPassResult =
  | {
      kind: 'done';
      /** The committed payout list went out (and is now the active one). */
      payoutListOut: boolean;
      /** The committed payout list was never recorded and did not go out now: it still waits. */
      payoutListPending: boolean;
      /** The committed authorization went out (undefined: none committed). */
      authorizationOut: boolean | undefined;
      /** The draft inbox relays are now the active ones (their 10050 reached a default relay). */
      inboxRelaysSwitched: boolean;
      /** The draft inbox relays differ from the active ones and their 10050 reached no default relay. */
      inboxRelaysPending: boolean;
      /** The store's latest move still waits for a profile naming the new owner to reach a default relay. */
      moveSwitchPending: boolean;
      outcomes: SetupOutcome[];
      /** Events no default relay took: buyers may not read them yet. */
      missedDefaults: string[];
    }
  /** No payout list committed yet: nothing can be published (the ledger is untouched). */
  | { kind: 'no_payout_list' };

/** One product's listing as the pass left it. */
export interface SetupOutcome {
  d: string;
  onSale: boolean;
  listing: ListingOutcome['listing'];
  /** Why it was refused (this product only, `listing: 'refused'`). */
  problem?: string;
  /** Another writer's version is the effective one: the pass left it (and its terms) alone. */
  foreign?: boolean;
  /** The effective version the product was adopted as, without publishing (D6). */
  adopted?: string;
  /** A pending version by another writer will replace this one, and the like. */
  warnings?: string[];
}

/** The pass published nothing, or was refused before publishing: the ledger is left as it was. */
export class SetupPassFailed extends Error {
  constructor(
    readonly owner: string,
    problem: string,
  ) {
    super(problem);
    this.name = 'SetupPassFailed';
  }
}

interface StoreRow extends Record<string, unknown> {
  status: StoreStatus;
  store_pubkey: string;
  store_key: Uint8Array | null;
  name: string | null;
  nip05: string | null;
  network: Network | null;
  inbox_relays: string[] | null;
  draft_inbox_relays: string[] | null;
  previous_inbox_relays: string[] | null;
  inbox_switched_at: number | null;
}

interface GrantRow extends Record<string, unknown> {
  id: string;
  event: NostrEvent | string;
}

/** The writer grants a move committed for `owner` that the required relay has not taken yet. */
async function pendingGrants(db: Queryable, owner: string): Promise<NostrEvent[]> {
  const rows = await db.query<GrantRow>(
    'select id, event from catalog_grants where owner = $1 and required_at is null order by id',
    [owner],
  );
  return rows.map((row) =>
    typeof row.event === 'string' ? (JSON.parse(row.event) as NostrEvent) : row.event,
  );
}

/**
 * The products a store winding down publishes (D5): each sold out, unless the
 * owner catalog's effective version of its `d` is another writer's - that one
 * stays as the row says, and the setup pass leaves it to its writer.
 */
async function windDownProducts(
  pool: Parameters<typeof readOwnerCatalog>[0],
  relays: readonly string[],
  owner: string,
  storePubkey: string,
  soldOut: ReadonlyMap<string, Product>,
  asRows: ReadonlyMap<string, Product>,
  now: number,
): Promise<Map<string, Product>> {
  const ds = [...soldOut.keys()].filter((d) => isCatalogD(d));
  const read = await readOwnerCatalog(pool, relays, owner, now, ds);
  if (!read.ok) {
    throw new Error(read.problem);
  }
  const writers = nodeWriters(read.writers, storePubkey, true);
  return new Map(
    [...soldOut].map(([d, product]): [string, Product] => {
      const effective = isCatalogD(d) ? ownerListing(read.events, writers, d, now) : undefined;
      const foreign = effective !== undefined && effective.author !== storePubkey;
      return [d, foreign ? (asRows.get(d) ?? product) : product];
    }),
  );
}

interface CommittedRow extends Record<string, unknown> {
  id: string;
  event: NostrEvent | string;
  payouts_string: string | null;
  recorded: boolean;
}

function eventOf(row: CommittedRow): NostrEvent {
  return typeof row.event === 'string' ? (JSON.parse(row.event) as NostrEvent) : row.event;
}

/** The newest owner event of `kind` the server committed for `owner`, by its date. */
export async function newestCommitted(
  db: Db,
  owner: string,
  kind: number,
): Promise<
  | { id: string; event: NostrEvent; payoutsString: string | undefined; recorded: boolean }
  | undefined
> {
  const [row] = await db.query<CommittedRow>(
    `select id, event, payouts_string, recorded from owner_events where owner = $1 and kind = $2
     order by (event->>'created_at')::bigint desc, committed_at desc limit 1`,
    [owner, kind],
  );
  return row === undefined
    ? undefined
    : {
        id: row.id,
        event: eventOf(row),
        payoutsString: row.payouts_string ?? undefined,
        recorded: row.recorded,
      };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Run one setup pass for `owner` on `handle` (a control task: the node is
 * stopped). Saves through the handle (marking `appliedRequest`) only when
 * something went out; throws `SetupPassFailed` otherwise, the ledger and the
 * owner events left as they were.
 */
export async function runStoreSetupPass(
  deps: SetupPassDeps,
  owner: string,
  handle: LedgerHandle,
  options: SetupPassOptions = {},
): Promise<SetupPassResult> {
  const { db } = deps;
  const log = deps.log ?? ((message: string) => console.error(message));
  const [row] = await db.query<StoreRow>(
    `select s.status, s.store_pubkey, k.store_key, c.name, c.nip05, c.network, c.inbox_relays,
            c.draft_inbox_relays, c.previous_inbox_relays, c.inbox_switched_at
     from stores s
     left join store_keys k on k.owner = s.owner
     left join store_config c on c.owner = s.owner
     where s.owner = $1`,
    [owner],
  );
  if (row === undefined) {
    throw new SetupPassFailed(owner, `no store ${owner}`);
  }
  if (
    row.store_key === null ||
    row.name === null ||
    row.network === null ||
    row.inbox_relays === null
  ) {
    throw new SetupPassFailed(owner, 'the store has no key or no config');
  }
  const payoutList = await newestCommitted(db, owner, KIND_PAYTO);
  if (payoutList === undefined) {
    return { kind: 'no_payout_list' };
  }
  const authorization = await newestCommitted(db, owner, KIND_STORE_AUTH);
  // The exact string committed with the list (P9) is what `state.payto` records, never rebuilt.
  const payoutsString = payoutList.payoutsString;
  let payouts: ReturnType<typeof canonicalPayouts>;
  try {
    payouts = canonicalPayouts(JSON.parse(payoutsString ?? 'null'));
  } catch {
    payouts = undefined;
  }
  if (payouts === undefined || payoutsString === undefined) {
    throw new SetupPassFailed(owner, 'the committed payout list has no payouts string');
  }
  const storeSecretKey = deps.vault.open(row.store_key, owner, 'store');
  if (getPublicKey(storeSecretKey) !== row.store_pubkey) {
    throw new SetupPassFailed(owner, 'the sealed store key is not the store pubkey');
  }
  // The 10050 names the draft; the active relays (where buyers send orders now) hear it too.
  let inboxRelays: string[];
  try {
    inboxRelays = allowedInboxRelays(
      owner,
      row.draft_inbox_relays ?? row.inbox_relays,
      deps.inboxRelayAllowlist,
    );
  } catch (error) {
    throw new SetupPassFailed(owner, error instanceof StartRefused ? error.message : 'no relays');
  }
  const activeRelays = allowedOnly(row.inbox_relays, deps.inboxRelayAllowlist);
  const inboxSwitching = !sameRelays(inboxRelays, activeRelays, row.inbox_relays);
  const move = await latestMove(db, row.store_pubkey);
  const moving = move !== undefined && move.switchedAt === undefined ? move : undefined;
  const windingDown = WINDING_DOWN_STATUSES.includes(row.status);
  const catalogEnabled = deps.catalogEnabled === true;
  let products = await readProducts(db, owner, row.status);
  const basedOn = await readBasedOn(db, owner);
  const grants = await pendingGrants(db, owner);
  const requiredRelay = deps.requiredRelay ?? REQUIRED_RELAY;
  const { state } = handle;
  let declare: boolean;
  try {
    const refresh = await deps.treasuries.refreshFor(row.network, state, deps.now());
    declare = feeDeclaration(state, row.network, refresh).declare;
  } catch (error) {
    throw new SetupPassFailed(owner, errorText(error));
  }
  const offerRelays = deps.offerRelays ?? OFFER_RELAYS;
  const relays = [...new Set([...offerRelays, ...inboxRelays, ...activeRelays])];
  const grantRelays = [...new Set([requiredRelay, ...relays])];
  const storePubkey = row.store_pubkey;
  const profile = { name: row.name, ...(row.nip05 === null ? {} : { nip05: row.nip05 }) };
  const pool = deps.pools.open(storePubkey);
  const went = new Map<string, { out: boolean; defaults: boolean }>();
  /** The writer grants the required relay took in this pass. */
  const grantsTaken = new Set<string>();
  const grantIds = new Set(grants.map((grant) => grant.id));
  const reachedDefault = (id: string): boolean => {
    const entry = went.get(id);
    return entry?.out === true && entry.defaults;
  };
  /** While moving: the profile naming the new owner (in `others`) and its stand-in naming the former one. */
  let profiles: { next: NostrEvent; former: NostrEvent } | undefined;
  let inboxListId: string | undefined;
  let outcomes: ListingOutcome[];
  let missedDefaults: string[];
  try {
    if (windingDown && catalogEnabled) {
      try {
        products = await windDownProducts(
          pool,
          offerRelays,
          owner,
          storePubkey,
          products,
          await readProducts(db, owner, 'active'),
          deps.now(),
        );
      } catch (error) {
        throw new SetupPassFailed(owner, errorText(error));
      }
    }
    const auth = storeAuth(storeSecretKey);
    const publisher = setupPublisher(pool, relays, offerRelays, auth, (message) =>
      log(`store ${owner.slice(0, 12)}: ${message}`),
    );
    const newOwnerOut = (): boolean =>
      reachedDefault(payoutList.event.id) &&
      (authorization === undefined || reachedDefault(authorization.event.id)) &&
      grants.every((grant) => grantsTaken.has(grant.id));
    const publish = async (event: NostrEvent, name: string): Promise<boolean> => {
      if (grantIds.has(event.id)) {
        // A writer grant counts once the required relay took it: readers are sure to ask that one.
        const accepted = await publishToRelays(pool, grantRelays, event, auth, (message) =>
          log(`store ${owner.slice(0, 12)}: ${message}`),
        );
        log(
          `store ${owner.slice(0, 12)}: the writer grant ${event.id.slice(0, 12)}: accepted by ${accepted.length}/${grantRelays.length}`,
        );
        if (accepted.includes(requiredRelay)) {
          grantsTaken.add(event.id);
        }
        went.set(event.id, {
          out: accepted.length > 0,
          defaults: accepted.includes(requiredRelay),
        });
        return accepted.length > 0;
      }
      // The profile naming the new owner only after its payout list and authorization are out.
      const sent =
        profiles !== undefined && event.id === profiles.next.id && !newOwnerOut()
          ? profiles.former
          : event;
      const missed = publisher.missedDefaults.length;
      const out = await publisher.publish(sent, name);
      went.set(sent.id, { out, defaults: publisher.missedDefaults.length === missed });
      return out;
    };
    try {
      outcomes = await runSetupPass(state, {
        pool,
        relays,
        defaultRelays: offerRelays,
        pubkeys: { storePubkey, ownerPubkey: owner },
        products,
        payouts: payouts.list,
        payoutsString,
        storeSecretKey,
        catalogEnabled,
        basedOn,
        sign: ({ startedAt, authority }) => {
          // D10: a store the owner revoked is never authorized again.
          if (authorization !== undefined) {
            assertNotRevoked(authority, owner, storePubkey, KIND_STORE_AUTH);
          }
          const storeSigned = buildStoreSignedEvents(
            { ...profile, inboxRelays },
            storeSecretKey,
            owner,
            startedAt,
            declare,
            catalogEnabled,
          );
          inboxListId = storeSigned.find((event) => event.kind === KIND_INBOX_RELAYS)?.id;
          const owned = [...(authorization === undefined ? [] : [authorization.event]), ...grants];
          if (moving === undefined) {
            return { payoutList: payoutList.event, others: [...storeSigned, ...owned] };
          }
          const next = storeSigned.find((event) => event.kind === KIND_STORE_PROFILE);
          const former = buildStoreSignedEvents(
            { ...profile, inboxRelays },
            storeSecretKey,
            moving.fromOwner,
            startedAt,
            declare,
            catalogEnabled,
          ).find((event) => event.kind === KIND_STORE_PROFILE);
          if (next === undefined || former === undefined) {
            throw new Error('the store profiles were not built');
          }
          profiles = { next, former };
          // The authorization, the inbox list (it names no owner), then the profile: it decides last.
          return {
            payoutList: payoutList.event,
            others: [
              ...owned,
              ...storeSigned.filter((event) => event.kind !== KIND_STORE_PROFILE),
              next,
            ],
          };
        },
        publish,
        now: deps.now,
      });
    } catch (error) {
      throw new SetupPassFailed(owner, errorText(error));
    }
    missedDefaults = [...publisher.missedDefaults];
    for (const outcome of outcomes) {
      if (outcome.problem !== undefined) {
        log(`store ${owner.slice(0, 12)}: warning: ${outcome.problem}`);
      }
      for (const warning of outcome.warnings ?? []) {
        log(`store ${owner.slice(0, 12)}: warning: ${warning}`);
      }
    }
  } finally {
    deps.pools.close(storePubkey);
  }
  const listOut = went.get(payoutList.event.id);
  const authOut = authorization === undefined ? undefined : went.get(authorization.event.id);
  const outEvents = [
    ...(listOut?.out === true ? [{ id: payoutList.id, defaults: listOut.defaults }] : []),
    ...(authorization !== undefined && authOut?.out === true
      ? [{ id: authorization.id, defaults: authOut.defaults }]
      : []),
  ];
  const savedAt = deps.now();
  const payoutListPending = !payoutList.recorded && listOut?.out !== true;
  const inboxOut = inboxListId === undefined ? undefined : went.get(inboxListId);
  const inboxRelaysSwitched = inboxSwitching && inboxOut?.out === true && inboxOut.defaults;
  const switchedProfile =
    moving !== undefined && profiles !== undefined && reachedDefault(profiles.next.id)
      ? profiles.next
      : undefined;
  const moveSwitchPending = moving !== undefined && switchedProfile === undefined;
  // A request whose payout list, inbox relays or move switch did not go out stays pending: the holder retries it.
  const applied =
    payoutListPending || (inboxSwitching && !inboxRelaysSwitched) || moveSwitchPending
      ? undefined
      : options.appliedRequest;
  // `recorded` commits with the terms it stands for, or not at all; the node
  // listens on the new inbox relays from the save that says buyers read them,
  // and still reads the ones it leaves for `TERMS_STAND_SECS` (`loadStoreBundle`).
  await handle.save(state, {
    ...(applied === undefined ? {} : { appliedRequest: applied }),
    alongside: async (tx) => {
      await markWentOut(tx, owner, savedAt, outEvents);
      if (grantsTaken.size > 0) {
        await tx.query(
          'update catalog_grants set required_at = $3 where owner = $1 and id = any($2::text[])',
          [owner, [...grantsTaken], savedAt],
        );
      }
      if (inboxRelaysSwitched) {
        await tx.query(
          `update store_config set inbox_relays = $2, previous_inbox_relays = $3,
             inbox_switched_at = $4
           where owner = $1`,
          [owner, inboxRelays, leftRelays(row, inboxRelays, savedAt), savedAt],
        );
      }
      if (moving !== undefined && switchedProfile !== undefined) {
        // Buyers are told of the new owner from this profile's date on.
        await tx.query(
          'update store_moves set switched_at = $2 where id = $1 and switched_at is null',
          [moving.id, switchedProfile.created_at],
        );
        // A setup request that ran out of attempts waiting for this switch raised it.
        await clearAlert(tx, owner, ALERT_KINDS.setupFailed, { now: savedAt });
      }
    },
  });
  return {
    kind: 'done',
    payoutListOut: listOut?.out === true,
    payoutListPending,
    authorizationOut: authOut?.out,
    inboxRelaysSwitched,
    inboxRelaysPending: inboxSwitching && !inboxRelaysSwitched,
    moveSwitchPending,
    outcomes: outcomes.map(
      (outcome): SetupOutcome => ({
        d: outcome.d,
        onSale: outcome.onSale,
        listing: outcome.listing,
        ...(outcome.problem === undefined ? {} : { problem: outcome.problem }),
        ...(outcome.foreign === true ? { foreign: true } : {}),
        ...(outcome.adopted === undefined ? {} : { adopted: outcome.adopted }),
        ...(outcome.warnings === undefined || outcome.warnings.length === 0
          ? {}
          : { warnings: outcome.warnings }),
      }),
    ),
    missedDefaults,
  };
}

/**
 * The relays read listen-only after a switch to `next`: the active list it
 * leaves, and those an earlier switch left whose window still runs (buyers
 * may hold either list). Filtered by the allowlist when read, not here.
 */
function leftRelays(row: StoreRow, next: readonly string[], now: number): string[] {
  const stillRead =
    row.previous_inbox_relays !== null &&
    row.inbox_switched_at !== null &&
    now < row.inbox_switched_at + TERMS_STAND_SECS
      ? row.previous_inbox_relays
      : [];
  return [...new Set([...(row.inbox_relays ?? []), ...stillRead])].filter(
    (relay) => !next.includes(relay),
  );
}

/** Whether the draft names exactly the active relays (the stored list, every one allowed). */
function sameRelays(
  draft: readonly string[],
  allowedActive: readonly string[],
  storedActive: readonly string[],
): boolean {
  return (
    allowedActive.length === storedActive.length &&
    draft.length === allowedActive.length &&
    draft.every((relay, index) => relay === allowedActive[index])
  );
}

/**
 * Mark the owner events that went out `recorded`, and `published` when a
 * default relay took them (else the publisher retries them).
 */
async function markWentOut(
  db: Queryable,
  owner: string,
  now: number,
  events: readonly { id: string; defaults: boolean }[],
): Promise<void> {
  for (const event of events) {
    await db.query(
      `update owner_events set recorded = true,
         published_at = case when $3 then coalesce(published_at, $4) else published_at end
       where id = $1 and owner = $2`,
      [event.id, owner, event.defaults, now],
    );
  }
}
