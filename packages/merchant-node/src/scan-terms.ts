/**
 * What the payout scans look for (D11): every product's terms in reach, and
 * every coin of the owner's recorded payout list (10133) whatever its terms -
 * so a payment to the owner bound to an open order's derived reference is
 * found even when it matched no terms (an old client, a retired price), and
 * surfaced as refundable instead of silently kept.
 */
import { parseCaip19 } from '@elisym/commerce';
import type { LedgerState } from './ledger';
import { type OfferTerms, type PayoutTerms, termsSinceAll } from './terms';

/** The smallest amount a scan of a payout-list coin looks for: any payment at all. */
const ANY_AMOUNT = '1';

/** The payouts the recorded payout list holds (what buyers read), as the payout side of terms. */
export function recordedPayoutSide(state: Pick<LedgerState, 'payto'>): PayoutTerms[] {
  if (state.payto === undefined) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(state.payto.payouts);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed.flatMap((entry: unknown) => {
    if (
      typeof entry !== 'object' ||
      entry === null ||
      !('caip19' in entry) ||
      !('address' in entry) ||
      typeof entry.caip19 !== 'string' ||
      typeof entry.address !== 'string'
    ) {
      return [];
    }
    const caip19 = parseCaip19(entry.caip19);
    return caip19 === undefined ? [] : [{ caip19: caip19.id, payout: entry.address }];
  });
}

/**
 * The terms a store-wide scan finds candidates with: every product's terms in
 * reach since `since`, then one entry per payout-list coin not among them (no
 * product, any amount). A scan only finds candidates: each is judged against
 * its own order's terms.
 */
export function scanTerms(state: LedgerState, since: number): OfferTerms[] {
  const terms = termsSinceAll(state.terms, since);
  for (const payout of recordedPayoutSide(state)) {
    if (!terms.some((each) => each.caip19 === payout.caip19 && each.payout === payout.payout)) {
      terms.push({ d: '', caip19: payout.caip19, payout: payout.payout, amount: ANY_AMOUNT });
    }
  }
  return terms;
}
