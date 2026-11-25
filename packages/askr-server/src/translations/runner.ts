import {
  type LlmProvider,
  type ModelPrice,
  type StoreCatalog,
  maskNumbers,
  tooNumberHeavy,
  translateStrings,
} from '@elisym/askr-agent';
import Decimal from 'decimal.js-light';
import { chargeOf, keepLease } from '../imports/job-run';
import type { JobBudget } from '../state/job-budget';
import {
  type ClaimedTranslation,
  TRANSLATION_LEASE_SECS,
  type TranslationDirectory,
} from '../state/translations';
import { catalogStrings } from './strings';

/** Strings and characters per translation call: characters as sent, numbers as placeholders. */
const STRINGS_PER_CALL = 40;
const CHARS_PER_CALL = 12_000;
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
    const { holder, model } = this.deps;
    const attempt = {
      jobId: job.id,
      attempt: job.attempt,
      owner: job.owner,
      kind: 'translation' as const,
    };
    let spent = new Decimal(0);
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
        const batch: { id: string; text: string }[] = [];
        let chars = 0;
        let placeholders = 0;
        for (const [hash, text] of missing) {
          // As sent: placeholders numbered across the batch; a number-heavy string is never sent.
          const masked = tooNumberHeavy(text) ? undefined : maskNumbers(text, placeholders);
          const sent = masked?.text.length ?? 0;
          if (
            batch.length >= STRINGS_PER_CALL ||
            (batch.length > 0 && chars + sent > CHARS_PER_CALL)
          ) {
            break;
          }
          batch.push({ id: hash, text });
          chars += sent;
          placeholders += masked?.numbers.length ?? 0;
        }
        const room = new Decimal(model.maxUsd).minus(spent);
        const now = this.now();
        if (
          room.lessThanOrEqualTo(0) ||
          !(await this.deps.translations.renew(job, holder, now)) ||
          !(await this.deps.jobs.reserve(
            attempt,
            room.toString(),
            now + TRANSLATION_LEASE_SECS,
            now,
          ))
        ) {
          break;
        }
        let outcome: { cost: Decimal } | { error: unknown } = { error: undefined };
        const texts = new Map<string, string>();
        const kept = new Set<string>();
        try {
          const result = await translateStrings({
            provider: model.provider,
            price: model.price,
            sources: batch,
            from: catalog.config.language,
            to: job.lang,
          });
          outcome = { cost: result.cost };
          for (const [hash, text] of result.texts) {
            texts.set(hash, text);
          }
          // A string whose answer lost or invented a number keeps its source text in this language: it is
          // recorded as its own translation, so it is never asked (and paid for) again (7).
          for (const hash of result.keptSource) {
            const source = batch.find((entry) => entry.id === hash);
            if (source !== undefined) {
              texts.set(hash, source.text);
              kept.add(hash);
            }
          }
        } catch (error) {
          outcome = { error };
          throw error;
        } finally {
          // The call's own price (a failed one's too), never more than its reservation.
          const charged = chargeOf(outcome, room);
          await this.deps.jobs.settle(attempt, charged.toString());
          spent = spent.plus(charged);
        }
        if (
          lease.lost() ||
          texts.size === 0 ||
          !(await this.deps.translations.put(job, holder, texts, this.now(), kept))
        ) {
          // Nothing usable came back, or the lease was lost: the next run tries again.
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
    await this.deps.translations.finish(job, holder, status, spent.toString());
  }
}
