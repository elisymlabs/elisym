/**
 * The catalog watcher's terms (P3, D2, D8): what the owner catalog offers
 * buyers now, recorded in the ledger as terms - for every payable `d` whoever
 * wrote its winning version. Every change, new terms and retirements alike,
 * takes effect at
 *
 *   effective = max(firstSeen, created_at - MAX_FUTURE_SKEW_SECS, watchedSince) - TERMS_CLOCK_MARGIN_SECS
 *
 * of the event that caused it; for another writer's version new terms start
 * `FOREIGN_TERMS_ALLOWANCE_SECS` earlier still (a buyer may read it on a relay
 * before the node does), while the old ones stay in reach until `effective`.
 * Pure: the listener hands the events, this decides.
 */
import {
  KIND_CATALOG_AUTH,
  KIND_PAYTO,
  KIND_STORE_AUTH,
  MAX_FUTURE_SKEW_SECS,
  type OwnerListing,
  catalogWriters,
  listingPayability,
  newestSigned,
  ownerCatalog,
  parseCaip19,
  paytoAssets,
  priceInSubunits,
  productAddress,
  tagValue,
} from '@elisym/commerce';
import Decimal from 'decimal.js-light';
import type { NostrEvent } from 'nostr-tools';
import { TERMS_CLOCK_MARGIN_SECS } from './constants';
import { type LedgerState, type WatchedListing, catalogLedger } from './ledger';
import { recordedPayoutSide } from './scan-terms';
import {
  type ListingTerms,
  type OfferTerms,
  publishTerms,
  retireTerms,
  standingTerms,
  visibleTerms,
} from './terms';

/** How much earlier another writer's new terms start than `effective`: a buyer may read its version first. */
export const FOREIGN_TERMS_ALLOWANCE_SECS = 300;

/** A foreign reprice by more than this (bps of the old price) is reported (D2). */
export const FOREIGN_REPRICE_ALERT_BPS = 5000;

/** More foreign reprices than this within `FOREIGN_REPRICE_WINDOW_SECS` are reported (D2). */
export const FOREIGN_REPRICE_ALERT_COUNT = 20;

export const FOREIGN_REPRICE_WINDOW_SECS = 60 * 60;

const BPS_PER_UNIT = 10_000;

/** One foreign reprice worth reporting (D2). */
export interface ForeignReprice {
  d: string;
  address: string;
  author: string;
  fromUsd: string;
  toUsd: string;
  /** Basis points of the old price, absent when the old price was 0 (always reported). */
  changeBps?: string;
  reason: 'large_change' | 'many_reprices';
}

export interface CatalogTermsInput {
  state: LedgerState;
  owner: string;
  storePubkey: string;
  /** Every event the watcher holds: the owner's 30497, 30490, 10133 and deletions, the writers' listings and deletions. */
  events: readonly NostrEvent[];
  /** When the watcher first saw an event, by id (the earliest copy on any offer relay). */
  firstSeen: (id: string) => number | undefined;
  /** The session's `watchedSince` floor: new terms are never dated before the last moment the catalog was watched. */
  watchedSince: number;
  /**
   * The store sells the owner catalog (its profile declares `catalog`, D11).
   * Without it buyers take the store's own listings only, and so does this.
   */
  catalogEnabled: boolean;
  /** `d`s refused under case folding (D7): never payable here. */
  refused?: ReadonlySet<string>;
  now: number;
}

export interface CatalogTermsResult {
  /** `d`s whose terms changed. */
  changed: string[];
  reprices: ForeignReprice[];
  warnings: string[];
  /** The next moment the catalog changes by the clock alone (an expiry, a version coming into the window). */
  nextWake?: number;
  /** Every owner-catalog `d` with a word now: the products a direct order may name. */
  ds: string[];
}

function sameTermsSet(left: readonly OfferTerms[], right: readonly OfferTerms[]): boolean {
  const key = (terms: OfferTerms) => `${terms.caip19} ${terms.payout} ${terms.amount}`;
  const leftKeys = new Set(left.map(key));
  const rightKeys = new Set(right.map(key));
  return leftKeys.size === rightKeys.size && [...leftKeys].every((each) => rightKeys.has(each));
}

/** The size of a reprice in bps of the old price (Decimal), or `undefined` for an old price of 0. */
export function repriceBps(fromUsd: string, toUsd: string): Decimal | undefined {
  const from = new Decimal(fromUsd);
  if (from.isZero()) {
    return undefined;
  }
  return new Decimal(toUsd).minus(from).abs().times(BPS_PER_UNIT).div(from);
}

/** The next expiry of an authorization or a winning listing, and the next version coming into the skew window. */
function nextWakeOf(
  events: readonly NostrEvent[],
  owner: string,
  writers: ReadonlySet<string>,
  now: number,
): number | undefined {
  let wake: number | undefined;
  const consider = (at: number) => {
    if (at > now && (wake === undefined || at < wake)) {
      wake = at;
    }
  };
  for (const event of events) {
    const expiration = Number(tagValue(event.tags, 'expiration'));
    const authority =
      event.pubkey === owner &&
      (event.kind === KIND_CATALOG_AUTH || event.kind === KIND_STORE_AUTH);
    if ((authority || writers.has(event.pubkey)) && Number.isSafeInteger(expiration)) {
      consider(expiration);
    }
    if (writers.has(event.pubkey) && event.created_at > now + MAX_FUTURE_SKEW_SECS) {
      consider(event.created_at - MAX_FUTURE_SKEW_SECS);
    }
  }
  return wake;
}

/** When a change caused by `cause` (a newer winner) takes effect; a fallback or a clock change takes effect now. */
function effectiveAt(input: CatalogTermsInput, cause: NostrEvent | undefined): number {
  const floor = input.watchedSince;
  if (cause === undefined) {
    return Math.max(input.now, floor) - TERMS_CLOCK_MARGIN_SECS;
  }
  const seen = input.firstSeen(cause.id) ?? input.now;
  return (
    Math.min(input.now, Math.max(seen, cause.created_at - MAX_FUTURE_SKEW_SECS, floor)) -
    TERMS_CLOCK_MARGIN_SECS
  );
}

/**
 * Record in `input.state` the terms the owner catalog offers now (D8: every
 * payable `d`, whoever wrote it), retiring what it no longer offers (hidden,
 * sold out, deleted, a writer gone, not payable). More than the most writers a
 * reader reads fails closed: nothing is payable.
 */
export function applyOwnerCatalog(input: CatalogTermsInput): CatalogTermsResult {
  const { state, owner, storePubkey, events, now } = input;
  const ledger = catalogLedger(state);
  const result: CatalogTermsResult = { changed: [], reprices: [], warnings: [], ds: [] };
  const counted = catalogWriters(events, owner, now);
  let writers: ReadonlySet<string>;
  if (!counted.ok) {
    result.warnings.push(
      `the owner authorizes ${counted.count} catalog writers, more than a reader reads: nothing is payable until some are revoked`,
    );
    writers = new Set();
  } else if (input.catalogEnabled) {
    writers = counted.writers;
  } else {
    writers = counted.storeKeys.has(storePubkey) ? new Set([storePubkey]) : new Set();
  }
  const catalog = ownerCatalog(events, writers, now);
  const payto = newestSigned(events, KIND_PAYTO, owner, now);
  const assets = payto === undefined ? [] : paytoAssets(payto);
  const payouts = recordedPayoutSide(state);
  const standing = standingTerms(state.terms);
  // Failing closed retires every standing offer, the store's own included.
  const ds = new Set([
    ...catalog.keys(),
    ...Object.keys(ledger.watched),
    ...(counted.ok ? [] : standing.map((terms) => terms.d)),
  ]);
  ledger.foreignReprices = ledger.foreignReprices.filter(
    (at) => at > now - FOREIGN_REPRICE_WINDOW_SECS,
  );
  for (const d of [...ds].sort()) {
    const winner = catalog.get(d);
    const previous: WatchedListing | undefined = ledger.watched[d];
    let desired: OfferTerms[] = [];
    let priceUsd: string | undefined;
    if (winner?.status === 'listed' && input.refused?.has(d) !== true) {
      const payable = listingPayability(winner.listing, assets, now);
      if (payable.payable) {
        priceUsd = winner.listing.price.amount;
        const listingSide: ListingTerms[] = payable.coins.flatMap((coin) => {
          const parsed = parseCaip19(coin.caip19);
          if (parsed === undefined) {
            return [];
          }
          try {
            return [
              {
                caip19: parsed.id,
                amount: priceInSubunits(winner.listing.price, parsed.asset).toString(),
              },
            ];
          } catch {
            return [];
          }
        });
        desired = visibleTerms(d, listingSide, payouts);
      }
    }
    if (winner !== undefined) {
      result.ds.push(d);
    }
    const current = standing.filter((terms) => terms.d === d);
    const id = winner?.event.id;
    if (sameTermsSet(current, desired)) {
      if (previous?.id !== id) {
        // A new winner's own price (none when it is not payable), never the old one's.
        ledger.watched[d] = watchedOf(winner, priceUsd);
      }
      continue;
    }
    const newer =
      winner !== undefined &&
      id !== previous?.id &&
      (previous?.createdAt === undefined || winner.event.created_at > previous.createdAt);
    const effective = effectiveAt(input, newer ? winner.event : undefined);
    const author = winner?.author;
    const foreign = author !== undefined && author !== storePubkey;
    const from = foreign ? effective - FOREIGN_TERMS_ALLOWANCE_SECS : effective;
    state.terms = retireTerms(
      state.terms,
      d,
      desired.map((terms) => terms.caip19),
      effective,
    );
    for (const terms of desired) {
      state.terms = publishTerms(state.terms, terms, from, effective, author);
    }
    result.changed.push(d);
    if (foreign && priceUsd !== undefined && previous?.priceUsd !== undefined) {
      const fromUsd = previous.priceUsd;
      if (!new Decimal(fromUsd).equals(new Decimal(priceUsd))) {
        ledger.foreignReprices.push(now);
        const bps = repriceBps(fromUsd, priceUsd);
        const address = productAddress({ storePubkey, d });
        const notice = {
          d,
          address,
          author: author ?? '',
          fromUsd,
          toUsd: priceUsd,
          ...(bps === undefined ? {} : { changeBps: bps.toFixed(0) }),
        };
        if (bps === undefined || bps.gt(FOREIGN_REPRICE_ALERT_BPS)) {
          result.reprices.push({ ...notice, reason: 'large_change' });
        } else if (ledger.foreignReprices.length > FOREIGN_REPRICE_ALERT_COUNT) {
          result.reprices.push({ ...notice, reason: 'many_reprices' });
        }
      }
    }
    ledger.watched[d] = watchedOf(winner, priceUsd);
  }
  const wake = nextWakeOf(events, owner, writers, now);
  if (wake !== undefined) {
    result.nextWake = wake;
  }
  return result;
}

function watchedOf(winner: OwnerListing | undefined, priceUsd: string | undefined): WatchedListing {
  if (winner === undefined) {
    return {};
  }
  return {
    id: winner.event.id,
    author: winner.author,
    createdAt: winner.event.created_at,
    ...(priceUsd === undefined ? {} : { priceUsd }),
  };
}
