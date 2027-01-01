import {
  KIND_DELETION,
  KIND_PRODUCT,
  MAX_FUTURE_SKEW_SECS,
  type OwnerListing,
  isCatalogD,
  ownerListing,
  parseProduct,
  tagValue,
  tagValues,
} from '@elisym/commerce';
import Decimal from 'decimal.js-light';
import type { NostrEvent } from 'nostr-tools';
import { type EoseReadPool, readOwnerCatalog } from './catalog-reads';
import { type QueryPool, readBeforeSetup } from './checks';
import { TERMS_CLOCK_MARGIN_SECS } from './constants';
import { type LedgerState, type PublishedListing, catalogLedger } from './ledger';
import { caseFoldRefusals, dirForD } from './product-dirs';
import {
  type CopiedListingTags,
  type ListedProduct,
  type StoreConfig,
  buildListingEvent,
  copiedListingTags,
  copiesAnything,
  listingHash,
  listingProblem,
  listingTerms,
  payoutTerms,
  productInputHash,
} from './store-events';
import {
  type ListingTerms,
  type PayoutTerms,
  publishTerms,
  retireTerms,
  standingTerms,
  visibleTerms,
} from './terms';

/**
 * The date to sign the payout list with: an unchanged list keeps the date it
 * was first signed (a new one would restart every buyer's "payout recently
 * changed" cool-down), but only while the relays' newest list is that very
 * one. Otherwise it is dated after the last one signed, never in the same
 * second: on a tie relays keep the lowest id, which may be the old list.
 */
export function payoutListDate(
  state: LedgerState,
  payouts: string,
  newestOnRelays: number | undefined,
  startedAt: number,
): number {
  const signed = state.payto;
  if (signed !== undefined && signed.payouts === payouts && newestOnRelays === signed.createdAt) {
    return signed.createdAt;
  }
  return Math.max(startedAt, (signed?.createdAt ?? 0) + 1);
}

/**
 * The date of product `d`'s next listing: strictly after its last one, so a
 * stop published in the same second as the on-sale version (a quick rerun, a
 * clock stepped back) can never lose the tie on relays - and strictly after
 * `floor`, the newest word any writer of the owner catalog has on `d`
 * (`ownerFloor`), so the new version wins.
 */
export function listingDate(
  state: LedgerState,
  d: string,
  startedAt: number,
  floor?: number,
): number {
  return Math.max(startedAt, (state.listings[d]?.createdAt ?? 0) + 1, (floor ?? 0) + 1);
}

/** Whether `event` is a writer's NIP-09 deletion of its own `30402:<writer>:d`. */
function deletesOwnListing(event: NostrEvent, d: string): boolean {
  return (
    event.kind === KIND_DELETION &&
    tagValues(event.tags, 'a').includes(`${KIND_PRODUCT}:${event.pubkey}:${d}`)
  );
}

/** Whether `event` is a version of `d` (a kind 30402 with that `d`). */
function isVersionOf(event: NostrEvent, d: string): boolean {
  return event.kind === KIND_PRODUCT && tagValue(event.tags, 'd') === d;
}

/**
 * The owner floor of `d` (D6 dating): the newest `created_at` among the
 * writers' versions of `d` and their tombstones of their own `d`, ignoring
 * any dated beyond the skew window (a far-future tombstone counts no later
 * than its own newest version, which is within the window). `undefined` when
 * no writer has a word on `d`.
 */
export function ownerFloor(
  events: readonly NostrEvent[],
  writers: ReadonlySet<string>,
  d: string,
  now: number,
): number | undefined {
  const horizon = now + MAX_FUTURE_SKEW_SECS;
  let floor: number | undefined;
  for (const event of events) {
    if (!writers.has(event.pubkey) || event.created_at > horizon) {
      continue;
    }
    if (isVersionOf(event, d) || deletesOwnListing(event, d)) {
      floor = Math.max(floor ?? 0, event.created_at);
    }
  }
  return floor;
}

/**
 * The warnings for a version of `d` by another writer dated beyond the skew
 * window: once its date comes into the window it replaces the new edit.
 */
export function pendingForeignWarnings(
  events: readonly NostrEvent[],
  writers: ReadonlySet<string>,
  self: string,
  d: string,
  now: number,
): string[] {
  const horizon = now + MAX_FUTURE_SKEW_SECS;
  const pending = events.filter(
    (event) =>
      writers.has(event.pubkey) &&
      event.pubkey !== self &&
      event.created_at > horizon &&
      (isVersionOf(event, d) || deletesOwnListing(event, d)),
  );
  return [...new Set(pending.map((event) => `${event.pubkey}:${event.created_at}`))].map((key) => {
    const [author, date] = key.split(':');
    return `products/${d}: a pending version by ${author ?? ''} dated ${date ?? ''} will replace this`;
  });
}

/** The PayCore fields of an effective version, as PRODUCT.md writes them, or `undefined` for none. */
export function effectiveFields(
  effective: OwnerListing | undefined,
): Omit<ListedProduct, 'd'> | undefined {
  if (effective === undefined || effective.event.kind !== KIND_PRODUCT) {
    return undefined;
  }
  const parsed = parseProduct(effective.event);
  if (parsed === undefined || parsed.price.currency !== 'USD' || parsed.price.frequency) {
    return undefined;
  }
  const [url] = parsed.links;
  return {
    title: parsed.title.trim(),
    description: parsed.description.trim(),
    ...(parsed.summary === undefined ? {} : { summary: parsed.summary }),
    ...(url === undefined ? {} : { url }),
    priceUsd: parsed.price.amount,
    onSale: effective.status === 'listed' && parsed.visibility === 'on-sale',
  };
}

/** Whether the product already says what the effective version says (D6 adoption). */
function equalsEffective(product: ListedProduct, effective: OwnerListing | undefined): boolean {
  const fields = effectiveFields(effective);
  return (
    fields !== undefined &&
    fields.title === product.title &&
    fields.description === product.description &&
    fields.summary === product.summary &&
    fields.url === product.url &&
    fields.onSale === product.onSale &&
    new Decimal(fields.priceUsd).equals(new Decimal(product.priceUsd))
  );
}

/**
 * Why an event dated `date` may not be published now: buyers ignore an event
 * dated too far ahead, so a clock stepped back that far must be fixed (or waited out).
 */
export function clockProblem(what: string, date: number, startedAt: number): string | undefined {
  return date - startedAt > MAX_FUTURE_SKEW_SECS - TERMS_CLOCK_MARGIN_SECS
    ? `the clock is behind the last publish of ${what}: fix the clock or wait`
    : undefined;
}

/** The literal `x-` directories the ledger recorded (D7), or `undefined` before the upgrade. */
export function literalDirsOf(state: LedgerState): ReadonlySet<string> | undefined {
  const literals = state.catalog?.literalDirs;
  return literals === undefined ? undefined : new Set(literals);
}

/**
 * Why the node may not use this home with these products: a product the
 * ledger has a history for - a listing that went out, or any terms - has no
 * directory. Its orders could be paid and never completed, and its listing would
 * stay on sale. Membership is by the exact directory names read.
 */
export function historyRefusal(
  state: LedgerState,
  products: ReadonlyMap<string, unknown>,
): string | undefined {
  // A `d` whose only history is terms the catalog watcher recorded for another
  // writer's version (a K-only product, D7) needs no directory: the store never
  // published it, and its terms follow the catalog.
  const watched = state.catalog?.watched ?? {};
  const known = new Set([
    ...Object.keys(state.listings),
    ...state.terms
      .map((period) => period.terms.d)
      .filter((d) => state.listings[d] !== undefined || !Object.hasOwn(watched, d)),
  ]);
  for (const d of known) {
    if (!products.has(d)) {
      return `product ${d} has a history in this store: restore products/${dirForD(d, literalDirsOf(state))}/PRODUCT.md (set "onSale: false" to stop selling it)`;
    }
  }
  return undefined;
}

/** The payouts the recorded payout list held (what buyers read when a new one did not go out). */
export function recordedPayouts(state: LedgerState): PayoutTerms[] {
  if (state.payto === undefined) {
    return [];
  }
  const parsed: unknown = JSON.parse(state.payto.payouts);
  if (!Array.isArray(parsed)) {
    return [];
  }
  return payoutTerms(
    parsed.flatMap((entry: unknown) =>
      typeof entry === 'object' &&
      entry !== null &&
      'caip19' in entry &&
      'address' in entry &&
      typeof entry.caip19 === 'string' &&
      typeof entry.address === 'string'
        ? [{ caip19: entry.caip19, address: entry.address }]
        : [],
    ),
  );
}

/** What setup does with one product's listing. */
export interface ListingPlan {
  product: ListedProduct;
  hash: string;
  /** Republished: new, changed, or not what the default relays serve as newest. */
  changed: boolean;
  /** The date it is signed with when republished (see `listingDate`). */
  createdAt: number;
  /** The tags it copies from the owner catalog's effective version (`copiedListingTags`). */
  copied?: CopiedListingTags;
  /** The coin-free hash of the product's own input (`productInputHash`), recorded when it goes out. */
  inputHash?: string;
  /**
   * The effective version is another writer's and the product's own input did
   * not move past it (D6): setup neither publishes it nor touches its terms
   * (the catalog watcher keeps them).
   */
  foreign?: boolean;
  /** Not published, for this reason: this product only, never the whole setup. */
  refused?: string;
  /** The product already says what the effective version says: adopted (`basedOn`) without publishing. */
  adopt?: string;
  warnings?: string[];
}

/** The owner catalog as setup sees it: the writers and their events for the products' `d`s. */
export interface SetupCatalog {
  events: readonly NostrEvent[];
  writers: ReadonlySet<string>;
  /** The store key: its own versions are never "foreign". */
  storePubkey: string;
  now: number;
  /**
   * The version each product was saved from, where the host keeps it beside
   * the product (the PayCore server's rows, `basedOn` of a PUT): it wins over
   * the ledger's draft.
   */
  basedOn?: ReadonlyMap<string, string>;
}

/**
 * Plan each product's listing against what the ledger recorded, what the
 * default relays serve (`served`: the store's own newest listing of each `d`
 * there, for the "relay lost it" check) and the owner catalog (`catalog`, D6):
 * a product is republished only when its own input changed since the node's
 * last write - or its listing (coins, copied tags) did while its version is
 * the effective one; an edit made over another writer's newer version is
 * refused for that product alone, unless the product already says the same.
 * Only what changed is republished, so a catalogue of stopped products costs
 * nothing once their sold-out listings are out.
 */
export function planListings(
  state: LedgerState,
  products: Iterable<ListedProduct>,
  payouts: StoreConfig['payouts'],
  served: ReadonlyMap<string, { id: string }>,
  startedAt: number,
  catalog?: SetupCatalog,
  refusals: ReadonlyMap<string, string> = new Map(),
): ListingPlan[] {
  const drafts = state.catalog?.drafts ?? {};
  return [...products].map((product): ListingPlan => {
    const { d } = product;
    const effective =
      catalog === undefined || !isCatalogD(d)
        ? undefined
        : ownerListing(catalog.events, catalog.writers, d, catalog.now);
    const own = effective === undefined || effective.author === catalog?.storePubkey;
    const copied = copiedListingTags(effective?.event);
    const hash = listingHash(product, payouts, copied);
    const inputHash = productInputHash(product);
    const recorded = state.listings[d];
    const draft = drafts[d];
    const floor =
      catalog === undefined
        ? undefined
        : ownerFloor(catalog.events, catalog.writers, d, catalog.now);
    const createdAt = listingDate(state, d, startedAt, floor);
    const warnings =
      catalog === undefined
        ? []
        : pendingForeignWarnings(
            catalog.events,
            catalog.writers,
            catalog.storePubkey,
            d,
            catalog.now,
          );
    const base = { product, hash, createdAt, copied, inputHash, warnings };
    const caseFold = refusals.get(d);
    if (caseFold !== undefined) {
      return { ...base, changed: false, refused: caseFold };
    }
    // A home from before the owner catalog recorded no input hash: its last
    // listing's hash (with nothing copied) stands for its input.
    const recordedInput =
      draft?.inputHash ??
      (recorded !== undefined && recorded.hash === listingHash(product, payouts)
        ? inputHash
        : undefined);
    const inputChanged = recordedInput !== inputHash;
    const basedOn = catalog?.basedOn?.get(d) ?? draft?.basedOn ?? recorded?.eventId;
    let changed: boolean;
    if (!inputChanged) {
      if (!own) {
        return { ...base, changed: false, foreign: true };
      }
      changed =
        recorded === undefined || recorded.hash !== hash || served.get(d)?.id !== recorded.eventId;
    } else if (own || basedOn === effective?.event.id) {
      changed = true;
    } else if (equalsEffective(product, effective)) {
      return { ...base, changed: false, foreign: true, adopt: effective?.event.id ?? '' };
    } else {
      return {
        ...base,
        changed: false,
        foreign: true,
        refused: `products/${d} is older than the version by ${effective?.author ?? ''}: run \`elisym-merchant pull ${d}\` or edit it from the current version`,
      };
    }
    if (!changed) {
      return { ...base, changed };
    }
    // Only what the copied tags make of it refuses this product alone: any other
    // input the builder refuses still refuses the setup before anything goes out.
    const problem = copiesAnything(copied) ? listingProblem(product, payouts, copied) : undefined;
    if (problem !== undefined) {
      return { ...base, changed: false, refused: problem };
    }
    // A foreign date that puts the listing too far ahead refuses this product only.
    const ownDate = listingDate(state, d, startedAt);
    if (
      createdAt !== ownDate &&
      clockProblem(`products/${d}`, createdAt, startedAt) !== undefined
    ) {
      return {
        ...base,
        changed: false,
        refused: `products/${d}: another writer's version is dated ${floor ?? ''}, too far ahead of this clock: fix the clock or wait`,
      };
    }
    return { ...base, changed };
  });
}

/** Case-fold refusals over the products, the ledger's history and the catalog's `d`s (D7). */
export function setupCaseFoldRefusals(
  state: LedgerState,
  productDs: Iterable<string>,
  catalogDs: Iterable<string>,
): Map<string, string> {
  const dirs = new Set(productDs);
  const history = new Set([
    ...Object.keys(state.listings),
    ...state.terms.map((period) => period.terms.d),
  ]);
  return caseFoldRefusals(
    [...new Set([...dirs, ...history, ...catalogDs])].map((d) => ({
      d,
      hasDir: dirs.has(d),
      hasHistory: history.has(d),
    })),
  );
}

/** Every event setup would date too far ahead of the clock (see `clockProblem`). */
export function setupClockProblems(
  state: LedgerState,
  plans: readonly ListingPlan[],
  paytoCreatedAt: number,
  startedAt: number,
): string[] {
  return [
    ...(paytoCreatedAt === state.payto?.createdAt
      ? []
      : [clockProblem('the payout list', paytoCreatedAt, startedAt)]),
    ...plans
      .filter((plan) => plan.changed)
      .map((plan) =>
        clockProblem(
          `products/${plan.product.d}`,
          listingDate(state, plan.product.d, startedAt),
          startedAt,
        ),
      ),
  ].filter((problem): problem is string => problem !== undefined);
}

/** Whether nothing setup published went out: no changed listing (sold-out ones included) and not the payout list. */
export function nothingWentOut(
  payoutListOut: boolean,
  outcomes: readonly ListingOutcome[],
): boolean {
  return !payoutListOut && !outcomes.some((outcome) => outcome.listing === 'out');
}

/** How one product's listing came out of a setup. */
export interface ListingOutcome {
  d: string;
  onSale: boolean;
  /** Its coins at its configured price. */
  next: readonly ListingTerms[];
  /**
   * `out`: published and taken by a relay; `unchanged`: not republished, the
   * relays serve the recorded one (or another writer's version stands);
   * `failed`: changed, and no relay took it; `refused`: not published, for
   * `problem` (this product only).
   */
  listing: 'out' | 'unchanged' | 'failed' | 'refused';
  /** What to record when it went out. */
  record?: PublishedListing;
  /** Another writer's version is the effective one: setup leaves its terms to the catalog watcher. */
  foreign?: boolean;
  /** Why it was refused. */
  problem?: string;
  /** The effective version adopted without publishing (D6). */
  adopted?: string;
  /** The product's coin-free input hash, recorded with `record` or `adopted`. */
  inputHash?: string;
  warnings?: string[];
}

/**
 * Record in the ledger what buyers can read after a publish, per product: the
 * listing side is the product's own (its new coins and price if its listing
 * went out or stands unchanged, else its standing ones); the payout side is
 * store-wide (the configured payouts if the payout list went out, else the
 * recorded list, else none). A stopped product is retired only once its
 * sold-out listing went out: until then buyers still see it on sale. New terms
 * start at `from`, replaced and retired ones end at `until`.
 */
export function recordPublished(
  state: LedgerState,
  outcomes: readonly ListingOutcome[],
  payoutListOut: boolean,
  payoutList: { createdAt: number; payouts: string },
  configuredPayouts: readonly PayoutTerms[],
  from: number,
  until: number,
  /** The store key: the author of the terms its listings offer. */
  author?: string,
): void {
  const payoutSide = payoutListOut ? configuredPayouts : recordedPayouts(state);
  for (const outcome of outcomes) {
    const { d } = outcome;
    const basedOn =
      outcome.adopted ??
      outcome.record?.eventId ??
      // An own listing left as it was: a home from before the owner catalog gets its draft here.
      (outcome.listing === 'unchanged' && outcome.foreign !== true
        ? state.listings[d]?.eventId
        : undefined);
    if (outcome.inputHash !== undefined && basedOn !== undefined) {
      catalogLedger(state).drafts[d] = { inputHash: outcome.inputHash, basedOn };
    }
    // Another writer's version stands, or this product was refused: its terms are not setup's to move.
    if (outcome.foreign === true || outcome.listing === 'refused') {
      continue;
    }
    const went = outcome.listing !== 'failed';
    if (!outcome.onSale && went) {
      state.terms = retireTerms(state.terms, d, [], until);
    } else {
      const listingSide: readonly ListingTerms[] =
        outcome.onSale && went
          ? outcome.next
          : standingTerms(state.terms)
              .filter((terms) => terms.d === d)
              .map(({ caip19, amount }) => ({ caip19, amount }));
      const visible = visibleTerms(d, listingSide, payoutSide);
      state.terms = retireTerms(
        state.terms,
        d,
        visible.map((terms) => terms.caip19),
        until,
      );
      for (const terms of visible) {
        state.terms = publishTerms(state.terms, terms, from, until, author);
      }
    }
    if (outcome.listing === 'out' && outcome.record !== undefined) {
      state.listings[d] = outcome.record;
    }
  }
  if (payoutListOut) {
    state.payto = payoutList;
  }
}

/**
 * Publish a setup: every changed listing (and every product's terms) is built
 * first, so no input a commerce check refuses can surface after something went
 * out; then the payout list, the changed listings, and the other store-wide
 * events, in that order. `publish` says whether any relay took an event.
 */
export async function publishStore(
  plans: readonly ListingPlan[],
  payouts: StoreConfig['payouts'],
  storeSecretKey: Uint8Array,
  wide: { payoutList: NostrEvent; others: readonly NostrEvent[] },
  publish: (event: NostrEvent, name: string) => Promise<boolean>,
): Promise<{ payoutListOut: boolean; outcomes: ListingOutcome[] }> {
  const built = plans.map((plan) => ({
    plan,
    next: listingTerms(plan.product, payouts),
    event: plan.changed
      ? buildListingEvent(plan.product, payouts, storeSecretKey, plan.createdAt, plan.copied)
      : undefined,
  }));
  // The payout list first: a listing is payable only with it.
  const payoutListOut = await publish(wide.payoutList, 'the payout list');
  const outcomes: ListingOutcome[] = [];
  for (const { plan, next, event } of built) {
    const { d, onSale } = plan.product;
    const extra = {
      ...(plan.foreign === true ? { foreign: true } : {}),
      ...(plan.warnings === undefined || plan.warnings.length === 0
        ? {}
        : { warnings: plan.warnings }),
      ...(plan.inputHash === undefined ? {} : { inputHash: plan.inputHash }),
    };
    if (plan.refused !== undefined) {
      outcomes.push({ d, onSale, next, listing: 'refused', problem: plan.refused, ...extra });
      continue;
    }
    if (event === undefined) {
      outcomes.push({
        d,
        onSale,
        next,
        listing: 'unchanged',
        ...extra,
        ...(plan.adopt === undefined ? {} : { adopted: plan.adopt }),
      });
      continue;
    }
    const out = await publish(event, `products/${d}`);
    outcomes.push({
      d,
      onSale,
      next,
      listing: out ? 'out' : 'failed',
      ...extra,
      ...(out
        ? { record: { hash: plan.hash, eventId: event.id, createdAt: event.created_at } }
        : {}),
    });
  }
  for (const event of wide.others) {
    await publish(event, `kind ${event.kind}`);
  }
  return { payoutListOut, outcomes };
}

/**
 * Publish a setup (`publishStore`) and record it: new terms start just before
 * `startedAt` (a buyer may read them at once), replaced and retired ones end
 * just before the clock read after the last publish (a buyer may have read them
 * until then). Throws, leaving the ledger as it was, when nothing went out.
 */
export async function publishAndRecord(
  state: LedgerState,
  setup: {
    plans: readonly ListingPlan[];
    payouts: StoreConfig['payouts'];
    storeSecretKey: Uint8Array;
    wide: { payoutList: NostrEvent; others: readonly NostrEvent[] };
    publish: (event: NostrEvent, name: string) => Promise<boolean>;
    payoutList: { createdAt: number; payouts: string };
    startedAt: number;
    now: () => number;
    /** The store key: the author of its listings' terms. */
    storePubkey?: string;
  },
): Promise<ListingOutcome[]> {
  const { payoutListOut, outcomes } = await publishStore(
    setup.plans,
    setup.payouts,
    setup.storeSecretKey,
    setup.wide,
    setup.publish,
  );
  if (nothingWentOut(payoutListOut, outcomes)) {
    throw new Error(
      'nothing reached a relay (no changed listing, not the payout list): the ledger is left as it was',
    );
  }
  const finishedAt = setup.now();
  // A little before the clock: a local clock running ahead of chain time must
  // not refuse a payment made right after the change.
  recordPublished(
    state,
    outcomes,
    payoutListOut,
    setup.payoutList,
    payoutTerms(setup.payouts),
    setup.startedAt - TERMS_CLOCK_MARGIN_SECS,
    finishedAt - TERMS_CLOCK_MARGIN_SECS,
    setup.storePubkey,
  );
  return outcomes;
}

/**
 * Why a payout list signed with a date other than the one `payoutListDate`
 * picked (an owner event signed elsewhere) may not be published and recorded:
 * buyers would not be served the terms it records. The relays keep the newest
 * list, and on a tie the lowest id; a list dated as the recorded one must pay
 * to the recorded payouts. A list dated after the recorded one must not be too
 * far ahead of the clock (see `clockProblem`).
 */
export function signedPayoutListProblem(
  state: LedgerState,
  signed: { event: NostrEvent; payouts: string },
  newestOnRelays: NostrEvent | undefined,
  startedAt: number,
): string | undefined {
  const signedAt = signed.event.created_at;
  if (newestOnRelays !== undefined && signedAt < newestOnRelays.created_at) {
    return `the signed payout list (dated ${signedAt}) is older than the one the relays serve (dated ${newestOnRelays.created_at}): buyers would not be served it; sign it with a later date`;
  }
  if (
    newestOnRelays !== undefined &&
    signedAt === newestOnRelays.created_at &&
    newestOnRelays.id !== signed.event.id
  ) {
    return `the signed payout list is dated the same second (${signedAt}) as another one the relays serve: on a tie relays keep the lowest id, so buyers may not be served it; sign it with a later date`;
  }
  if (state.payto !== undefined && signedAt === state.payto.createdAt) {
    return signed.payouts === state.payto.payouts
      ? undefined
      : `the signed payout list is dated the same second (${signedAt}) as the recorded one but pays to other payouts: sign it with a later date`;
  }
  return clockProblem('the payout list', signedAt, startedAt);
}

/** One setup pass over a store: what it reads, signs and publishes with. */
export interface SetupPass {
  pool: QueryPool & EoseReadPool;
  /** Every relay the store publishes to: the default relays and its inbox relays. */
  relays: readonly string[];
  /** The relays every page reads; listings are read back from these. */
  defaultRelays: readonly string[];
  pubkeys: { storePubkey: string; ownerPubkey: string };
  products: ReadonlyMap<string, ListedProduct>;
  /** The payouts the listings accept and the new terms pay to. */
  payouts: StoreConfig['payouts'];
  /** The payout list as recorded in `state.payto` when it goes out (compared as a string by `payoutListDate`). */
  payoutsString: string;
  storeSecretKey: Uint8Array;
  /**
   * The store-wide events, signed: given when the pass started and the date
   * `payoutListDate` picks; the payout list is recorded with the date it is
   * signed with.
   */
  sign: (dates: {
    startedAt: number;
    paytoCreatedAt: number;
    /**
     * The owner's authorizations and their deletions as the relays serve them:
     * a signer that re-signs the store's 30490 refuses a revoked store (D10).
     */
    authority: readonly NostrEvent[];
  }) => {
    payoutList: NostrEvent;
    others: readonly NostrEvent[];
  };
  publish: (event: NostrEvent, name: string) => Promise<boolean>;
  now: () => number;
  /**
   * The store sells the owner catalog (D11): its products are judged against
   * every writer's versions. Off: against the store's own listings only, as
   * buyers then read them.
   */
  catalogEnabled?: boolean;
  /** See `SetupCatalog.basedOn`: the host's own record of what each product was saved from. */
  basedOn?: ReadonlyMap<string, string>;
}

/** The writers a node judges its products against: every writer, or the store alone while the catalog is off. */
export function nodeWriters(
  writers: { writers: ReadonlySet<string>; storeKeys: ReadonlySet<string> },
  storePubkey: string,
  catalogEnabled: boolean,
): ReadonlySet<string> {
  if (catalogEnabled) {
    return writers.writers;
  }
  return writers.storeKeys.has(storePubkey) ? new Set([storePubkey]) : new Set();
}

/**
 * Read what the relays serve, plan and date the listings and the payout list,
 * refuse a clock behind the last publish, then publish and record
 * (`publishAndRecord`). Orders can come from the moment the store is
 * published: a first run reads back from here (`resumeAt`). The caller saves.
 */
export async function runSetupPass(state: LedgerState, pass: SetupPass): Promise<ListingOutcome[]> {
  // New terms start before the first publish: a buyer may read them at once.
  const startedAt = pass.now();
  const ds = [...new Set([...pass.products.keys(), ...Object.keys(state.listings)])];
  const { payoutList: newestList, listings: served } = await readBeforeSetup(
    pass.pool,
    pass.relays,
    pass.defaultRelays,
    pass.pubkeys,
    ds,
  );
  // The owner catalog of these `d`s, and the owner's authorizations with their
  // deletions (D10): a read that fails the EOSE gate refuses the whole setup.
  const catalogRead = await readOwnerCatalog(
    pass.pool,
    pass.defaultRelays,
    pass.pubkeys.ownerPubkey,
    startedAt,
    ds.filter((d) => isCatalogD(d)),
  );
  if (!catalogRead.ok) {
    throw new Error(catalogRead.problem);
  }
  const paytoCreatedAt = payoutListDate(
    state,
    pass.payoutsString,
    newestList?.created_at,
    startedAt,
  );
  const catalog: SetupCatalog = {
    events: catalogRead.events,
    writers: nodeWriters(
      catalogRead.writers,
      pass.pubkeys.storePubkey,
      pass.catalogEnabled === true,
    ),
    storePubkey: pass.pubkeys.storePubkey,
    now: startedAt,
    ...(pass.basedOn === undefined ? {} : { basedOn: pass.basedOn }),
  };
  const plans = planListings(
    state,
    pass.products.values(),
    pass.payouts,
    served,
    startedAt,
    catalog,
    setupCaseFoldRefusals(state, pass.products.keys(), Object.keys(state.catalog?.watched ?? {})),
  );
  const clock = setupClockProblems(state, plans, paytoCreatedAt, startedAt);
  if (clock.length > 0) {
    throw new Error(clock.join('; '));
  }
  const wide = pass.sign({ startedAt, paytoCreatedAt, authority: catalogRead.events });
  const signedAt = wide.payoutList.created_at;
  if (signedAt !== paytoCreatedAt) {
    const problem = signedPayoutListProblem(
      state,
      { event: wide.payoutList, payouts: pass.payoutsString },
      newestList,
      startedAt,
    );
    if (problem !== undefined) {
      throw new Error(problem);
    }
  }
  const outcomes = await publishAndRecord(state, {
    plans,
    payouts: pass.payouts,
    storeSecretKey: pass.storeSecretKey,
    wide,
    publish: pass.publish,
    payoutList: { createdAt: signedAt, payouts: pass.payoutsString },
    startedAt,
    now: pass.now,
    storePubkey: pass.pubkeys.storePubkey,
  });
  state.resumeAt ??= startedAt;
  return outcomes;
}
