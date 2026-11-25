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
   * Which string of an unusable batch is asked alone first (the canary, 5.8): an index from the
   * run's seed (its job id and start time) and the batch's size, taken modulo the size;
   * `canaryIndex` by default (tests: deterministic).
   */
  canaryIndex?: (seed: string, size: number) => number;
}

/**
 * The canary's index (5.8): pseudo-random from the run's seed, so successive runs (another start
 * time) pick different strings of the same batch and a bad string can never block it forever.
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
  private readonly canaryIndex: (seed: string, size: number) => number;

  constructor(private readonly deps: TranslationRunnerDeps) {
    this.now = deps.now ?? (() => Math.floor(Date.now() / 1000));
    this.log = deps.log ?? (() => undefined);
    this.canaryIndex = deps.canaryIndex ?? canaryIndex;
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
    const state: RunState = { usableSeen: false, seed: `${job.id}:${this.now()}` };
    try {
      for (;;) {
        const catalog = this.deps.catalogFor(job.owner);
        const languages = await this.deps.languagesFor(job.owner);
        if (catalog === undefined || !languages.includes(job.lang)) {
          break;
        }
        const have = await this.deps.translations.translated(job.owner, job.lang);
        const missing = [...catalogStrings(catalog)].filter(([hash]) => !have.has(hash));
        if (missing.length === 0) {
          break;
        }
        const batch = nextBatch(missing);
        const outcome = await this.translateBatch({
          job,
          attempt,
          batch,
          from: catalog.config.language,
          spending,
          lease,
          run: state,
        });
        const wrote =
          !lease.lost() &&
          outcome.texts.size > 0 &&
          (await this.deps.translations.put(job, holder, outcome.texts, this.now(), outcome.kept));
        // Only what a paid call brought counts (`paid`): records made for free (a never-sent
        // string, one above the whole cap) leave the cut cascade that stopped the run unresolved.
        progressed = progressed || (wrote && outcome.paid);
        if (!wrote || outcome.stopped) {
          // Nothing usable came back, the run hit its cap or budget, or the lease was lost: the
          // next run tries again, unless this run made no paid progress at its cap.
          if (!progressed && outcome.unfit === 'cap' && outcome.stalled !== undefined) {
            await this.keepStalled(job, outcome.stalled);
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

  /**
   * The progress rule (5.8): a run that started at spend 0, made no paid progress and stopped at
   * its cap (`unfit` 'cap') records the first sendable string of the call it stopped at in its
   * source language, logged. Paid progress is what a paid call brought: a translation, or a
   * string kept in its source language because its answer changed a number, was still cut at
   * TRANSLATE_MAX_TOKENS, was dropped (F2), or came back unusable alone twice in a run that had a
   * usable answer (F3), and a string whose full-answer retry is above the run's whole cap (its cut call was paid). Records
   * made for free do not count: a never-sent string, and one whose first call's estimate is above
   * the run's whole cap. Every run so makes progress, and what one string can cost is bounded by
   * one fresh run's cap: without it, the same cut cascade would be paid for on every run. The
   * string kept is the one the run stopped at, which may not be the one the model cut: when the
   * cap runs out part way through a cascade, the first string of the call that no longer fits is
   * kept, though another string of the batch may be what made its answers too long. That is
   * accepted: it costs one string its translation, never more money. A run stopped by the store's
   * budget (`unfit` 'budget') keeps nothing: a refused reservation costs nothing, and the string
   * waits until the budget has room.
   */
  private async keepStalled(job: ClaimedTranslation, stalled: TranslationSource): Promise<void> {
    const wrote = await this.deps.translations.put(
      job,
      this.deps.holder,
      new Map([[stalled.id, stalled.text]]),
      this.now(),
      new Set([stalled.id]),
    );
    if (wrote) {
      this.log(
        `translation ${job.id}: ${stalled.id} kept in its source language: a fresh run could not translate it within its cap`,
      );
    }
  }

  /**
   * One call for a batch, reserving its full estimate (what it can cost at most) and charged its
   * price, in full even above that estimate (only a real estimator miss, logged). A batch whose
   * estimate does not fit what is left of the run's cap or the store's job budget is asked in
   * halves; a single string that does not fit what is left stops the run (`stopped`, `unfit` with
   * its reason, `stalled`) and waits for a later one (the progress rule in `keepStalled` decides
   * whether it keeps its source text), but one whose estimate is above the run's whole cap (it
   * never fits) keeps its source text, logged. An answer cut at its token cap (F2) is asked again
   * in halves within the run; a single string cut is asked once more at TRANSLATE_MAX_TOKENS under
   * its own reservation (a script a tokenizer reads byte by byte can need more than its
   * per-character room): a retry that does not fit stops the run as any call does, and one still
   * cut keeps its source text, logged, so it is not asked (and paid for) again. A string never sent
   * (number-heavy, holding a placeholder bracket, or masking to numbers glued across an invisible
   * character) keeps its source text up front, so a half never repeats a prompt already cut and
   * paid for (round 12 F1); with nothing left to send, no call is made and nothing is reserved.
   * Never-sent strings are recorded (at no cost) even when the batch then stops at its
   * reservation. An answer that drops a string (its id missing, empty, or implausibly long) is
   * asked again later, but a single string dropped keeps its source text, logged, so it is not
   * paid for on every run, and a batch whose every string was dropped is asked in halves, down to
   * single strings (F2). An unusable answer (`TranslationUnusableError`: not the JSON asked for, or
   * a refusal) is handled by `afterUnusable` (F3); a provider glitch (an unknown or 'error' stop
   * reason), a provider status, a network error or an abort fails the run, keeping nothing of that
   * call, and the strings are asked again by a later run. `stopped`: the cap, the budget or the lease ended the
   * run before every string was asked; what came back so far is still returned, with the error of
   * a half that failed after others answered.
   */
  private async translateBatch(input: BatchInput): Promise<BatchOutcome> {
    const { holder, model } = this.deps;
    const { job, attempt, spending } = input;
    const texts = new Map<string, string>();
    const kept = new Set<string>();
    const batch: TranslationSource[] = [];
    for (const source of input.batch) {
      if (neverSent(source.text)) {
        keepSource(input.batch, source.id, texts, kept);
      } else {
        batch.push(source);
      }
    }
    if (batch.length === 0) {
      return { texts, kept, stopped: false, paid: false };
    }
    // The call's full estimate is reserved; one that does not fit is asked in halves (5.8).
    const capLeft = new Decimal(model.maxUsd).minus(spending.spent);
    const call = buildTranslationCall({
      price: model.price,
      sources: batch,
      from: input.from,
      to: job.lang,
      ...(input.fullAnswer === true ? { fullAnswer: true } : {}),
    });
    const now = this.now();
    if (input.lease.lost() || !(await this.deps.translations.renew(job, holder, now))) {
      return { texts, kept, stopped: true, paid: false };
    }
    const [first] = batch;
    if (first === undefined) {
      return { texts, kept, stopped: false, paid: false };
    }
    if (capLeft.lessThanOrEqualTo(0)) {
      return { texts, kept, stopped: true, paid: false, unfit: 'cap', stalled: first };
    }
    let unfit: UnfitReason | undefined;
    if (call.estimate.greaterThan(capLeft)) {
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
    }
    if (unfit !== undefined) {
      if (batch.length > 1) {
        return this.inHalves(input, batch, texts, kept);
      }
      if (call.estimate.greaterThan(model.maxUsd)) {
        // Above the run's whole cap, it never fits: it keeps its source text, as a cut one does.
        // A full-answer retry comes after its paid cut call, so keeping it is paid progress (F2).
        this.log(
          `translation ${attempt.jobId}: a string estimated at ${call.estimate} is above the run's cap ${model.maxUsd}, kept in its source language`,
        );
        keepSource(batch, first.id, texts, kept);
        return { texts, kept, stopped: false, paid: input.fullAnswer === true };
      }
      return { texts, kept, stopped: true, paid: false, unfit, stalled: first };
    }
    let outcome: { cost: Decimal } | { error: unknown } = { error: undefined };
    let result: TranslationResult | undefined;
    let unusable: TranslationUnusableError | undefined;
    try {
      result = await translateStrings({ call, provider: model.provider });
      outcome = { cost: result.cost };
    } catch (error) {
      outcome = { error };
      if (error instanceof TranslationUnusableError) {
        unusable = error;
      } else if (!(error instanceof TranslationCutError)) {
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
    if (result !== undefined) {
      // A parsed answer, whatever it held: the model and the provider work in this run.
      input.run.usableSeen = true;
      const answered = result;
      for (const [hash, text] of answered.texts) {
        texts.set(hash, text);
      }
      // A string whose answer lost or invented a number keeps its source text in this language: it is
      // recorded as its own translation, so it is never asked (and paid for) again (7).
      for (const hash of answered.keptSource) {
        keepSource(batch, hash, texts, kept);
      }
      const resolved = batch.some(
        (source) => answered.texts.has(source.id) || answered.keptSource.has(source.id),
      );
      if (resolved) {
        // Strings dropped beside others are asked again in a later batch.
        return { texts, kept, stopped: false, paid: true };
      }
    }
    if (unusable !== undefined) {
      return this.afterUnusable(input, batch, unusable, texts, kept);
    }
    if (result !== undefined) {
      if (batch.length > 1) {
        // Every string dropped: halved down to single strings, so the rule below applies (F2).
        return this.inHalves(input, batch, texts, kept);
      }
      this.log(
        `translation ${attempt.jobId}: a string the answer dropped is kept in its source language`,
      );
      keepSource(batch, first.id, texts, kept);
      return { texts, kept, stopped: false, paid: true };
    }
    if (batch.length === 1) {
      if (input.fullAnswer !== true && (call.request?.maxTokens ?? 0) < TRANSLATE_MAX_TOKENS) {
        // A retry that does not fit stops the run as any call does (its `unfit` carried up).
        // An unusable retry starts its own count of unusable answers in a row (`afterUnusable`).
        const retried = await this.translateBatch({
          ...input,
          batch,
          fullAnswer: true,
          unusableOnce: false,
        });
        for (const [hash, text] of retried.texts) {
          texts.set(hash, text);
        }
        for (const hash of retried.kept) {
          kept.add(hash);
        }
        return { ...retried, texts, kept };
      }
      this.log(
        `translation ${attempt.jobId}: a string cut at its ${TRANSLATE_MAX_TOKENS}-token answer cap is kept in its source language`,
      );
      keepSource(batch, first.id, texts, kept);
      return { texts, kept, stopped: false, paid: true };
    }
    return this.inHalves(input, batch, texts, kept);
  }

  /**
   * A call that came back unusable (F3, `TranslationUnusableError`): the model's own answer to
   * these strings, or a systemic failure (the model or the provider answers nothing usable). The
   * run tells them apart by `usableSeen`, whether any call of this run had a parsed answer:
   * - a batch of more than one string, once a call answered, is asked in halves;
   * - a batch of more than one string before any call answered asks one of its strings alone
   *   first (`withCanary`);
   * - a single string, once a call answered, is asked alone once more right away (one extra call,
   *   under its own reservation, so the normal unfit rules apply), and kept in its source
   *   language, logged and paid progress, only when that answer is unusable too: a one-off bad
   *   answer is so translated, not kept;
   * - a single string before any call answered fails the run, keeping nothing: the canary, or a
   *   lone missing string, is no evidence the model works. A lone string the model cannot
   *   translate is so asked again by each run (about one call a day) until another string gives
   *   that evidence or the merchant types their own text.
   */
  private async afterUnusable(
    input: BatchInput,
    batch: readonly TranslationSource[],
    error: TranslationUnusableError,
    texts: Map<string, string>,
    kept: Set<string>,
  ): Promise<BatchOutcome> {
    const [first] = batch;
    if (batch.length > 1 || first === undefined) {
      if (input.run.usableSeen) {
        return this.inHalves(input, batch, texts, kept);
      }
      return this.withCanary(input, batch, texts, kept);
    }
    if (!input.run.usableSeen) {
      this.log(`translation ${input.attempt.jobId}: ${NO_USABLE_LOG}`);
      throw error;
    }
    if (input.unusableOnce !== true) {
      const again = await this.translateBatch({ ...input, batch, unusableOnce: true });
      for (const [hash, text] of again.texts) {
        texts.set(hash, text);
      }
      for (const hash of again.kept) {
        kept.add(hash);
      }
      return { ...again, texts, kept };
    }
    this.log(
      `translation ${input.attempt.jobId}: a string whose answer was not in the form asked for, asked alone twice, is kept in its source language`,
    );
    keepSource(batch, first.id, texts, kept);
    return { texts, kept, stopped: false, paid: true };
  }

  /**
   * An unusable batch before any call of the run answered (`afterUnusable`): one of its strings,
   * the canary, picked pseudo-randomly from the run's seed (`canaryIndex`), is asked alone. An
   * unusable canary fails the run (a systemic failure costs at most 2 calls a run), keeping
   * nothing of this cascade; one that answers is stored and the rest is asked in halves. Since the
   * canary changes from run to run, bad strings only delay a batch, never block it.
   */
  private async withCanary(
    input: BatchInput,
    batch: readonly TranslationSource[],
    texts: Map<string, string>,
    kept: Set<string>,
  ): Promise<BatchOutcome> {
    const canary = batch[this.canaryIndex(input.run.seed, batch.length) % batch.length];
    if (canary === undefined) {
      return this.inHalves(input, batch, texts, kept);
    }
    const asked = await this.translateBatch({ ...input, batch: [canary] });
    for (const [hash, text] of asked.texts) {
      texts.set(hash, text);
    }
    for (const hash of asked.kept) {
      kept.add(hash);
    }
    if (asked.stopped) {
      return { ...asked, texts, kept };
    }
    const rest = batch.filter((source) => source.id !== canary.id);
    const after = await this.inHalves(input, rest, texts, kept);
    return { ...after, paid: asked.paid || after.paid };
  }

  /**
   * Ask a batch again in two halves, one after the other, adding what each brings to `texts` and
   * `kept`; stops at the first half that stops (its error, if any, carried after what came back).
   * `paid` when either half brought paid progress.
   */
  private async inHalves(
    input: BatchInput,
    batch: readonly TranslationSource[],
    texts: Map<string, string>,
    kept: Set<string>,
  ): Promise<BatchOutcome> {
    const middle = Math.ceil(batch.length / 2);
    let paid = false;
    for (const half of [batch.slice(0, middle), batch.slice(middle)]) {
      let part: BatchOutcome;
      try {
        part = await this.translateBatch({ ...input, batch: half });
      } catch (error) {
        // The halves already answered were paid for: they are still stored before the job fails.
        return { texts, kept, stopped: true, paid, error };
      }
      paid = paid || part.paid;
      for (const [hash, text] of part.texts) {
        texts.set(hash, text);
      }
      for (const hash of part.kept) {
        kept.add(hash);
      }
      if (part.stopped) {
        // The half's `unfit` and `stalled` (the call it stopped at) and its error are carried up.
        return { ...part, texts, kept, stopped: true, paid };
      }
    }
    return { texts, kept, stopped: false, paid };
  }
}

interface BatchInput {
  job: ClaimedTranslation;
  attempt: JobAttempt;
  batch: readonly TranslationSource[];
  from: string;
  spending: { spent: Decimal };
  lease: { lost: () => boolean };
  /** A single string cut once, asked again at TRANSLATE_MAX_TOKENS (F2). */
  fullAnswer?: boolean;
  /** A single string asked alone again right after an unusable answer (`afterUnusable`). */
  unusableOnce?: boolean;
  run: RunState;
}

/** What a run knows across its calls (5.8). */
interface RunState {
  /** A call of this run had a parsed answer: the model and the provider work. */
  usableSeen: boolean;
  /** The job id and the run's start time: picks the canary (`canaryIndex`). */
  seed: string;
}

/**
 * Why a call did not fit: `cap`, the run's own cap (none left, or the call's estimate above what is
 * left of it); `budget`, the store's job budget refused its reservation.
 */
type UnfitReason = 'cap' | 'budget';

interface BatchOutcome {
  texts: Map<string, string>;
  /** The strings recorded in their source language (7). */
  kept: Set<string>;
  stopped: boolean;
  /**
   * A paid call brought progress (the progress rule, 5.8): a translation, or a string kept in its
   * source language because its answer changed a number, was still cut at TRANSLATE_MAX_TOKENS,
   * was dropped, or came back unusable alone twice in a run that had a usable answer
   * (`afterUnusable`), or because its full-answer retry (after a
   * paid cut call) is above the run's whole cap. Never-sent strings and strings whose first call
   * is above the run's whole cap are recorded for free: they do not count.
   */
  paid: boolean;
  /**
   * Stopped because a call did not fit (never on a lost lease or a failed renewal): a single
   * string's, a full-answer retry's, or a batch's once no cap is left.
   */
  unfit?: UnfitReason;
  /**
   * With `unfit`, the first sendable string of the call the run stopped at: the single string (or
   * its retry) that did not fit, or the first string of a batch found with no cap left before
   * halving reached a single string. The progress rule keeps it (`keepStalled`).
   */
  stalled?: TranslationSource;
  /** A later half's call failed after earlier halves answered: stored first, then the job fails. */
  error?: unknown;
}

/** Record a batch string as its own translation, kept in the source language (7). */
function keepSource(
  batch: readonly TranslationSource[],
  hash: string,
  texts: Map<string, string>,
  kept: Set<string>,
): void {
  const source = batch.find((entry) => entry.id === hash);
  if (source !== undefined) {
    texts.set(hash, source.text);
    kept.add(hash);
  }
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
