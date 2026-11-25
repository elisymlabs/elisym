import {
  type LlmProvider,
  type ModelPrice,
  type StoreCatalog,
  type TranslationResult,
  type TranslationSource,
  TRANSLATE_MAX_TOKENS,
  TranslationCutError,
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

  constructor(private readonly deps: TranslationRunnerDeps) {
    this.now = deps.now ?? (() => Math.floor(Date.now() / 1000));
    this.log = deps.log ?? (() => undefined);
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
        });
        if (
          lease.lost() ||
          outcome.texts.size === 0 ||
          !(await this.deps.translations.put(
            job,
            holder,
            outcome.texts,
            this.now(),
            outcome.kept,
          )) ||
          outcome.stopped
        ) {
          // Nothing usable came back, the run hit its cap or budget, or the lease was lost: the
          // next run tries again.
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
   * One call for a batch, reserving its full estimate (what it can cost at most) and charged its
   * price, in full even above that estimate (only a real estimator miss, logged). A batch whose
   * estimate does not fit what is left of the run's cap or the store's job budget is asked in
   * halves; a single string that does not fit what is left stops the run (`stopped`, `unfit`) and
   * waits for a later one, it does not keep its source text, but one whose estimate is above the
   * run's whole cap (it never fits) keeps its source text, logged. An answer cut at its token cap
   * (F2) is asked again in halves within the run; a single string cut is asked once more at
   * TRANSLATE_MAX_TOKENS under its own reservation (a script a tokenizer reads byte by byte can
   * need more than its per-character room). A retry that does not fit what is left of the run or
   * the store's budget is not made: the string keeps its source text now, logged, and the run
   * stops (waiting would pay for the same cut cascade on every run); one still cut keeps its
   * source text too, logged, so it is not asked (and paid for) again. A string never sent
   * (number-heavy, holding a placeholder bracket, or masking to numbers glued across an invisible
   * character) keeps its source text up front, so a half never repeats a prompt already cut and paid for (round 12 F1); with nothing left to
   * send, no call is made and nothing is reserved. Never-sent strings are recorded (at no
   * cost) even when the batch then stops at its reservation. `stopped`: the cap, the budget or the
   * lease ended the run before every string was asked; what came back so far is still returned,
   * with the error of a half that failed after others answered.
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
      return { texts, kept, stopped: false };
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
      return { texts, kept, stopped: true };
    }
    if (capLeft.lessThanOrEqualTo(0)) {
      return { texts, kept, stopped: true, unfit: true };
    }
    const fits =
      call.estimate.lessThanOrEqualTo(capLeft) &&
      (await this.deps.jobs.reserve(
        attempt,
        call.estimate.toString(),
        now + TRANSLATION_LEASE_SECS,
        now,
      ));
    if (!fits) {
      const [alone] = batch;
      if (batch.length > 1 || alone === undefined) {
        return this.inHalves(input, batch, texts, kept);
      }
      if (call.estimate.greaterThan(model.maxUsd)) {
        // Above the run's whole cap, it never fits: it keeps its source text, as a cut one does.
        this.log(
          `translation ${attempt.jobId}: a string estimated at ${call.estimate} is above the run's cap ${model.maxUsd}, kept in its source language`,
        );
        keepSource(batch, alone.id, texts, kept);
        return { texts, kept, stopped: false };
      }
      return { texts, kept, stopped: true, unfit: true };
    }
    let outcome: { cost: Decimal } | { error: unknown } = { error: undefined };
    let result: TranslationResult | undefined;
    try {
      result = await translateStrings({ call, provider: model.provider });
      outcome = { cost: result.cost };
    } catch (error) {
      outcome = { error };
      if (!(error instanceof TranslationCutError)) {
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
      for (const [hash, text] of result.texts) {
        texts.set(hash, text);
      }
      // A string whose answer lost or invented a number keeps its source text in this language: it is
      // recorded as its own translation, so it is never asked (and paid for) again (7).
      for (const hash of result.keptSource) {
        keepSource(batch, hash, texts, kept);
      }
      return { texts, kept, stopped: false };
    }
    const [only] = batch;
    if (batch.length === 1 && only !== undefined) {
      if (input.fullAnswer !== true && (call.request?.maxTokens ?? 0) < TRANSLATE_MAX_TOKENS) {
        const retried = await this.translateBatch({ ...input, batch, fullAnswer: true });
        for (const [hash, text] of retried.texts) {
          texts.set(hash, text);
        }
        for (const hash of retried.kept) {
          kept.add(hash);
        }
        if (retried.unfit === true && !texts.has(only.id)) {
          // Cut, and its retry did not fit what is left of the run or the store's budget: waiting
          // would pay for the same cut cascade again on every run, so it keeps its source text now.
          this.log(
            `translation ${attempt.jobId}: a string cut at its answer cap is kept in its source language: its full-answer retry did not fit`,
          );
          keepSource(batch, only.id, texts, kept);
        }
        return { texts, kept, stopped: retried.stopped };
      }
      this.log(
        `translation ${attempt.jobId}: a string cut at its ${TRANSLATE_MAX_TOKENS}-token answer cap is kept in its source language`,
      );
      keepSource(batch, only.id, texts, kept);
      return { texts, kept, stopped: false };
    }
    return this.inHalves(input, batch, texts, kept);
  }

  /**
   * Ask a batch again in two halves, one after the other, adding what each brings to `texts` and
   * `kept`; stops at the first half that stops (its error, if any, carried after what came back).
   */
  private async inHalves(
    input: BatchInput,
    batch: readonly TranslationSource[],
    texts: Map<string, string>,
    kept: Set<string>,
  ): Promise<BatchOutcome> {
    const middle = Math.ceil(batch.length / 2);
    for (const half of [batch.slice(0, middle), batch.slice(middle)]) {
      let part: BatchOutcome;
      try {
        part = await this.translateBatch({ ...input, batch: half });
      } catch (error) {
        // The halves already answered were paid for: they are still stored before the job fails.
        return { texts, kept, stopped: true, error };
      }
      for (const [hash, text] of part.texts) {
        texts.set(hash, text);
      }
      for (const hash of part.kept) {
        kept.add(hash);
      }
      if (part.stopped) {
        return {
          texts,
          kept,
          stopped: true,
          ...(part.error === undefined ? {} : { error: part.error }),
        };
      }
    }
    return { texts, kept, stopped: false };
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
}

interface BatchOutcome {
  texts: Map<string, string>;
  /** The strings recorded in their source language (7). */
  kept: Set<string>;
  stopped: boolean;
  /** Stopped because a single string's call did not fit what is left of the cap or the budget. */
  unfit?: true;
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
