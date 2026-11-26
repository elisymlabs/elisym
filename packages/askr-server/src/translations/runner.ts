import { createHash } from 'node:crypto';
import {
  type LlmProvider,
  type ModelPrice,
  type StoreCatalog,
  type TranslationResult,
  type TranslationSource,
  TRANSLATE_MAX_TOKENS,
  TranslationCutError,
  TranslationUnusableError,
  buildTranslationCall,
  maskNumbers,
  neverSent,
  translateStrings,
} from '@elisym/askr-agent';
import Decimal from 'decimal.js-light';
import { chargeOf, keepLease } from '../imports/job-run';
import type { JobAttempt, JobBudget } from '../state/job-budget';
import {
  type ClaimedTranslation,
  type Strike,
  TRANSLATION_LEASE_SECS,
  type TranslationDirectory,
} from '../state/translations';
import { catalogStrings } from './strings';

/**
 * Strings and characters per translation call: characters as sent, numbers as placeholders, each
 * placeholder counted PLACEHOLDER_CHARS more (its tokens in the answer) and each string
 * STRING_CHARS more (its 64-character id, asked and answered), so the answer fits its token cap.
 */
const STRINGS_PER_CALL = 40;
const CHARS_PER_CALL = 12_000;
const PLACEHOLDER_CHARS = 8;
const STRING_CHARS = 70;
const POLL_MS = 5_000;
/** What a run logs when it fails because nothing it asked came back usable (5.8). */
const NO_USABLE_LOG = 'no usable answer this run: the provider or model looks unavailable';
/** What a run logs for the string its progress rule strikes, or whose strike it renews (5.8). */
const STALL_LOG =
  'a fresh run could not translate or check it within its cap, asked again in 20 hours';
/** What a run logs for a lone failing string with no canary, struck or its strike renewed (5.8). */
const UNCHECKED_LOG = 'nothing could check its answer, asked again in 20 hours';
/**
 * What a run logs for a string whose answer changed a number again, 20 hours on, while no other
 * text's numbers came back intact in its top-level batch, its strike renewed (5.8, F1).
 */
const NUMBERS_UNSEEN_LOG =
  "its answer changed a number again, but no other text's numbers came back intact, asked again in 20 hours";
/**
 * How long a strike holds a string back (5.8): a string struck less than this long ago is not
 * asked, and one whose own answer fails again after a strike its own failed answer made
 * (`failedAlone`) keeps its source text. A string the model cannot translate is so tried twice at
 * least 20 hours apart, never kept by one run or by two runs on either side of midnight.
 */
export const STRIKE_SPACING_SECS = 20 * 60 * 60;

export interface TranslationModel {
  provider: LlmProvider;
  price: ModelPrice;
  /** ASKR_TRANSLATION_MAX_USD: what one run may spend (5.8). */
  maxUsd: string;
}

export interface TranslationRunnerDeps {
  translations: TranslationDirectory;
  jobs: JobBudget;
  model: TranslationModel;
  catalogFor: (owner: string) => StoreCatalog | undefined;
  /** The storefront languages a store may have translated: its config's, capped by its plan (Q1). */
  languagesFor: (owner: string) => Promise<string[]>;
  holder: string;
  /** How often a running job renews its lease; `JOB_RENEW_MS` by default (tests: shorter). */
  renewMs?: number;
  now?: () => number;
  log?: (message: string) => void;
  /**
   * Which fresh or struck string is the canary (5.8): an index into `pool`, the texts it is picked from, from the
   * run's seed (its job id and start time), taken modulo the pool's size; `canaryIndex` of the
   * pool's size by default (tests: deterministic).
   */
  pickCanary?: (seed: string, pool: readonly string[]) => number;
}

/**
 * The canary's index (5.8): pseudo-random from the run's seed, so successive runs (another start
 * time) pick different strings and a bad canary only delays a run, never blocks the store.
 */
export function canaryIndex(seed: string, size: number): number {
  return createHash('sha256').update(seed).digest().readUInt32BE(0) % size;
}

/** The storefront languages a config asks for, capped by the plan, never the catalog's own. */
export function translatedLanguages(
  catalog: Pick<StoreCatalog, 'config'>,
  planLanguages: number,
): string[] {
  const own = catalog.config.language;
  return [...new Set(catalog.config.storefront?.languages ?? [])]
    .filter((lang) => lang !== own)
    .slice(0, Math.max(0, planLanguages));
}

/**
 * Storefront translations (7): a job translates what a language misses, asking again before each
 * batch so changes made while it runs are picked up, until nothing is missing or its cap or the
 * store's job budget stops it (the rest waits for the next run). Never triggered by a visitor.
 */
export class TranslationRunner {
  private timer: ReturnType<typeof setInterval> | undefined;
  private busy = false;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly pickCanary: (seed: string, pool: readonly string[]) => number;

  constructor(private readonly deps: TranslationRunnerDeps) {
    this.now = deps.now ?? (() => Math.floor(Date.now() / 1000));
    this.log = deps.log ?? (() => undefined);
    this.pickCanary = deps.pickCanary ?? ((seed, pool) => canaryIndex(seed, pool.length));
  }

  start(): void {
    this.timer = setInterval(() => void this.tick(), POLL_MS);
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /**
   * Queue a job for each of the store's languages that misses a string: on every catalog load
   * and once a day (N21). A store with no job budget left is not queued.
   */
  async enqueueFor(owner: string): Promise<string[]> {
    const catalog = this.deps.catalogFor(owner);
    if (catalog === undefined) {
      return [];
    }
    if (new Decimal(await this.deps.jobs.room(owner, this.now())).lessThanOrEqualTo(0)) {
      return [];
    }
    const strings = catalogStrings(catalog);
    const queued: string[] = [];
    for (const lang of await this.deps.languagesFor(owner)) {
      const have = await this.deps.translations.translated(owner, lang);
      if ([...strings.keys()].some((hash) => !have.has(hash))) {
        if (await this.deps.translations.enqueue(owner, lang, this.now())) {
          queued.push(lang);
        }
      }
    }
    return queued;
  }

  async tick(): Promise<boolean> {
    if (this.busy) {
      return false;
    }
    this.busy = true;
    try {
      const job = await this.deps.translations.claim(this.deps.holder, this.now());
      if (job === undefined) {
        return false;
      }
      await this.run(job);
      return true;
    } catch (error) {
      this.log(`translation failed: ${error instanceof Error ? error.message : 'unknown'}`);
      return false;
    } finally {
      this.busy = false;
    }
  }

  private async run(job: ClaimedTranslation): Promise<void> {
    const { holder } = this.deps;
    const attempt: JobAttempt = {
      jobId: job.id,
      attempt: job.attempt,
      owner: job.owner,
      kind: 'translation',
    };
    const spending = { spent: new Decimal(0) };
    let status: 'done' | 'failed' = 'done';
    // The lease (and the reservation's deadline with it) is renewed while a model call runs.
    const lease = keepLease(
      (now) =>
        this.deps.translations.renew(job, holder, now, (tx, leaseUntil) =>
          this.deps.jobs.extend(attempt, leaseUntil, tx),
        ),
      this.now,
      this.log,
      this.deps.renewMs,
    );
    // A run's cap is its own: every run starts at spend 0, so a run with no paid progress spent its
    // whole cap on the call it stopped at and the cascade before it (the progress rule, 5.8).
    let progressed = false;
    const seed = `${job.id}:${this.now()}`;
    // The strings above the run's whole cap this run logged (`withinCap`).
    const skipped = new Set<string>();
    // The language's machine translations and the probes sorted from them, worked out once a run
    // and again after a write or a catalog change, and each canary candidate's estimate.
    const cache: RunCache = {
      catalog: undefined,
      machine: undefined,
      probes: undefined,
      estimates: new Map(),
    };
    try {
      for (;;) {
        const catalog = this.deps.catalogFor(job.owner);
        const languages = await this.deps.languagesFor(job.owner);
        if (catalog === undefined || !languages.includes(job.lang)) {
          break;
        }
        if (catalog !== cache.catalog) {
          // Another catalog has other strings: its probes are sorted anew.
          cache.catalog = catalog;
          cache.probes = undefined;
        }
        const strings = catalogStrings(catalog);
        const have = await this.deps.translations.translated(job.owner, job.lang);
        const strikes = await this.deps.translations.strikes(job.owner, job.lang);
        // A string struck less than STRIKE_SPACING_SECS ago waits (5.8): a struck string is not
        // asked again by this run or the next ones until then, and a run whose missing strings
        // were all struck that recently asks nothing. One struck earlier is asked alone, after
        // the strings with no strike (`runBatch`).
        const now = this.now();
        const open = this.withinCap(
          job,
          catalog.config.language,
          [...strings].filter(
            ([hash]) => !have.has(hash) && !struckRecently(strikes.get(hash), now),
          ),
          cache,
          skipped,
        );
        if (open.length === 0) {
          break;
        }
        // What this batch shows of the model is its own (F1): a usable answer to an earlier batch
        // says nothing of a failure that starts now.
        const state: RunState = {
          seed,
          usableSeen: false,
          numbersSeen: false,
          renewed: false,
          resolved: new Set(),
          strikes,
          pool: open
            .filter(([, text]) => !neverSent(text))
            .map(([hash, text]) => ({ id: hash, text })),
          strings,
          cache,
        };
        const batch = runBatch(open, strikes);
        let outcome: BatchOutcome;
        try {
          outcome = await this.translateBatch({
            job,
            attempt,
            batch,
            from: catalog.config.language,
            spending,
            lease,
            run: state,
          });
        } catch (error) {
          // A call that threw (a provider status, a network error, an abort): what the batch
          // recorded for free, its never-sent strings, is still stored before the job fails. A
          // failure to store them is logged; the job fails with the call's own error.
          try {
            await this.putNeverSent(job, batch);
          } catch (putError) {
            this.log(
              `translation ${job.id}: storing never-sent strings failed: ${putError instanceof Error ? putError.message : 'unknown'}`,
            );
          }
          throw error;
        }
        const wrote =
          !lease.lost() &&
          outcome.texts.size > 0 &&
          (await this.deps.translations.put(job, holder, outcome.texts, this.now(), outcome.kept));
        if (wrote) {
          // What this run wrote may be a probe for its next batch.
          cache.machine = undefined;
          cache.probes = undefined;
        }
        const struck =
          !lease.lost() &&
          outcome.struck.size > 0 &&
          (await this.deps.translations.strike(job, holder, outcome.struck, this.now(), true));
        // Only what a paid call brought counts (`paid`): records made for free (a never-sent
        // string) leave the cut cascade that stopped the run unresolved.
        progressed = progressed || (wrote && outcome.paid);
        // A strike renewed (`numberChanged`) is progress too: that string now waits, so the loop
        // asks the others and still ends.
        if ((!wrote && !struck && !state.renewed) || outcome.stopped) {
          // Nothing usable came back, the run hit its cap or budget, or the lease was lost: the
          // next run tries again, unless this run made no paid progress and stopped at its cap, or
          // at a canary or a retry the budget refused after a paid failing call (`stalled`, set
          // only then).
          if (!progressed && outcome.stalled !== undefined) {
            const why = outcome.unfit === 'budget' ? UNCHECKED_LOG : STALL_LOG;
            await this.holdBack(job, lease, outcome.stalled, strikes, why);
          }
          if (outcome.error !== undefined) {
            throw outcome.error;
          }
          break;
        }
      }
    } catch (error) {
      status = 'failed';
      this.log(
        `translation ${job.id} failed: ${error instanceof Error ? error.message : 'unknown'}`,
      );
    } finally {
      lease.stop();
    }
    if (lease.lost()) {
      // Another holder runs it now: nothing more is written here.
      return;
    }
    await this.deps.translations.finish(job, holder, status, spending.spent.toString());
  }

  /** The never-sent strings of `batch` kept in their source language, fenced by the lease (N1). */
  private async putNeverSent(
    job: ClaimedTranslation,
    batch: readonly TranslationSource[],
  ): Promise<void> {
    const records = emptyRecords();
    for (const source of batch) {
      if (neverSent(source.text)) {
        keepSource(batch, source.id, records);
      }
    }
    await this.deps.translations.put(
      job,
      this.deps.holder,
      records.texts,
      this.now(),
      records.kept,
    );
  }

  /**
   * The progress rule (5.8): a run that started at spend 0, made no paid progress (it stored no
   * translation and kept no string after a paid call) and stopped at its cap (`unfit` 'cap')
   * never keeps the string it stopped at: nothing shows the model fails on it (a cut cascade the
   * cap ended, a canary the cap refused, or a string whose call and its canary's room never fit
   * beside each other, as under a provider failure). The first sendable string of the call it
   * stopped at, which may not be the one that made the cascade long, gets a strike, fenced by the
   * job's lease and logged; one struck at least STRIKE_SPACING_SECS ago (a string struck more
   * recently is not asked) has its strike moved to now instead (`refreshStrike`), logged only when
   * a strike row moved. Either way it waits STRIKE_SPACING_SECS, so the next runs ask the other
   * strings instead of paying for the same cascade, and what one string can cost is bounded by
   * one fresh run's cap every 20 hours. A struck string whose own estimate beside the cheapest
   * canary's room never fits the cap is so renewed every 20 hours at no cost, never sent: the
   * merchant types its translation, or the operator raises ASKR_TRANSLATION_MAX_USD. A run that
   * made paid progress, or one stopped by the store's budget before a paid call failed (`unfit`
   * 'budget': a refused reservation costs nothing), strikes nothing: the string waits for the next
   * run. A canary the budget refused after the call it checks came back unusable (`canaryStopped`),
   * or a full-answer retry the budget refused after its paid cut call, is held back as one the cap
   * refused, logged UNCHECKED_LOG: nothing checked that paid answer, so the next runs would pay for
   * it again on every run. A string is
   * kept only by `setAside`, with a usable answer after its own failed one, or by `numberChanged`,
   * with other strings' numbers seen intact. The same holds back a failing string with nothing to
   * check it against (`withCanary`, `why` UNCHECKED_LOG). Such a strike shows no failure of the
   * string (`failedAlone` false), and a renewal leaves that flag as it was. A lease found lost
   * holds nothing back, as `put` and `strike` in `run` write nothing then.
   */
  private async holdBack(
    job: ClaimedTranslation,
    lease: BatchInput['lease'],
    stalled: TranslationSource,
    strikes: ReadonlyMap<string, Strike>,
    why: string,
  ): Promise<void> {
    if (lease.lost()) {
      return;
    }
    const now = this.now();
    if (strikes.has(stalled.id)) {
      const refreshed = await this.deps.translations.refreshStrike(
        job,
        this.deps.holder,
        stalled.id,
        now,
      );
      if (refreshed) {
        this.log(`translation ${job.id}: ${stalled.id} strike renewed: ${why}`);
      }
      return;
    }
    const struck = await this.deps.translations.strike(job, this.deps.holder, [stalled.id], now);
    if (struck) {
      this.log(`translation ${job.id}: ${stalled.id} struck: ${why}`);
    }
  }

  /**
   * `askBatch`, noting what it resolved, so no later canary or half of the top-level batch asks it
   * again. A string struck is noted when it is struck (`setAside`): a fresh canary struck may
   * sit in a later half of a batch split before it was asked.
   */
  private async translateBatch(input: BatchInput): Promise<BatchOutcome> {
    const outcome = await this.askBatch(input);
    for (const hash of outcome.texts.keys()) {
      input.run.resolved.add(hash);
    }
    return outcome;
  }

  /**
   * One call for a batch, reserving its full estimate (what it can cost at most) and charged its
   * price, in full even above that estimate (only a real estimator miss, logged). A batch whose
   * estimate does not fit what is left of the run's cap or the store's job budget is asked in
   * halves; so is a batch of several strings sent before any answer of its top-level batch
   * resolved a string, when its estimate and its canary's together do not fit what is left of the
   * cap (F3: the canary can always be paid for). A single string that does not fit what is left
   * stops the run (`stopped`, `unfit` with its reason, `stalled` at the cap, or for a retry the
   * budget refused after its paid cut call) and waits for a later one (the progress rule in `holdBack` decides whether it gets a strike; it is never kept).
   * A string
   * whose call alone is above the run's whole cap is never asked: `run` skips it. An answer cut at its token cap (F2) is asked again in halves within the
   * run; a single string cut is asked once more at TRANSLATE_MAX_TOKENS under its own reservation
   * (a script a tokenizer reads byte by byte can need more than its per-character room): a retry
   * that does not fit stops the run as any call does, and one still cut, or one whose retry is
   * above the run's whole cap, is judged as an unusable answer (`afterUnusable`), so only a canary
   * answered after it can set it aside (`setAside`). A string never sent (number-heavy, holding a
   * placeholder bracket, or masking to numbers glued across an invisible character) keeps its
   * source text up front, so a half never repeats a prompt already cut and paid for (round 12
   * F1); with nothing left to send, no call is made and nothing is reserved. Never-sent strings
   * are recorded (at no cost) even when the batch then stops at its reservation. An answer that
   * drops a string (its id missing, empty, or implausibly long) is asked again later, a batch
   * whose every string was dropped is asked in halves, down to single strings (F2), and a single
   * string dropped is judged as an unusable answer (`afterUnusable`). An unusable answer
   * (`TranslationUnusableError`: not the JSON asked for, or a refusal) is handled by
   * `afterUnusable`; a provider glitch (an unknown or 'error' stop reason), a provider status, a
   * network error or an abort fails the run, keeping nothing of that call, and the strings are
   * asked again by a later run. `stopped`: the cap, the budget or the lease ended the run before
   * every string was asked; what came back so far is still returned, with the error of a half
   * that failed after others answered. A call (or its number check) that comes back after the
   * lease was lost judges nothing: no keep, strike, renewal or hold-back, only `stopped` with what
   * was recorded before it; a lease found lost before the call is sent sends nothing and judges
   * nothing either, a reservation already granted settled to 0. An answer that changed a number
   * is judged by `numberChanged`.
   */
  private async askBatch(input: BatchInput): Promise<BatchOutcome> {
    const { holder, model } = this.deps;
    const { job, attempt, spending, run } = input;
    const records = emptyRecords();
    const batch: TranslationSource[] = [];
    for (const source of input.batch) {
      // A probe may be a string this batch resolved (its witness): it is asked again.
      if (input.canary !== 'probe' && run.resolved.has(source.id)) {
        // Resolved earlier in this top-level batch (a canary from a later half): done.
        continue;
      }
      if (neverSent(source.text)) {
        keepSource(input.batch, source.id, records);
      } else {
        batch.push(source);
      }
    }
    if (batch.length === 0) {
      return { ...records, stopped: false, paid: false };
    }
    // The call's full estimate is reserved; one that does not fit is asked in halves (5.8).
    const capLeft = new Decimal(model.maxUsd).minus(spending.spent);
    const call = buildTranslationCall({
      price: model.price,
      sources: batch,
      from: input.from,
      to: job.lang,
      ...(input.retryOf === undefined ? {} : { fullAnswer: true }),
    });
    const now = this.now();
    if (input.lease.lost() || !(await this.deps.translations.renew(job, holder, now))) {
      return { ...records, stopped: true, paid: false };
    }
    const [first] = batch;
    if (first === undefined) {
      return { ...records, stopped: false, paid: false };
    }
    if (capLeft.lessThanOrEqualTo(0)) {
      if (input.lease.lost()) {
        // A lease found lost during the renew: no call is sent, so nothing is held back. Defence in
        // depth: `holdBack` checks the lease too, so no test can tell this check apart.
        return { ...records, stopped: true, paid: false };
      }
      return { ...records, stopped: true, paid: false, unfit: 'cap', stalled: first };
    }
    // Before any evidence the model works, an unusable call asks its canary next (F3), a single
    // string's too, so the room of the cheapest canary it could pick is kept beside it: one that
    // cannot fit even beside that stops the run at its cap (`stalled`), so the progress rule
    // applies, rather than paying for it on every run. The canary picked after it is the best one
    // that fits then (`canaryFor`). A canary call keeps no room for another: its second canary
    // (`withCanary`) is refused by the cap like any call, stopping the run at this call
    // (`canaryStopped`).
    const room =
      !run.usableSeen && input.canary === undefined
        ? await this.canaryRoom(input, batch)
        : undefined;
    let unfit: UnfitReason | undefined;
    if (call.estimate.plus(room ?? 0).greaterThan(capLeft)) {
      unfit = 'cap';
    } else if (
      !(await this.deps.jobs.reserve(
        attempt,
        call.estimate.toString(),
        now + TRANSLATION_LEASE_SECS,
        now,
      ))
    ) {
      unfit = 'budget';
    } else if (input.lease.lost()) {
      // A lease found lost during a reservation that was granted: the call is never sent (no paid
      // call on a lease another holder now runs), and the reservation is released at no cost. A
      // settle that fails here fails the run like the `finally` one, and the sweep charges it.
      await this.deps.jobs.settle(attempt, '0');
      return { ...records, stopped: true, paid: false };
    }
    if (unfit !== undefined) {
      if (input.lease.lost()) {
        // A lease found lost during the renew, the canary room or the reservation judges nothing:
        // an unfit call is never sent, so no post-call check stops it (no `stalled`, no hold-back).
        return { ...records, stopped: true, paid: false };
      }
      if (batch.length > 1) {
        return this.inHalves(input, batch, records);
      }
      if (call.estimate.greaterThan(model.maxUsd) && input.retryOf !== undefined) {
        // A full-answer retry that can never be asked: what shows the string fails is its cut
        // answer, the model's behaviour, so it is judged as a string still cut (`setAside`). Only
        // a retry gets here: `withinCap` and `belowCap` keep every other single at or below the
        // whole cap, so the `retryOf` check only narrows its type.
        return this.afterUnusable(input, batch, input.retryOf, records);
      }
      // A single string the budget refused before any call of its own cost nothing: it waits for
      // the next run, no stall. A retry the budget refused follows its paid cut call: it stalls,
      // so the progress rule holds it back rather than paying for the cut call on every run.
      const stalls = unfit === 'cap' || input.retryOf !== undefined;
      return {
        ...records,
        stopped: true,
        paid: false,
        unfit,
        ...(stalls ? { stalled: first } : {}),
      };
    }
    let outcome: { cost: Decimal } | { error: unknown } = { error: undefined };
    let result: TranslationResult | undefined;
    let unusable: TranslationUnusableError | undefined;
    let cut: TranslationCutError | undefined;
    try {
      result = await translateStrings({ call, provider: model.provider });
      outcome = { cost: result.cost };
    } catch (error) {
      outcome = { error };
      if (error instanceof TranslationUnusableError) {
        unusable = error;
      } else if (error instanceof TranslationCutError) {
        cut = error;
      } else {
        throw error;
      }
    } finally {
      // The call's own price (a failed one's too), in full even above its estimate.
      const charged = chargeOf(outcome, call.estimate);
      if (charged.greaterThan(call.estimate)) {
        this.log(
          `translation ${attempt.jobId}: a call cost ${charged}, over its ${call.estimate} estimate`,
        );
      }
      await this.deps.jobs.settle(attempt, charged.toString());
      spending.spent = spending.spent.plus(charged);
    }
    if (input.lease.lost()) {
      // A call that came back after the lease was lost judges nothing: another holder runs the
      // job now, so nothing of it is kept, struck, renewed or held back (no `stalled`).
      return { ...records, stopped: true, paid: false };
    }
    const answered = result;
    // Only a string translated is evidence: an answer that changed a number is no translation.
    const resolvedHere =
      answered === undefined ? [] : batch.filter((source) => answered.texts.has(source.id));
    const resolved = resolvedHere.length > 0;
    const changed =
      answered === undefined ? [] : batch.filter((source) => answered.keptSource.has(source.id));
    // Set by every call, so what `numberChanged` reads is this call's or its check canary's (F1).
    run.numbersSeen = resolved;
    if (resolved) {
      // An answer that translated a string: the model and the provider work for this batch, until
      // the next unusable answer. A parsed answer that dropped everything, or only changed numbers,
      // is no such evidence (F4). The witness is the longest string translated so far (F7): it
      // best shows long inputs work.
      run.usableSeen = true;
      run.witness = longest(
        run.witness === undefined ? resolvedHere : [run.witness, ...resolvedHere],
      );
    }
    if (input.canary === 'probe') {
      // A probe is evidence only (`canaryFor`): nothing of its answer is stored, and one that
      // resolved nothing (unusable, dropped or cut) is followed by one more canary (`withCanary`).
      return { ...emptyRecords(), stopped: false, paid: false };
    }
    if (answered !== undefined) {
      for (const [hash, text] of answered.texts) {
        records.texts.set(hash, text);
      }
      const check = await this.checkNumbers(input, batch, changed, records);
      if (input.lease.lost()) {
        // A lease lost during the check judges nothing. In production a lost lease never matches
        // the fence again (a claim bumps the attempt; a finish, a sweep or a delete ends the row),
        // so this is belt-and-braces: it keeps the logs honest, under a stubbed renew too. A check
        // that threw still fails the run with its error, so a provider failure on the check canary
        // is logged.
        return {
          ...records,
          stopped: true,
          paid: false,
          ...(check.error === undefined ? {} : { error: check.error }),
        };
      }
      // A check that threw judged nothing (F7); one the cap or the budget refused found no evidence.
      const kept = await this.numberChanged(input, changed, records, check.error === undefined);
      if (resolved || changed.length > 0) {
        // Strings dropped beside others are asked again in a later batch.
        return {
          ...records,
          stopped: check.stopped,
          paid: resolved || kept,
          ...(check.error === undefined ? {} : { error: check.error }),
        };
      }
    }
    if (unusable !== undefined) {
      return this.afterUnusable(input, batch, unusable, records);
    }
    if (answered !== undefined) {
      if (batch.length > 1) {
        // Every string dropped: halved down to single strings, so the rule below applies (F2).
        return this.inHalves(input, batch, records);
      }
      // A single string dropped: an outage can answer that way, so a canary decides (`setAside`).
      return this.afterUnusable(input, batch, new AnswerDroppedError(), records);
    }
    if (cut === undefined || batch.length > 1) {
      return this.inHalves(input, batch, records);
    }
    if (input.canary !== undefined) {
      // A cut canary is no evidence and is not retried at TRANSLATE_MAX_TOKENS: `withCanary` asks
      // one more canary instead, so a failure still costs 3 calls at most. Nothing is kept of it:
      // a later run asks it as any missing string, with its retry.
      return { ...records, stopped: false, paid: false };
    }
    if ((call.request?.maxTokens ?? 0) < TRANSLATE_MAX_TOKENS) {
      // Below TRANSLATE_MAX_TOKENS, so not a retry yet (a retry is asked at it). A retry that does
      // not fit stops the run as any call does (its `unfit` carried up). An unusable, dropped or
      // still cut retry is judged as the string asked alone (`afterUnusable`).
      const retried = await this.translateBatch({ ...input, batch, retryOf: cut });
      absorb(records, retried);
      return { ...retried, ...records };
    }
    // Still cut at TRANSLATE_MAX_TOKENS: an outage can answer that way, so a canary decides.
    return this.afterUnusable(input, batch, cut, records);
  }

  /**
   * A call that came back unusable: not the JSON asked for or a refusal
   * (`TranslationUnusableError`), a single string dropped (`AnswerDroppedError`), or a single
   * string still cut at TRANSLATE_MAX_TOKENS or whose retry is above the run's whole cap
   * (`TranslationCutError`). That is the model's own answer to these strings, or a provider or
   * model failure: one run cannot tell them apart from what it sees, so the call is judged by
   * evidence that comes after it: the evidence so far (`usableSeen`) is cleared, since the provider
   * may have failed since, and the canary is asked (`withCanary`). When this call was itself a
   * canary, its answer goes back to `withCanary` (`unusable`), which decides. A failure that starts
   * part way through a batch so costs about 3 calls at most and strikes or keeps nothing, and a
   * string is kept only across runs (`setAside`).
   */
  private async afterUnusable(
    input: BatchInput,
    batch: readonly TranslationSource[],
    error: Error,
    records: Records,
  ): Promise<BatchOutcome> {
    input.run.usableSeen = false;
    if (input.canary !== undefined) {
      return { ...records, stopped: false, paid: false, unusable: error };
    }
    return this.withCanary(input, batch, error, records);
  }

  /**
   * The gate for a keep that depends on the model failing (5.8): a string whose own answer, asked
   * alone, failed (`error`: unusable, dropped, or cut), with evidence the model works from a
   * canary answered after that failure in this top-level batch (`withCanary`). It is kept in its
   * source language, logged and paid progress, only when a failed answer of its own struck it at
   * least STRIKE_SPACING_SECS ago (`failedLongAgo`); otherwise it gets a strike its own failure
   * made (written by `run`), a strike of the progress rule so made one and moved to now, and waits
   * STRIKE_SPACING_SECS. Without such evidence nothing is kept: the run fails (`withCanary`) or a
   * strike shows no failure (`holdBack`). A one-off bad answer, a failure that starts part way
   * through a batch, or one blip after a strike of the progress rule so never keeps a string. An
   * answer that changed a number is judged by `numberChanged`; a never-sent string is kept
   * without a model.
   */
  private setAside(
    input: BatchInput,
    source: TranslationSource,
    error: Error,
    records: Records,
  ): BatchOutcome {
    // Struck or kept, it is not asked again by this top-level batch, as a canary or in a half.
    input.run.resolved.add(source.id);
    const failure = failureOf(error);
    if (failedLongAgo(input.run.strikes.get(source.id), this.now())) {
      this.log(
        `translation ${input.attempt.jobId}: a string whose answer ${failure}, at least 20 hours after an answer of its own failed, is kept in its source language`,
      );
      keepSource([source], source.id, records);
      return { ...records, stopped: false, paid: true };
    }
    this.log(
      `translation ${input.attempt.jobId}: a string whose answer ${failure} is asked again in 20 hours`,
    );
    records.struck.add(source.id);
    return { ...records, stopped: false, paid: false };
  }

  /**
   * Strings whose answer lost or invented a number (7): the answer parsed, but it is evidence for
   * no other string and no witness. Each is judged by the strike spacing (5.8) and by evidence
   * that numbers survive for other strings (F1): one a failed answer of its own struck at least
   * STRIKE_SPACING_SECS ago (`failedLongAgo`) keeps its source text, recorded as its own
   * translation and logged, so it is never asked (and paid for) again, only when the canary
   * `checkNumbers` asked right after its call, which holds a placeholder, came back translated
   * with its numbers intact (`numbersSeen`); without that its strike is renewed (`refreshStrike`,
   * its `failedAlone` flag kept), so a model that mangles every number, however long, keeps
   * nothing, and a check the cap or the budget refused renews it too, so it waits 20 hours rather
   * than being paid for on every run. Not when `judged` is false (the check canary threw, F7): that
   * judged nothing, so the strike is left as it was. A lease lost during the check judges nothing
   * (keeps nothing, renews nothing), so `askBatch` never calls this then: in production a lost
   * lease never matches the fence again (a claim bumps the attempt; a finish, a sweep or a delete
   * ends the row), so that check is belt-and-braces, keeping the logs honest, under a stubbed renew
   * too. Any other gets a strike its own failure
   * made (written by `run`; a progress rule strike is so made one and moved to now) and waits
   * STRIKE_SPACING_SECS. A one-off mangled answer so never keeps a string. Either way it is not
   * asked again by this top-level batch. True when a string was kept: paid progress.
   */
  private async numberChanged(
    input: BatchInput,
    changed: readonly TranslationSource[],
    records: Records,
    judged: boolean,
  ): Promise<boolean> {
    let kept = false;
    const now = this.now();
    for (const source of changed) {
      input.run.resolved.add(source.id);
      if (!failedLongAgo(input.run.strikes.get(source.id), now)) {
        this.log(
          `translation ${input.attempt.jobId}: a string whose answer changed a number is asked again in 20 hours`,
        );
        records.struck.add(source.id);
      } else if (input.run.numbersSeen) {
        this.log(
          `translation ${input.attempt.jobId}: a string whose answer changed a number, at least 20 hours after an answer of its own failed, is kept in its source language`,
        );
        keepSource([source], source.id, records);
        kept = true;
      } else if (
        judged &&
        (await this.deps.translations.refreshStrike(input.job, this.deps.holder, source.id, now))
      ) {
        // Its own failed answer's strike, moved to now: it waits 20 hours more, never kept.
        this.log(
          `translation ${input.attempt.jobId}: ${source.id} strike renewed: ${NUMBERS_UNSEEN_LOG}`,
        );
        input.run.renewed = true;
      }
    }
    return kept;
  }

  /**
   * The evidence `numberChanged` needs before it keeps a string (F1): when a string of `changed`
   * could be kept (`failedLongAgo`), one canary holding a placeholder is asked (`canaryFor` with
   * `numbered`): the longest probe that fits, else a fresh or struck missing string by the seed.
   * Such a string is struck, so it is asked alone (`runBatch`): nothing of its top-level batch came
   * before it. Only a canary holding a placeholder can show numbers come back intact, so none is
   * asked when no candidate holds one: a store whose other texts hold no number never keeps a
   * string this way, its strike renewed every 20 hours at one call, until the merchant types its
   * translation. A canary call asks none (its strings are judged by its own answer alone). A fresh
   * canary translated intact is kept as any translation (and makes the keep paid progress); a
   * canary that stopped (the cap, the budget, the lease) stops the run, and one that threw returns
   * its error after what was recorded (F3). Only a throw judges nothing (F7); a
   * canary the cap or the budget refused leaves the string with no evidence, so its strike is
   * renewed.
   */
  private async checkNumbers(
    input: BatchInput,
    batch: readonly TranslationSource[],
    changed: readonly TranslationSource[],
    records: Records,
  ): Promise<NumbersCheck> {
    const now = this.now();
    if (
      input.canary !== undefined ||
      !changed.some((source) => failedLongAgo(input.run.strikes.get(source.id), now))
    ) {
      return { stopped: false };
    }
    // The string judged is asked alone, so `canaryTiers` leaves it out of every pool.
    const canary = await this.canaryFor(input, batch, new Set(), true);
    if (canary === undefined) {
      return { stopped: false };
    }
    try {
      return { stopped: (await this.askCanary(input, canary, records)).stopped };
    } catch (error) {
      return { stopped: true, error };
    }
  }

  /**
   * An unusable answer (`afterUnusable`): the canary (`canaryFor`) is asked alone. Whichever tier
   * it came from, a canary that brings no evidence (unusable, dropped, or cut: a cut canary is not
   * retried at TRANSLATE_MAX_TOKENS) is followed by exactly one more canary, picked without it
   * (the next probe, else a fresh string, else one struck earlier), so no single string, a probe
   * the provider now refuses or the longest one cut, fails the run on its own. A provider or model
   * failure so costs 3 calls at most once it shows, wherever in the run it starts: the unusable
   * one and two canaries. When the second canary answers, only a fresh canary that came back
   * unusable or dropped is judged as any string asked alone (`setAside`: struck, it has no strike
   * yet); a witness or a probe keeps its stored translation and is not struck, and a canary struck
   * earlier waits for a later run. When neither canary answers, or there is no second, the run
   * fails, keeping nothing (what was recorded, and paid for, so far is stored), and, whatever the
   * canaries were, the first string of `batch` is held back (`holdBack`, a strike that shows no
   * failure of it, F2), which may not be the one that failed: the next run asks the others, and
   * each such string costs about 3 calls (4 for a cut one) at most every 20 hours. A known-good
   * canary that fails may point at the provider, but a hold-back is never a keep: an outage so
   * keeps nothing and holds back one string a run. When there is no canary at all, the run fails
   * and holds the first string back the same way, so a lone failing string costs one try every 20
   * hours, not every run. A canary or a half that throws returns what was recorded so far with its
   * error (F3), so the run stores what it paid for and then fails. A
   * canary that answers is the evidence: the batch is asked in halves (the canaries left out), or
   * the single string asked is judged (`setAside`). A canary that does not fit, or a lease
   * lost during it, stops the run (`canaryStopped`): refused by the cap or the store's budget, the
   * progress rule strikes the first string of `batch` (or renews its strike), never keeping it;
   * that string may be the canary itself, since a fresh canary is picked from every missing string.
   */
  private async withCanary(
    input: BatchInput,
    batch: readonly TranslationSource[],
    error: Error,
    records: Records,
  ): Promise<BatchOutcome> {
    const canary = await this.canaryFor(input, batch);
    if (canary === undefined) {
      // Nothing to check it against: the run fails, still storing what was recorded for free,
      // and the string waits 20 hours with a strike that shows no failure of it.
      this.log(`translation ${input.attempt.jobId}: ${NO_USABLE_LOG}`);
      const [first] = batch;
      if (first !== undefined) {
        await this.holdBack(input.job, input.lease, first, input.run.strikes, UNCHECKED_LOG);
      }
      return { ...records, stopped: true, paid: false, error };
    }
    const asked = new Set([canary.source.id]);
    let paid = false;
    try {
      const first = await this.askCanary(input, canary, records);
      paid = first.paid;
      if (first.stopped) {
        return canaryStopped(first, batch, records, paid);
      }
      let failedFresh: { source: TranslationSource; error: Error } | undefined;
      if (!input.run.usableSeen) {
        const second = await this.canaryFor(input, batch, asked);
        if (second !== undefined) {
          asked.add(second.source.id);
          const again = await this.askCanary(input, second, records);
          paid = paid || again.paid;
          if (again.stopped) {
            return canaryStopped(again, batch, records, paid);
          }
          if (first.unusable !== undefined && canary.tier === 'fresh') {
            failedFresh = { source: canary.source, error: first.unusable };
          }
        }
      }
      if (!input.run.usableSeen) {
        this.log(`translation ${input.attempt.jobId}: ${NO_USABLE_LOG}`);
        const [stalled] = batch;
        if (stalled !== undefined) {
          // Whatever the canaries were (F2): the first string of the failing call, which may not
          // be the bad one, is held back, never kept, so the next run asks the others instead of
          // paying the same calls again, and a string no check can answer for costs one try every
          // 20 hours.
          await this.holdBack(input.job, input.lease, stalled, input.run.strikes, UNCHECKED_LOG);
        }
        return { ...records, stopped: true, paid, error };
      }
      if (failedFresh !== undefined) {
        // A fresh canary has no strike: it is struck, no record.
        this.setAside(input, failedFresh.source, failedFresh.error, records);
      }
      const [only] = batch;
      if (batch.length === 1 && only !== undefined) {
        const judged = this.setAside(input, only, error, records);
        return { ...judged, paid: paid || judged.paid };
      }
      const rest = batch.filter((source) => !asked.has(source.id));
      const after = await this.inHalves(input, rest, records);
      return { ...after, paid: paid || after.paid };
    } catch (thrown) {
      // A canary that threw (F3): what this batch recorded, and paid for, so far is still stored
      // before the job fails, as `inHalves` does for a half.
      return { ...records, stopped: true, paid, error: thrown };
    }
  }

  /** Ask `canary` alone, adding what it brings to `records`. */
  private async askCanary(
    input: BatchInput,
    canary: Canary,
    records: Records,
  ): Promise<BatchOutcome> {
    const asked = await this.translateBatch({
      ...input,
      batch: [canary.source],
      retryOf: undefined,
      canary: canary.tier === 'witness' || canary.tier === 'probe' ? 'probe' : 'missing',
    });
    absorb(records, asked);
    return asked;
  }

  /**
   * The canary (5.8), from the first tier with one that fits what is left of the run's cap:
   * 'witness', once a string of this top-level batch resolved, its witness (the longest resolved
   * so far, F7) asked again as a probe, so a cascade of bad strings never picks a bad canary;
   * 'probe', a string this language already has a machine translation of (current hashes, not a
   * kept source text, never another language's), asked as evidence only, its answer not stored: a
   * known-good string is better evidence than an unknown missing one; the longest that fits as
   * sent (the first of equals), since the longest best shows long inputs work, shorter ones when
   * it does not fit; 'fresh', a missing string of the run with no strike, from all of them, not
   * only the failing batch's (F2: a batch of bad strings is not its only source of evidence);
   * 'struck', a missing string struck at least STRIKE_SPACING_SECS ago. The fresh and struck ones
   * are picked from the run's seed (`pickCanary`) among those that fit. Never a string this batch
   * resolved or struck (but the witness), the single string just asked alone (that would be a
   * second ask), one of `except` (the canaries already asked), or one whose estimate alone is
   * above the run's whole cap (it could never be asked). When none fits, the cheapest is returned:
   * its call stops the run at the cap. None at all (a lone missing string in a language with
   * nothing translated): the run fails. The room kept for it beforehand is the cheapest one's
   * (`canaryRoom`), so a call is never unfit for want of a canary room some canary had.
   * `numbered` (`checkNumbers`): only candidates holding a placeholder, in the same tier order (so
   * the longest such probe before any fresh one), and none rather than the cheapest when none fits,
   * since only a canary that can be asked can show numbers come back intact.
   */
  private async canaryFor(
    input: BatchInput,
    batch: readonly TranslationSource[],
    except: ReadonlySet<string> = new Set(),
    numbered = false,
  ): Promise<Canary | undefined> {
    const all = await this.canaryTiers(input, batch, except);
    const tiers = numbered
      ? all.map(({ tier, pool }) => ({
          tier,
          pool: pool.filter((source) => holdsPlaceholder(source.text)),
        }))
      : all;
    const capLeft = new Decimal(this.deps.model.maxUsd).minus(input.spending.spent);
    const fits = (source: TranslationSource) =>
      this.aloneEstimate(input, source).lessThanOrEqualTo(capLeft);
    for (const { tier, pool } of tiers) {
      const fitting = pool.filter(fits);
      // The witness and the probes are tried longest first; the others are picked by the seed.
      const source =
        tier === 'fresh' || tier === 'struck' ? this.picked(input, fitting) : fitting[0];
      if (source !== undefined) {
        return this.canaryOf(input, source, tier);
      }
    }
    if (numbered) {
      return undefined;
    }
    // None fits what is left of the cap: the cheapest is asked, and its call stops the run.
    return this.cheapest(input, tiers);
  }

  /**
   * The room kept beside a call before any evidence (F3): the estimate of the cheapest canary
   * `canaryFor` could pick after it, so a call is unfit for want of canary room only when not
   * even that one fits beside it; none without a canary.
   */
  private async canaryRoom(
    input: BatchInput,
    batch: readonly TranslationSource[],
  ): Promise<Decimal | undefined> {
    return this.cheapest(input, await this.canaryTiers(input, batch, new Set()))?.estimate;
  }

  /**
   * The cheapest canary of `tiers`, a linear pass; none of none. Which of equals is unobservable:
   * the room is its estimate, and the one asked when none fits is refused by the cap unsent.
   */
  private cheapest(input: BatchInput, tiers: readonly TierPool[]): Canary | undefined {
    let best: Canary | undefined;
    for (const { tier, pool } of tiers) {
      for (const source of pool) {
        const estimate = this.aloneEstimate(input, source);
        if (best === undefined || estimate.lessThan(best.estimate)) {
          best = { source, tier, estimate };
        }
      }
    }
    return best;
  }

  /**
   * The canary candidates (`canaryFor`), by tier in the order they are tried: the witness; the
   * probes, longest first as sent (the first of equals); the fresh strings; the struck ones.
   */
  private async canaryTiers(
    input: BatchInput,
    batch: readonly TranslationSource[],
    except: ReadonlySet<string>,
  ): Promise<TierPool[]> {
    const { run } = input;
    const tiers: TierPool[] = [];
    if (run.witness !== undefined && !except.has(run.witness.id)) {
      tiers.push({ tier: 'witness', pool: [run.witness] });
    }
    const candidate = (source: TranslationSource) =>
      !except.has(source.id) && !run.resolved.has(source.id);
    const probes = (await this.probesOf(input)).filter(candidate);
    const alone = batch.length === 1 ? batch[0]?.id : undefined;
    // The pool holds no string above the run's whole cap (`withinCap`).
    const open = run.pool.filter((source) => source.id !== alone && candidate(source));
    tiers.push(
      { tier: 'probe', pool: probes },
      { tier: 'fresh', pool: open.filter((source) => !run.strikes.has(source.id)) },
      { tier: 'struck', pool: open.filter((source) => run.strikes.has(source.id)) },
    );
    return tiers;
  }

  /** The language's machine translations, read once a run and again after the run wrote (5.8). */
  private async machineOf(input: BatchInput): Promise<ReadonlySet<string>> {
    const { run, job } = input;
    if (run.cache.machine === undefined) {
      run.cache.machine = await this.deps.translations.machineTranslated(job.owner, job.lang);
    }
    return run.cache.machine;
  }

  /**
   * The probes (`canaryFor`): the catalog's strings this language has a machine translation of,
   * none above the run's whole cap, longest first as sent (the first of equals). Sorted once a run,
   * and again after the run wrote or the catalog changed, each string's length worked out once a
   * sort, not in its comparator.
   */
  private async probesOf(input: BatchInput): Promise<readonly TranslationSource[]> {
    const { run } = input;
    if (run.cache.probes === undefined) {
      const machine = await this.machineOf(input);
      // A never-sent string is always kept, never a machine translation: no probe.
      run.cache.probes = [...run.strings]
        .filter(([hash]) => machine.has(hash))
        .map(([hash, text]) => ({ id: hash, text }))
        .filter((source) => this.belowCap(input, source))
        .map((source) => ({ source, length: sentLength(source.text) }))
        .sort((left, right) => right.length - left.length)
        .map(({ source }) => source);
    }
    return run.cache.probes;
  }

  /** A canary above the run's whole cap could never be asked: no room is kept for it. */
  private belowCap(input: BatchInput, source: TranslationSource): boolean {
    return this.aloneEstimate(input, source).lessThanOrEqualTo(this.deps.model.maxUsd);
  }

  /**
   * The strings of `missing` the run may ask (5.8): a string whose call asked alone is above the
   * run's whole cap can never be asked, so it is skipped, never sent, stored or struck, and costs
   * nothing; a run under a higher ASKR_TRANSLATION_MAX_USD translates it. Each is logged once a run
   * (`skipped`). A never-sent string costs nothing: it is always asked (kept for free).
   */
  private withinCap(
    job: ClaimedTranslation,
    from: string,
    missing: readonly (readonly [string, string])[],
    cache: RunCache,
    skipped: Set<string>,
  ): (readonly [string, string])[] {
    const { maxUsd } = this.deps.model;
    const open: (readonly [string, string])[] = [];
    for (const entry of missing) {
      const [hash, text] = entry;
      const estimate = this.estimateAlone(cache, from, job, { id: hash, text });
      if (estimate.lessThanOrEqualTo(maxUsd)) {
        open.push(entry);
      } else if (!skipped.has(hash)) {
        skipped.add(hash);
        this.log(
          `translation ${job.id}: a string estimated at ${estimate} is above the run's cap ${maxUsd}, not asked until the cap is raised`,
        );
      }
    }
    return open;
  }

  /** What `source` asked alone can cost at most, worked out once a run. */
  private aloneEstimate(input: BatchInput, source: TranslationSource): Decimal {
    return this.estimateAlone(input.run.cache, input.from, input.job, source);
  }

  private estimateAlone(
    cache: RunCache,
    from: string,
    job: ClaimedTranslation,
    source: TranslationSource,
  ): Decimal {
    const { estimates } = cache;
    const known = estimates.get(source.id);
    if (known !== undefined) {
      return known;
    }
    const { estimate } = buildTranslationCall({
      price: this.deps.model.price,
      sources: [source],
      from,
      to: job.lang,
    });
    estimates.set(source.id, estimate);
    return estimate;
  }

  /** One string of `pool` by the run's seed (`pickCanary`); none of an empty pool. */
  private picked(
    input: BatchInput,
    pool: readonly TranslationSource[],
  ): TranslationSource | undefined {
    if (pool.length === 0) {
      return undefined;
    }
    const index = this.pickCanary(
      input.run.seed,
      pool.map((source) => source.text),
    );
    return pool[index % pool.length];
  }

  /** `source` as the canary of `tier`, with its call's estimate. */
  private canaryOf(input: BatchInput, source: TranslationSource, tier: CanaryTier): Canary {
    return { source, tier, estimate: this.aloneEstimate(input, source) };
  }

  /**
   * Ask a batch again in two halves, one after the other, adding what each brings to `records`;
   * stops at the first half that stops (its error, if any, carried after what came back). `paid`
   * when either half brought paid progress.
   */
  private async inHalves(
    input: BatchInput,
    batch: readonly TranslationSource[],
    records: Records,
  ): Promise<BatchOutcome> {
    const middle = Math.ceil(batch.length / 2);
    let paid = false;
    for (const half of [batch.slice(0, middle), batch.slice(middle)]) {
      let part: BatchOutcome;
      try {
        part = await this.translateBatch({ ...input, batch: half });
      } catch (error) {
        // The halves already answered were paid for: they are still stored before the job fails.
        return { ...records, stopped: true, paid, error };
      }
      paid = paid || part.paid;
      absorb(records, part);
      if (part.stopped) {
        // The half's `unfit` and `stalled` (the call it stopped at) and its error are carried up.
        return { ...part, ...records, stopped: true, paid };
      }
    }
    return { ...records, stopped: false, paid };
  }
}

interface BatchInput {
  job: ClaimedTranslation;
  attempt: JobAttempt;
  batch: readonly TranslationSource[];
  from: string;
  spending: { spent: Decimal };
  lease: { lost: () => boolean };
  /** A single string cut once (this cut), asked again at TRANSLATE_MAX_TOKENS (F2). */
  retryOf?: TranslationCutError | undefined;
  /**
   * This call is the canary (`withCanary`): 'missing', a string the run translates; 'probe', one
   * already translated (or this batch's witness), asked as evidence only.
   */
  canary?: 'missing' | 'probe';
  run: RunState;
}

/** What a run knows during one top-level batch (5.8). */
interface RunState {
  /** The job id and the run's start time: picks the canary (`pickCanary`). */
  seed: string;
  /**
   * An answer of this top-level batch resolved a string since its last unusable answer: the model
   * and the provider work.
   */
  usableSeen: boolean;
  /**
   * The last model call (`askBatch`) translated a string (a probe's answer included), set by every
   * call that reached the model. `numberChanged` reads it right after its call and that call's
   * `checkNumbers` canary, so the only number evidence that counts (F1) is that canary, which
   * always holds a placeholder, translated with its numbers intact, or else the call itself. The
   * call itself never counts in practice: a string that can be kept was struck, so it is asked
   * alone (`runBatch`), and its own answer changed its number. A canary refused before its call
   * leaves the call's value.
   */
  numbersSeen: boolean;
  /** `numberChanged` renewed a strike: progress, so the run loop goes on (`run`). */
  renewed: boolean;
  /**
   * The longest string (as sent) an answer of this top-level batch resolved, the first of
   * equals: the probe of later canaries (F7).
   */
  witness?: TranslationSource;
  /** What this top-level batch resolved so far: never a canary, never asked again. */
  resolved: Set<string>;
  /** The language's strikes when the batch started, by hash. */
  strikes: ReadonlyMap<string, Strike>;
  /** The run's sendable missing strings not struck recently: the fresh and struck canaries. */
  pool: readonly TranslationSource[];
  /** The catalog's strings by hash: the probes are picked from those already translated. */
  strings: ReadonlyMap<string, string>;
  /** What the run looked up or worked out for its canaries. */
  cache: RunCache;
}

/** A run's canary lookups (5.8). */
interface RunCache {
  /** The catalog the probes were sorted from: another one clears `probes`. */
  catalog: StoreCatalog | undefined;
  /** The language's machine translations (`machineOf`), cleared when the run writes. */
  machine: ReadonlySet<string> | undefined;
  /** The probes, longest first (`probesOf`), cleared with `machine` and when `catalog` changes. */
  probes: readonly TranslationSource[] | undefined;
  /** Each canary candidate's call estimate asked alone, by hash (`aloneEstimate`). */
  estimates: Map<string, Decimal>;
}

/** What `checkNumbers` brought: whether its canary stopped the run, and its throw. */
interface NumbersCheck {
  stopped: boolean;
  error?: unknown;
}

/** Where a canary comes from (`canaryFor`), in the order its tiers are tried. */
type CanaryTier = 'witness' | 'probe' | 'fresh' | 'struck';

/** The candidates of one canary tier (`canaryTiers`). */
interface TierPool {
  tier: CanaryTier;
  pool: readonly TranslationSource[];
}

/** The canary picked (`canaryFor`), its tier and its call's estimate. */
interface Canary {
  source: TranslationSource;
  tier: CanaryTier;
  estimate: Decimal;
}

/**
 * Why a call did not fit: `cap`, the run's own cap (none left, or the call's estimate above what is
 * left of it); `budget`, the store's job budget refused its reservation.
 */
type UnfitReason = 'cap' | 'budget';

/** What a batch brought: translations, kept source texts, and strikes. */
interface Records {
  texts: Map<string, string>;
  /** The strings recorded in their source language (7). */
  kept: Set<string>;
  /**
   * The strings struck by a failed answer of their own (5.8): unusable, dropped or cut alone with
   * evidence after it (`setAside`), or an answer that changed a number (`numberChanged`). Written
   * as `failedAlone` strikes.
   */
  struck: Set<string>;
}

interface BatchOutcome extends Records {
  stopped: boolean;
  /**
   * A paid call brought progress (the progress rule, 5.8): a translation, or a string kept in its
   * source language because its answer changed a number again with other strings' numbers seen
   * intact (`numberChanged`), or because it failed alone again with evidence after it
   * (`setAside`), each at least 20 hours after a failed answer of its own. Never-sent strings are
   * recorded for free, and a strike is no record: they do not count.
   */
  paid: boolean;
  /**
   * Stopped because a call did not fit (never on a lost lease or a failed renewal): a single
   * string's, a full-answer retry's, or a batch's once no cap is left.
   */
  unfit?: UnfitReason;
  /**
   * With `unfit`, the first sendable string of the call the run stopped at: the single string (or
   * its retry) that did not fit what is left of the cap, the first string of a batch found with no
   * cap left before halving reached a single string, or the first string of a call whose canary
   * the cap or the store's budget refused (`canaryStopped`). Also a full-answer retry the store's
   * budget refused, after its cut call was paid. Never set for a single string the budget refused
   * before any call of its own (it cost nothing). The progress rule strikes it or renews its strike and never
   * keeps it (`holdBack`).
   */
  stalled?: TranslationSource;
  /** A later half's call failed after earlier halves answered: stored first, then the job fails. */
  error?: unknown;
  /** A canary call came back unusable or dropped: `withCanary` decides what follows. */
  unusable?: Error;
}

/**
 * A canary call that stopped the run (`withCanary`). One its cap or the store's budget refused
 * (`unfit`) stops the run with the first string of `batch`, the call that needed the canary, as
 * `stalled`, so the progress rule applies (`holdBack`): without it, a run whose canary no longer
 * fits what is left, or whose canary the budget refuses after the paid call, would pay for the
 * same failing calls on every run and store nothing (the
 * second canary, which no room is kept for, evidence from a probe, which stores nothing, or a call
 * billed above its estimate). The string judged is that call's first, since the call's own answer
 * was the unusable one: it may also be the canary (a fresh canary is picked from every missing
 * string, the call's first one included), and in a batch it may not be the bad one. It is struck,
 * or its strike renewed, and never kept (no keep without evidence), since a provider or model
 * failure can get here: before any evidence, room is kept for the first canary, so under a failure
 * it is asked and comes back unusable, and the second canary is asked too and fails the run,
 * keeping nothing, unless the run's cap can no longer hold it (or a probe vouched for the call, so
 * no room was kept). One run cannot tell that from a bad string, so the string waits until a run
 * can check its answer (`setAside`). A lease lost during the canary judges nothing: another
 * holder runs the job.
 */
function canaryStopped(
  canary: BatchOutcome,
  batch: readonly TranslationSource[],
  records: Records,
  paid: boolean,
): BatchOutcome {
  const [stalled] = batch;
  if (canary.unfit !== undefined && stalled !== undefined) {
    return { ...records, stopped: true, paid, unfit: canary.unfit, stalled };
  }
  return { ...records, stopped: true, paid };
}

/** Struck less than STRIKE_SPACING_SECS before `now` (5.8): not asked yet. */
function struckRecently(strike: Strike | undefined, now: number): boolean {
  return strike !== undefined && now - strike.at < STRIKE_SPACING_SECS;
}

/**
 * Struck by a failed answer of its own at least STRIKE_SPACING_SECS before `now` (5.8): a string
 * whose own answer fails again is kept. A strike of the progress rule or of a run with nothing to
 * check the string against shows no failure of it, so it never counts.
 */
function failedLongAgo(strike: Strike | undefined, now: number): boolean {
  return strike !== undefined && strike.failedAlone && now - strike.at >= STRIKE_SPACING_SECS;
}

/** A string that holds a number, sent as a placeholder (canary pools hold no never-sent one). */
function holdsPlaceholder(text: string): boolean {
  return maskNumbers(text, 0).numbers.length > 0;
}

/** A string's length as sent, numbers masked as placeholders. */
function sentLength(text: string): number {
  return maskNumbers(text, 0).text.length;
}

/** The longest of `sources` as sent, the first of equals; none of none (F7). */
function longest(sources: readonly TranslationSource[]): TranslationSource | undefined {
  let best: TranslationSource | undefined;
  for (const source of sources) {
    if (best === undefined || sentLength(source.text) > sentLength(best.text)) {
      best = source;
    }
  }
  return best;
}

/** A single string the answer left out (F2): judged as an unusable answer (`afterUnusable`). */
class AnswerDroppedError extends Error {
  constructor() {
    super('the answer left out the string asked');
    this.name = 'AnswerDroppedError';
  }
}

/** How a string's own answer failed, as `setAside` logs it. */
function failureOf(error: Error): string {
  if (error instanceof TranslationCutError) {
    return 'was cut at its answer cap';
  }
  if (error instanceof AnswerDroppedError) {
    return 'left it out';
  }
  return 'was not in the form asked for';
}

function emptyRecords(): Records {
  return { texts: new Map(), kept: new Set(), struck: new Set() };
}

/** Add what `part` brought to `records`. */
function absorb(records: Records, part: Records): void {
  for (const [hash, text] of part.texts) {
    records.texts.set(hash, text);
  }
  for (const hash of part.kept) {
    records.kept.add(hash);
  }
  for (const hash of part.struck) {
    records.struck.add(hash);
  }
}

/** Record a batch string as its own translation, kept in the source language (7). */
function keepSource(batch: readonly TranslationSource[], hash: string, records: Records): void {
  const source = batch.find((entry) => entry.id === hash);
  if (source !== undefined) {
    records.texts.set(hash, source.text);
    records.kept.add(hash);
  }
}

/**
 * The run's next batch (5.8): its open strings with no strike first (`nextBatch`); once none is
 * left, one string struck at least STRIKE_SPACING_SECS ago, alone (`open` holds no string struck
 * more recently). A struck string so never shares a call, and the cascade that struck it, with
 * the strings after it: each is one call of its own (plus the room of its canary), judged on its
 * own answer.
 */
export function runBatch(
  open: readonly (readonly [string, string])[],
  strikes: ReadonlyMap<string, Strike>,
): TranslationSource[] {
  const fresh = open.filter(([hash]) => !strikes.has(hash));
  if (fresh.length > 0) {
    return nextBatch(fresh);
  }
  const [first] = open;
  return first === undefined ? [] : [{ id: first[0], text: first[1] }];
}

/**
 * The next call's strings: at most STRINGS_PER_CALL and CHARS_PER_CALL as sent (the first one
 * always), placeholders numbered across the batch as translateStrings numbers them. A string
 * never sent (number-heavy, holding a placeholder bracket, or masking to numbers glued across an
 * invisible character) counts nothing.
 */
export function nextBatch(missing: readonly (readonly [string, string])[]): TranslationSource[] {
  const batch: TranslationSource[] = [];
  let chars = 0;
  let placeholders = 0;
  for (const [hash, text] of missing) {
    const masked = neverSent(text) ? undefined : maskNumbers(text, placeholders);
    const sent =
      masked === undefined
        ? 0
        : masked.text.length + masked.numbers.length * PLACEHOLDER_CHARS + STRING_CHARS;
    if (batch.length >= STRINGS_PER_CALL || (batch.length > 0 && chars + sent > CHARS_PER_CALL)) {
      break;
    }
    batch.push({ id: hash, text });
    chars += sent;
    placeholders += masked?.numbers.length ?? 0;
  }
  return batch;
}
