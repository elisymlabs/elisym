import {
  type DraftItem,
  type EffectiveFieldSchema,
  type SourceRef,
  productsFromCsv,
} from '@elisym/askr';
import {
  type LlmProvider,
  type ModelPrice,
  type TextUnit,
  estimateExtractionCost,
  extractItems,
} from '@elisym/askr-agent';
import Decimal from 'decimal.js-light';
import type { ParserPool } from '../parser/pool';
import type { ParserFileType } from '../parser/protocol';
import type { BlobStore } from '../state/blobs';
import { type ClaimedImport, IMPORT_LEASE_SECS, type ImportDirectory } from '../state/imports';
import type { JobBudget } from '../state/job-budget';
import { chargeOf, keepLease } from './job-run';

/** How often an idle runner looks for a job. */
const POLL_MS = 5_000;
/** Text units per extraction call. */
const UNITS_PER_CALL = 150;

/** The model imports use: a vision-capable one, with its price (5.3). */
export interface ImportModel {
  provider: LlmProvider;
  price: ModelPrice;
  /** ASKR_IMPORT_MAX_USD: what one import may spend (5.8). */
  maxUsd: string;
}

/** A draft item for the review screen (5.5), with the strict values an Askr CSV states. */
export interface DraftRow {
  item: DraftItem;
  /**
   * Strict field name to value ids accepted without the merchant: only an Askr CSV's, as written.
   * A value the model read (a photo, a PDF, a sheet, pasted text) is never here: the merchant
   * ticks it or it is not written.
   */
  accepted: Record<string, string[]>;
  /** The source text the item came from, for the review screen; none for an image. */
  source?: string;
}

export interface ImportDraft {
  rows: DraftRow[];
  /** Items the extractor gave that did not parse. */
  dropped: number;
  files: { index: number; units: number; images: number; error?: string }[];
}

export interface ImportRunnerDeps {
  imports: ImportDirectory;
  blobs: BlobStore;
  parser: ParserPool;
  jobs: JobBudget;
  /** Unset: only Askr CSV files import (no model). */
  model?: ImportModel;
  /** The effective schema and catalog facts of a store this instance serves. */
  storeFor: (
    owner: string,
  ) => { schema: EffectiveFieldSchema; language: string; currency: string } | undefined;
  /**
   * The stores whose catalog this instance has loaded: only their jobs are claimed. Unset: any
   * store this holder leases.
   */
  servedOwners?: () => readonly string[];
  holder: string;
  /** How often a running job renews its lease; `JOB_RENEW_MS` by default (tests: shorter). */
  renewMs?: number;
  now?: () => number;
  log?: (message: string) => void;
}

class JobStop extends Error {}

function fileTypeOf(contentType: string | null): ParserFileType | undefined {
  switch (contentType) {
    case 'image/jpeg':
    case 'image/png':
    case 'image/webp':
      return 'image';
    case 'application/pdf':
      return 'pdf';
    case 'application/zip':
      return 'xlsx';
    case 'text/plain':
      return 'text';
    default:
      return undefined;
  }
}

const refKey = (ref: SourceRef) => JSON.stringify(ref);

/**
 * The import worker (5.3): takes one job at a time, renews its lease every 30 s (and its job
 * budget reservation's deadline with it), reads each file (an Askr CSV deterministically; any
 * other file through the parser child and the model, each call reserving its own estimate), and
 * leaves a draft for review: only an Askr CSV's strict values come accepted. A lost lease stops
 * the job at its next write.
 */
export class ImportRunner {
  private timer: ReturnType<typeof setInterval> | undefined;
  private busy = false;
  private readonly now: () => number;
  private readonly log: (message: string) => void;

  constructor(private readonly deps: ImportRunnerDeps) {
    this.now = deps.now ?? (() => Math.floor(Date.now() / 1000));
    this.log = deps.log ?? (() => undefined);
  }

  start(): void {
    this.timer = setInterval(() => void this.tick(), POLL_MS);
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /** Run the next job, if one is waiting and this runner is free; true when one ran. */
  async tick(): Promise<boolean> {
    if (this.busy) {
      return false;
    }
    this.busy = true;
    try {
      const job = await this.deps.imports.claim(
        this.deps.holder,
        this.now(),
        this.deps.servedOwners?.(),
      );
      if (job === undefined) {
        return false;
      }
      await this.run(job);
      return true;
    } catch (error) {
      this.log(`import failed: ${error instanceof Error ? error.message : 'unknown'}`);
      return false;
    } finally {
      this.busy = false;
    }
  }

  private async run(job: ClaimedImport): Promise<void> {
    const { holder } = this.deps;
    const attempt = {
      jobId: job.id,
      attempt: job.attempt,
      owner: job.owner,
      kind: 'import' as const,
    };
    const store = this.deps.storeFor(job.owner);
    if (store === undefined) {
      // Not loaded here (yet): back to the queue, its attempt unspent, for when it is.
      await this.deps.imports.requeue(job, holder);
      return;
    }
    const lease = keepLease(
      (now) =>
        this.deps.imports.renew(job, holder, now, (tx, leaseUntil) =>
          this.deps.jobs.extend(attempt, leaseUntil, tx),
        ),
      this.now,
      this.log,
      this.deps.renewMs,
    );
    const lost = lease.lost;
    const tally = { spent: new Decimal(0) };
    try {
      const draft: ImportDraft = { rows: [], dropped: 0, files: [] };
      for (const [index, uploadId] of job.uploads.entries()) {
        if (lost()) {
          throw new JobStop('lease_lost');
        }
        const info = await this.deps.blobs.info(uploadId);
        const bytes = await this.deps.blobs.read(uploadId);
        const type = fileTypeOf(info?.contentType ?? null);
        if (info === undefined || bytes === undefined || type === undefined) {
          draft.files.push({ index, units: 0, images: 0, error: 'missing' });
          continue;
        }
        if (type === 'text') {
          const csv = this.askrCsv(bytes, index, store);
          if (csv !== undefined) {
            draft.rows.push(...csv);
            draft.files.push({ index, units: csv.length, images: 0 });
            continue;
          }
        }
        const parsed = await this.deps.parser.parse(bytes, type, index);
        if (!parsed.ok) {
          draft.files.push({ index, units: 0, images: 0, error: parsed.reason });
          continue;
        }
        const { units, images } = parsed.file;
        draft.files.push({ index, units: units.length, images: images.length });
        const model = this.deps.model;
        if (model === undefined) {
          throw new JobStop('import_unavailable');
        }
        const texts = new Map(units.map((unit) => [refKey(unit.ref), unit.text]));
        const sources: ({ kind: 'text'; units: TextUnit[] } | (typeof images)[number])[] = [];
        for (let start = 0; start < units.length; start += UNITS_PER_CALL) {
          sources.push({ kind: 'text', units: units.slice(start, start + UNITS_PER_CALL) });
        }
        sources.push(...images);
        const items: DraftItem[] = [];
        for (const source of sources) {
          if (lost()) {
            throw new JobStop('lease_lost');
          }
          items.push(...(await this.extractOne(model, attempt, tally, store, source, draft)));
        }
        // What the model read waits for the merchant's tick, every strict value of it (5.5).
        for (const item of items) {
          const source = texts.get(refKey(item.sourceRef));
          draft.rows.push({ item, accepted: {}, ...(source === undefined ? {} : { source }) });
        }
      }
      if (lost()) {
        throw new JobStop('lease_lost');
      }
      await this.deps.imports.finish(job, holder, {
        status: 'ready',
        draft,
        cost: tally.spent.toString(),
      });
    } catch (error) {
      const reason = error instanceof JobStop ? error.message : 'extraction_failed';
      if (!(error instanceof JobStop)) {
        this.log(`import ${job.id} failed: ${error instanceof Error ? error.message : 'unknown'}`);
      }
      if (reason !== 'lease_lost') {
        await this.deps.imports.finish(job, holder, {
          status: 'failed',
          error: reason,
          cost: tally.spent.toString(),
        });
      }
    } finally {
      lease.stop();
    }
  }

  /**
   * One model call within the job's cap and the store's job budget (5.8): it reserves what this
   * one call can cost at most (`estimateExtractionCost`), capped by what is left of the job's cap,
   * and is refused only when that does not fit the store's job budget. Its items; what it charged
   * (its price, in full even above the reservation) is added to `tally.spent`, a failed call's too.
   */
  private async extractOne(
    model: ImportModel,
    attempt: { jobId: string; attempt: number; owner: string; kind: 'import' },
    tally: { spent: Decimal },
    store: { schema: EffectiveFieldSchema; language: string; currency: string },
    source:
      | { kind: 'text'; units: TextUnit[] }
      | { ref: SourceRef; mediaType: 'image/jpeg'; data: string },
    draft: ImportDraft,
  ): Promise<DraftItem[]> {
    const capLeft = new Decimal(model.maxUsd).minus(tally.spent);
    if (capLeft.lessThanOrEqualTo(0)) {
      throw new JobStop('budget');
    }
    const request = {
      price: model.price,
      source:
        'kind' in source
          ? source
          : {
              kind: 'image' as const,
              ref: source.ref,
              mediaType: source.mediaType,
              data: source.data,
            },
      schema: store.schema,
      language: store.language,
      currency: store.currency,
    };
    const call = estimateExtractionCost(request);
    const { estimate } = call;
    const reserved = estimate.lessThan(capLeft) ? estimate : capLeft;
    const now = this.now();
    if (
      !(await this.deps.jobs.reserve(attempt, reserved.toString(), now + IMPORT_LEASE_SECS, now))
    ) {
      throw new JobStop('budget');
    }
    let outcome: { cost: Decimal } | { error: unknown } = { error: undefined };
    try {
      const result = await extractItems({ call, provider: model.provider });
      outcome = { cost: result.cost };
      draft.dropped += result.dropped;
      return result.items;
    } catch (error) {
      if (!('cost' in outcome)) {
        outcome = { error };
      }
      throw error;
    } finally {
      const charged = chargeOf(outcome, reserved);
      if (charged.greaterThan(reserved)) {
        this.log(`import ${attempt.jobId}: a call cost ${charged} over its ${reserved} estimate`);
      }
      await this.deps.jobs.settle(attempt, charged.toString());
      tally.spent = tally.spent.plus(charged);
    }
  }

  /**
   * An Askr CSV (the template's header) is the merchant's own typed data: read by `csv.ts`, no
   * model, its strict values taken as written (5.1). Undefined for any other text.
   */
  private askrCsv(
    bytes: Uint8Array,
    file: number,
    store: { schema: EffectiveFieldSchema; currency: string },
  ): DraftRow[] | undefined {
    let products: ReturnType<typeof productsFromCsv>;
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      products = productsFromCsv(text, store.currency, {
        fieldNames: store.schema.fields.map((field) => field.name),
        multiValueFields: store.schema.fields
          .filter((field) => field.type === 'multi-enum')
          .map((field) => field.name),
      });
    } catch {
      return undefined;
    }
    if (products.items.length === 0) {
      return undefined;
    }
    return products.items.map((input, row) => {
      const attrs = new Map<string, string[]>();
      for (const attr of input.attrs ?? []) {
        attrs.set(attr.name, [...(attrs.get(attr.name) ?? []), attr.value]);
      }
      const item: DraftItem = {
        d: input.d,
        title: input.title,
        ...(input.description ? { description: input.description } : {}),
        price: input.price.amount,
        topics: input.topics ?? [],
        attrs: [...attrs].map(([name, values]) => ({ name, values })),
        sourceRef: { kind: 'row', file, row: row + 1 },
      };
      const accepted: Record<string, string[]> = {};
      for (const [name, values] of attrs) {
        if (store.schema.fields.some((field) => field.name === name && field.strict)) {
          accepted[name] = values;
        }
      }
      return { item, accepted };
    });
  }
}
