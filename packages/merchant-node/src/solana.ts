import { parseCaip19 } from '@elisym/commerce';
import {
  type Asset,
  type DirectInstruction,
  type DirectSolanaTransaction,
  type DirectVerification,
  type Network,
  type PaymentRequestData,
  ELISYM_PROTOCOL_TAG,
  boundTransferAmount,
  boundTreasuryLegs,
  composeSolanaPaymentRequest,
  directInstructionsFromRpcTransaction,
  judgeDirectSolanaPayment,
  listReferenceSignatures,
  readDirectSolanaTransaction,
} from '@elisym/pay-core';
import { TOKEN_PROGRAM_ADDRESS, findAssociatedTokenPda } from '@solana-program/token';
import { type Rpc, type Signature, type SolanaRpcApi, address } from '@solana/kit';
import {
  CATCH_UP_SECS,
  MAX_RECHECKS_PER_SWEEP,
  ORDER_SCAN_MARGIN_SECS,
  SOLANA_MEDIUMS,
  TERMS_WINDOW_SECS,
} from './constants';
import { knownTreasuries, paymentFloor } from './fee';
import {
  type LedgerState,
  type MerchantOrder,
  type ScannedTransaction,
  type WebhookOutbox,
  claimPayment,
  clearFeeUnresolved,
  markFeeUnresolved,
  noteUnmatchedPayment,
  openOrders,
  recordPayment,
} from './ledger';
import { orderProductD } from './products';
import { scanTerms } from './scan-terms';
import { isSolanaSignature } from './signature';
import { type OfferTerms, termsAt, termsSince } from './terms';

export interface SolanaContext {
  rpc: Rpc<SolanaRpcApi>;
  network: Network;
  /** With a webhook configured: a payment verified here queues its `order.paid` webhook. */
  outbox?: WebhookOutbox;
  /** Seconds: the moment the known treasuries are judged at. Default: the system clock. */
  now?: () => number;
}

export type PaymentCheck =
  | { kind: 'paid'; order: MerchantOrder }
  /**
   * Nothing final was learned (a node error, a page not readable, not landed
   * yet). `feeUnresolved`: the payment carried the order's floor to the
   * merchant and the rest to no elisym treasury this node knows (paid rule 3):
   * never refused, a later treasury read may resolve it.
   */
  | { kind: 'ask_again'; feeUnresolved?: true }
  | {
      kind: 'refused';
      reason: 'claimed_by_another_order' | 'not_a_payment_for_this_order' | 'order_already_paid';
    };

/** The Solana coin of `terms` on this network, or `undefined` for another chain or network. */
function solanaAsset(terms: OfferTerms, network: Network): Asset | undefined {
  const caip19 = parseCaip19(terms.caip19);
  if (
    caip19 === undefined ||
    caip19.chain.family !== 'solana' ||
    caip19.chain.network !== network
  ) {
    return undefined;
  }
  return caip19.asset;
}

const ASK_AGAIN_REASONS: readonly string[] = ['rpc_error', 'unreadable', 'not_found'];

/** The clock of a check: the context's, else the system's. */
export function contextNow(context: { now?: () => number }): number {
  return context.now === undefined ? Math.floor(Date.now() / 1000) : context.now();
}

/** How one transaction came out against one term. */
type TermJudgement =
  /** A verified payment, and the part of it that went to a treasury (0 under rule 1). */
  | { kind: 'paid'; verdict: Extract<DirectVerification, { verified: true }>; fee: bigint }
  /** Ask again; `unresolved` for a split to no known treasury (rule 3). */
  | { kind: 'ask'; unresolved: boolean }
  /** Not a payment of this term. */
  | { kind: 'no' };

/**
 * Judge one landed transaction against one term, by the node's paid rule, with
 * `P` the term's price, `B` what is bound to the payout and `FLOOR` the price
 * less a fee at the program's cap:
 * 1. `B >= P`: paid, no fee (the fee-less request, exactly as before fees).
 * 2. `FLOOR <= B < P` and a known treasury other than the payout got `P - B`
 *    bound to the order: paid, fee `P - B` (the request with that fee leg).
 * 3. `FLOOR <= B < P` otherwise: ask again, never refused.
 * 4. Anything else: not a payment of this term.
 * Each request is composed in a try: one that cannot be composed skips its term.
 */
async function judgeTerm(
  landed: DirectSolanaTransaction,
  terms: OfferTerms,
  asset: Asset,
  order: MerchantOrder,
  network: Network,
  treasuries: readonly string[],
): Promise<TermJudgement> {
  const price = BigInt(terms.amount);
  const requestWith = (fee?: { treasury: string; amount: bigint }): PaymentRequestData =>
    composeSolanaPaymentRequest({
      recipient: terms.payout,
      amount: price,
      asset,
      network,
      reference: order.reference,
      createdAt: order.createdAt,
      ...(fee === undefined ? {} : { fee }),
    });
  let request: PaymentRequestData;
  try {
    request = requestWith();
  } catch {
    return { kind: 'no' };
  }
  const verdict = await judgeDirectSolanaPayment(landed, request);
  if (verdict.verified) {
    return { kind: 'paid', verdict, fee: 0n };
  }
  if (ASK_AGAIN_REASONS.includes(verdict.reason)) {
    return { kind: 'ask', unresolved: false };
  }
  const bound = verdict.payeeBound ?? 0n;
  if (bound === 0n || bound >= price || bound < paymentFloor(price)) {
    return { kind: 'no' };
  }
  const fee = price - bound;
  let instructions: DirectInstruction[];
  try {
    instructions = directInstructionsFromRpcTransaction(landed.transaction);
  } catch {
    return { kind: 'ask', unresolved: false };
  }
  // A treasury that is the payout would count the merchant's own leg twice.
  const legs = await boundTreasuryLegs(instructions, {
    reference: order.reference,
    asset,
    treasuries: treasuries.filter((treasury) => treasury !== terms.payout),
  });
  let unreadable = false;
  for (const [treasury, received] of legs) {
    if (received < fee) {
      continue;
    }
    let split: PaymentRequestData;
    try {
      split = requestWith({ treasury, amount: fee });
    } catch {
      continue;
    }
    const splitVerdict = await judgeDirectSolanaPayment(landed, split);
    if (splitVerdict.verified) {
      return { kind: 'paid', verdict: splitVerdict, fee };
    }
    unreadable ||= ASK_AGAIN_REASONS.includes(splitVerdict.reason);
  }
  return { kind: 'ask', unresolved: !unreadable };
}

/**
 * Check one transaction against one order, per the direct-mode contract: the
 * payment is bound to the order's derived reference at the instruction level,
 * pays terms the store offered within the window before the payment's block
 * time (by the paid rule of `judgeTerm`: in full, or split with a known elisym
 * treasury), and is claimed once. The transaction is read ONCE, whatever the
 * number of terms and treasuries. On `paid` the ledger holds the claim and the
 * payment; the caller saves it before delivering.
 */
export async function checkPayment(
  state: LedgerState,
  order: MerchantOrder,
  signature: string,
  context: SolanaContext,
): Promise<PaymentCheck> {
  const holder = state.claims[signature];
  if (holder !== undefined && holder !== order.key) {
    return { kind: 'refused', reason: 'claimed_by_another_order' };
  }
  // An order is paid once: a second payment is kept for a refund by hand, never credited.
  if (order.paid !== undefined) {
    return order.paid.signature === signature
      ? { kind: 'paid', order }
      : { kind: 'refused', reason: 'order_already_paid' };
  }
  // Defence in depth: the block-time check below is the guard.
  const d = orderProductD(order);
  const candidates = termsSince(state.terms, d, order.createdAt - ORDER_SCAN_MARGIN_SECS).flatMap(
    (terms) => {
      const asset = solanaAsset(terms, context.network);
      return asset === undefined ? [] : [{ terms, asset }];
    },
  );
  if (candidates.length === 0) {
    return { kind: 'refused', reason: 'not_a_payment_for_this_order' };
  }
  const landed = await readDirectSolanaTransaction(context.rpc, signature);
  if (!landed.found) {
    return landed.reason === 'bad_signature'
      ? { kind: 'refused', reason: 'not_a_payment_for_this_order' }
      : { kind: 'ask_again' };
  }
  const treasuries = knownTreasuries(state, context.network, 'solana', contextNow(context));
  let askAgain = false;
  let unresolved = false;
  for (const { terms, asset } of candidates) {
    const judged = await judgeTerm(landed, terms, asset, order, context.network, treasuries);
    if (judged.kind === 'ask') {
      askAgain = true;
      unresolved ||= judged.unresolved;
      continue;
    }
    if (judged.kind === 'no') {
      continue;
    }
    const { verdict, fee } = judged;
    // A null block time is judged again later, never guessed.
    if (verdict.blockTime === null) {
      askAgain = true;
      continue;
    }
    // The guard: the order's own product offered exactly these terms at block time.
    const offered = termsAt(state.terms, d, verdict.blockTime).some(
      (standing) =>
        standing.caip19 === terms.caip19 &&
        standing.payout === terms.payout &&
        standing.amount === terms.amount,
    );
    if (!offered) {
      continue;
    }
    if (!claimPayment(state, signature, order.key)) {
      return { kind: 'refused', reason: 'claimed_by_another_order' };
    }
    recordPayment(
      order,
      {
        signature,
        // The total paid: the merchant's bound part and the fee (any treasury
        // excess above the fee is not the merchant's and is not recorded).
        amount: (verdict.amount + fee).toString(),
        fee: fee.toString(),
        blockTime: verdict.blockTime,
        caip19: terms.caip19,
        medium: SOLANA_MEDIUMS[context.network],
      },
      context.outbox,
    );
    return { kind: 'paid', order };
  }
  if (unresolved) {
    return { kind: 'ask_again', feeUnresolved: true };
  }
  return askAgain
    ? { kind: 'ask_again' }
    : { kind: 'refused', reason: 'not_a_payment_for_this_order' };
}

/** The account a payout's payments land in: the wallet for SOL, its associated token account otherwise. */
export async function receivingAccount(terms: OfferTerms, asset: Asset): Promise<string> {
  if (asset.mint === undefined) {
    return terms.payout;
  }
  const [account] = await findAssociatedTokenPda({
    owner: address(terms.payout),
    mint: address(asset.mint),
    tokenProgram:
      asset.tokenProgram === undefined ? TOKEN_PROGRAM_ADDRESS : address(asset.tokenProgram),
  });
  return account;
}

/**
 * The references a transaction binds a transfer to, into `terms.payout`: every
 * account placed just before the protocol tag is a candidate, and pay-core's
 * binding decides. Read without knowing any order, so one read serves them all.
 */
async function boundReferences(
  instructions: readonly DirectInstruction[],
  terms: OfferTerms,
  asset: Asset,
): Promise<string[]> {
  const candidates = new Set<string>();
  for (const instruction of instructions) {
    const { accounts } = instruction;
    const tag = accounts[accounts.length - 1];
    const reference = accounts[accounts.length - 2];
    if (tag?.address === ELISYM_PROTOCOL_TAG && reference !== undefined) {
      candidates.add(reference.address);
    }
  }
  const bound: string[] = [];
  for (const reference of candidates) {
    const amount = await boundTransferAmount(instructions, {
      reference,
      recipient: terms.payout,
      asset,
    });
    if (amount > 0n) {
      bound.push(reference);
    }
  }
  return bound;
}

/** Read one landed transaction of a payout account, or `undefined` when it cannot be judged yet. */
async function scanTransaction(
  signature: Signature,
  terms: OfferTerms,
  asset: Asset,
  context: SolanaContext,
): Promise<ScannedTransaction | undefined> {
  let transaction: unknown;
  try {
    transaction = await context.rpc
      .getTransaction(signature, {
        commitment: 'confirmed',
        encoding: 'json',
        maxSupportedTransactionVersion: 0,
      })
      .send();
  } catch {
    return undefined;
  }
  if (transaction === null || typeof transaction !== 'object') {
    return undefined;
  }
  const blockTime: unknown = Reflect.get(transaction, 'blockTime');
  // A null block time is judged again later: never cached, never guessed.
  if (typeof blockTime !== 'number' && typeof blockTime !== 'bigint') {
    return undefined;
  }
  let instructions: DirectInstruction[];
  try {
    instructions = directInstructionsFromRpcTransaction(transaction);
  } catch {
    return undefined;
  }
  return {
    blockTime: Number(blockTime),
    references: await boundReferences(instructions, terms, asset),
  };
}

export interface CatchUpResult {
  paid: MerchantOrder[];
  /** Receiving accounts whose history was cut short by the page cap: older payments may be missed. */
  incomplete: string[];
  /** `<order key> <tx>` of each payment newly found unresolved (paid rule 3), for the log. */
  unresolved?: string[];
  /** Whole warnings for the log (the `eip3009` rail: reads that keep failing, an implementation change). */
  warnings?: string[];
}

/**
 * Keep a check's rule-3 answer on the order (see `MerchantOrder.feeUnresolved`)
 * and give it a place in the recheck queue; a newly unresolved transaction is
 * added to `result` for the log.
 */
export function noteUnresolved(
  order: MerchantOrder,
  tx: string,
  check: { kind: string; feeUnresolved?: true },
  now: number,
  result: CatchUpResult,
): void {
  if (check.kind !== 'ask_again' || check.feeUnresolved !== true) {
    return;
  }
  order.recheckedAt = { ...order.recheckedAt, [tx]: order.recheckedAt?.[tx] ?? now };
  if (markFeeUnresolved(order, tx, now)) {
    (result.unresolved ??= []).push(`${order.key} ${tx}`);
  }
}

/**
 * Catch up on every open order at once, per payout ADDRESS (anyone can post
 * orders for free, so never one scan per order): list the payout's receiving
 * account back to the oldest open order, read each landed transaction ONCE
 * (the ledger keeps what it binds), and match its references to the open
 * orders locally. Transactions the buyers reported are checked again too.
 */
export async function catchUp(
  state: LedgerState,
  context: SolanaContext,
  now: number,
): Promise<CatchUpResult> {
  const result: CatchUpResult = { paid: [], incomplete: [] };
  const open = openOrders(state, now, CATCH_UP_SECS);
  forgetOldScans(state, now);
  const checkContext: SolanaContext = { ...context, now: () => now };
  if (open.length === 0) {
    return result;
  }
  const byReference = new Map(open.map((order) => [order.reference, order]));
  // A transaction finally refused for an order is remembered and never checked
  // for it again, whether it came from a receipt or from the account scan.
  const credit = async (order: MerchantOrder, signature: string, scannedCaip19?: string) => {
    if (
      order.paid !== undefined ||
      order.refusedTxs?.includes(signature) === true ||
      state.claims[signature] !== undefined
    ) {
      return;
    }
    const check = await checkPayment(state, order, signature, checkContext);
    if (check.kind === 'paid') {
      result.paid.push(order);
    } else if (check.kind === 'refused') {
      order.refusedTxs = [...(order.refusedTxs ?? []), signature];
      clearFeeUnresolved(order, signature);
      // A transfer to the owner bound to this order's reference that matched no terms (D11).
      if (
        scannedCaip19 !== undefined &&
        check.reason === 'not_a_payment_for_this_order' &&
        noteUnmatchedPayment(order, signature, scannedCaip19, now)
      ) {
        (result.warnings ??= []).push(
          `${order.key} ${signature}: a payment to the owner that matched no terms; refund it (see orders)`,
        );
      }
    }
    noteUnresolved(order, signature, check, now, result);
  };
  // Reported transactions not yet judged, and payments the scan found that were
  // judged unresolved before (they stay open for days), first in first out
  // (queue position: arrival, then last check), under one budget for the whole
  // sweep: every one is reached within a few sweeps, and fresh reports cannot
  // jump ahead of it.
  const pending: { order: MerchantOrder; signature: string; checkedAt: number }[] = [];
  for (const order of open) {
    for (const signature of order.reportedTxs) {
      // Only Solana signatures: a reported Tempo hash is the Tempo catch-up's.
      if (
        order.paid === undefined &&
        isSolanaSignature(signature) &&
        order.refusedTxs?.includes(signature) !== true &&
        state.claims[signature] === undefined
      ) {
        // Its place in the queue: when it arrived, then when it was last checked.
        pending.push({ order, signature, checkedAt: order.recheckedAt?.[signature] ?? 0 });
      }
    }
  }
  let oldest = Number.POSITIVE_INFINITY;
  for (const order of open) {
    oldest = Math.min(oldest, order.createdAt);
  }
  oldest -= ORDER_SCAN_MARGIN_SECS;
  const scannedAccounts = new Set<string>();
  // Every product's terms: the scan only finds candidates, each checked for its order's product.
  for (const terms of scanTerms(state, oldest)) {
    const asset = solanaAsset(terms, context.network);
    if (asset === undefined) {
      continue;
    }
    const account = await receivingAccount(terms, asset);
    if (scannedAccounts.has(account)) {
      continue;
    }
    scannedAccounts.add(account);
    const listing = await listReferenceSignatures(context.rpc, account, {
      notBefore: oldest,
      commitment: 'confirmed',
    });
    if (!listing.complete) {
      result.incomplete.push(account);
    }
    for (const entry of listing.signatures) {
      // A listing page may reach below the floor; no open order needs those rows,
      // and reading them would repeat every sweep (they fall out of the memo).
      if (
        entry.failed ||
        !isSolanaSignature(entry.signature) ||
        (entry.blockTime !== null && entry.blockTime < oldest)
      ) {
        continue;
      }
      const memo = `${account}:${entry.signature}`;
      let scan: ScannedTransaction | undefined = state.scans[memo];
      if (scan === undefined) {
        scan = await scanTransaction(entry.signature, terms, asset, context);
        if (scan === undefined) {
          continue;
        }
        state.scans[memo] = scan;
      }
      for (const reference of scan.references) {
        const order = byReference.get(reference);
        if (order === undefined) {
          continue;
        }
        if (order.feeUnresolved?.[entry.signature] === undefined) {
          await credit(order, entry.signature, terms.caip19);
        } else if (
          !pending.some((queued) => queued.order === order && queued.signature === entry.signature)
        ) {
          pending.push({
            order,
            signature: entry.signature,
            checkedAt: order.recheckedAt?.[entry.signature] ?? 0,
          });
        }
      }
    }
  }
  pending.sort((left, right) => left.checkedAt - right.checkedAt);
  for (const { order, signature } of pending.slice(0, MAX_RECHECKS_PER_SWEEP)) {
    order.recheckedAt = { ...order.recheckedAt, [signature]: now };
    await credit(order, signature);
  }
  return result;
}

/** Drop what the ledger remembers of transactions no open order can reach any more. */
function forgetOldScans(state: LedgerState, now: number): void {
  const horizon = now - CATCH_UP_SECS - ORDER_SCAN_MARGIN_SECS - TERMS_WINDOW_SECS;
  for (const [memo, scan] of Object.entries(state.scans)) {
    if (scan.blockTime < horizon) {
      delete state.scans[memo];
    }
  }
}
