import {
  type DraftItem,
  type EffectiveFieldSchema,
  type SourceRef,
  productsFromCsv,
} from '@elisym/askr';
import {
  type LlmProvider,
  type ModelPrice,
  type ExtractionCall,
  type ExtractionInput,
  type TextUnit,
  EXTRACT_MAX_TOKENS,
  ExtractionCutError,
  buildExtractionCall,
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
/**
 * Text units per extraction call, at most: halved while a call's estimate does not fit or its
 * answer is cut, doubled back after each call that answered (5.8).
 */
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

/**
 * Why a call could not be reserved (5.8): even alone, its estimate is above the import's whole
 * cap (`too_large`, it never fits), above what is left of that cap (`job_cap`), or above what is
 * left of the store's job budget (`budget`).
 */
type ReserveStop = 'too_large' | 'job_cap' | 'budget';

/**
 * Stops after which what earlier calls read (this file's or earlier files') is kept as a ready
 * draft (5.8): those calls were paid for. `image_too_large`: an image's call is above the import's
 * whole cap; `cap_too_low`: a cut single unit or image could never be read in a fresh import, what
 * its cut call charged and its full-answer retry's estimate together above the import's whole cap
 * (an operator cap too low for EXTRACT_MAX_TOKENS, not a file to split); `page_cut`: a single unit
 * or an image still cut at EXTRACT_MAX_TOKENS. The file being read is marked with the reason
 * (`page_too_large` for `too_large`), the files after it `not_read`. With nothing read, the import
 * fails with the reason.
 */
const PARTIAL_STOPS: readonly string[] = [
  'too_large',
  'image_too_large',
  'cap_too_low',
  'page_cut',
  'job_cap',
  'budget',
];

/**
 * The file errors of a draft that read only part of its files (5.8): a draft with one of them is
 * partial, and Apply never replaces the whole catalog with it (that would hide what it did not
 * read).
 */
export const PARTIAL_FILE_ERRORS: readonly string[] = [
  'page_too_large',
  'image_too_large',
  'cap_too_low',
  'page_cut',
  'job_cap',
  'budget',
  'not_read',
];

/** Whether a draft read only part of its files (`PARTIAL_FILE_ERRORS`). */
export function isPartialDraft(files: readonly { error?: string | undefined }[]): boolean {
  return files.some((file) => file.error !== undefined && PARTIAL_FILE_ERRORS.includes(file.error));
}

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

/** What an import's model calls need of its store. */
interface ImportStore {
  schema: EffectiveFieldSchema;
  language: string;
  currency: string;
}

interface ImportAttempt {
  jobId: string;
  attempt: number;
  owner: string;
  kind: 'import';
}

/**
 * The import worker (5.3): takes one job at a time, renews its lease every 30 s (and its job
 * budget reservation's deadline with it), reads each file (an Askr CSV deterministically; any
 * other file through the parser child and the model, each call reserving its full estimate and
 * made smaller when that does not fit), and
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
    const draft: ImportDraft = { rows: [], dropped: 0, files: [] };
    /** The file the model is reading: its index, the items read so far and its units' texts. */
    let reading: { index: number; items: DraftItem[]; texts: Map<string, string> } | undefined;
    try {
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
        reading = {
          index,
          items: [],
          texts: new Map(units.map((unit) => [refKey(unit.ref), unit.text])),
        };
        const { items } = reading;
        await this.extractUnits(model, attempt, tally, store, units, items, draft, lost);
        for (const image of images) {
          if (lost()) {
            throw new JobStop('lease_lost');
          }
          const source: ExtractionInput = {
            kind: 'image',
            ref: image.ref,
            mediaType: image.mediaType,
            data: image.data,
          };
          const call = this.callFor(model, store, source);
          const reservation = await this.reserveCall(model, attempt, tally, call);
          if (reservation !== 'reserved') {
            this.stopLog(attempt, reservation, call, model, 'an image');
            throw new JobStop(stopOf(reservation, source));
          }
          const spentBefore = tally.spent;
          let read = await this.extractCut(model, attempt, tally, call, draft);
          if (read === undefined) {
            const cut = { call, charged: tally.spent.minus(spentBefore) };
            read = await this.extractFull(model, attempt, tally, store, cut, draft, 'an image');
          }
          items.push(...read);
        }
        draft.rows.push(...modelRows(reading));
        reading = undefined;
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
      const read = draft.rows.length + (reading?.items.length ?? 0);
      if (reason === 'lease_lost') {
        return;
      }
      if (PARTIAL_STOPS.includes(reason) && reading !== undefined && read > 0) {
        // Rows from paid calls are not lost: what was read waits for review, the rest is marked.
        await this.deps.imports.finish(job, holder, {
          status: 'ready',
          draft: partialDraft(draft, reading, reason, job.uploads.length),
          cost: tally.spent.toString(),
        });
        return;
      }
      await this.deps.imports.finish(job, holder, {
        status: 'failed',
        error: reason,
        cost: tally.spent.toString(),
      });
    } finally {
      lease.stop();
    }
  }

  /**
   * A file's text units, `UNITS_PER_CALL` a call at most (5.8), each call's items added to `items`
   * as it answers. A call whose full estimate does not fit is built again for half as many units
   * (no call is made); an answer cut at its token cap was paid for and its part is read again in
   * halves, and the size never grows back to what was cut. After each call that answered, the
   * size doubles back, up to `UNITS_PER_CALL` (or under the last cut size). A single unit that
   * does not fit stops the job: `too_large` when it is above the import's whole cap (it never
   * fits), `job_cap` or `budget` when it is above what is left; a single unit cut is read once
   * more at EXTRACT_MAX_TOKENS (`extractFull`).
   */
  private async extractUnits(
    model: ImportModel,
    attempt: ImportAttempt,
    tally: { spent: Decimal },
    store: ImportStore,
    units: readonly TextUnit[],
    items: DraftItem[],
    draft: ImportDraft,
    lost: () => boolean,
  ): Promise<void> {
    let size = UNITS_PER_CALL;
    let ceiling = UNITS_PER_CALL;
    let start = 0;
    while (start < units.length) {
      if (lost()) {
        throw new JobStop('lease_lost');
      }
      const part = units.slice(start, start + size);
      const call = this.callFor(model, store, { kind: 'text', units: part });
      const reservation = await this.reserveCall(model, attempt, tally, call);
      if (reservation === 'reserved') {
        const spentBefore = tally.spent;
        let read = await this.extractCut(model, attempt, tally, call, draft);
        if (read === undefined && part.length === 1) {
          const cut = { call, charged: tally.spent.minus(spentBefore) };
          read = await this.extractFull(model, attempt, tally, store, cut, draft, 'a text unit');
        }
        if (read === undefined) {
          ceiling = Math.ceil(part.length / 2);
          size = ceiling;
        } else {
          items.push(...read);
          start += part.length;
          size = Math.min(ceiling, size * 2);
        }
      } else if (part.length > 1) {
        size = Math.ceil(part.length / 2);
      } else {
        this.stopLog(attempt, reservation, call, model, 'a text unit');
        throw new JobStop(reservation);
      }
    }
  }

  /**
   * One reserved call: its items, or undefined when its answer was cut at its token cap (the call
   * is charged either way); the caller reads the part in halves, or a single unit or an image at
   * the full answer cap.
   */
  private async extractCut(
    model: ImportModel,
    attempt: ImportAttempt,
    tally: { spent: Decimal },
    call: ExtractionCall,
    draft: ImportDraft,
  ): Promise<DraftItem[] | undefined> {
    try {
      return await this.extractOne(model, attempt, tally, call, draft);
    } catch (error) {
      if (!(error instanceof ExtractionCutError)) {
        throw error;
      }
      return undefined;
    }
  }

  /**
   * A single unit or an image whose answer was cut (5.8): read once more with its answer cap at
   * EXTRACT_MAX_TOKENS (a dense page can hold hundreds of products), under its own reservation of
   * that call's estimate. A retry the import's cap refuses stops the job with `cap_too_low` when
   * the unit or image could never be read in a fresh import: what its cut call actually charged
   * and the retry's estimate together are above the import's whole cap (the operator's cap cannot
   * hold both: splitting the file would not help). The charge, not the cut call's estimate: a cut
   * call usually costs less than its estimate, and one billed above it is what a fresh import
   * pays too. For a unit reached by halving a cut part, the cut call is its own single-unit one.
   * Otherwise the cap refusal is `job_cap` (a smaller import would read it), and the store's
   * budget refusing it is `budget`; one still cut, or cut already at that cap, stops it with
   * `page_cut`.
   */
  private async extractFull(
    model: ImportModel,
    attempt: ImportAttempt,
    tally: { spent: Decimal },
    store: ImportStore,
    cut: { call: ExtractionCall; charged: Decimal },
    draft: ImportDraft,
    what: string,
  ): Promise<DraftItem[]> {
    const stillCut = () => {
      this.log(
        `import ${attempt.jobId}: ${what} was cut at its ${EXTRACT_MAX_TOKENS}-token answer cap`,
      );
      return new JobStop('page_cut');
    };
    if (cut.call.request.maxTokens >= EXTRACT_MAX_TOKENS) {
      throw stillCut();
    }
    const call = this.callFor(model, store, cut.call.source, true);
    const reservation = await this.reserveCall(model, attempt, tally, call);
    if (reservation !== 'reserved') {
      this.stopLog(attempt, reservation, call, model, `${what} read again at its full answer cap`);
      throw new JobStop(
        capTooLow(reservation, cut.charged, call, model) ? 'cap_too_low' : reservation,
      );
    }
    const read = await this.extractCut(model, attempt, tally, call, draft);
    if (read === undefined) {
      throw stillCut();
    }
    return read;
  }

  /** Log why a single unit or an image could not be reserved, when it never fits (`too_large`). */
  private stopLog(
    attempt: ImportAttempt,
    reason: ReserveStop,
    call: ExtractionCall,
    model: ImportModel,
    what: string,
  ): void {
    if (reason === 'too_large') {
      this.log(
        `import ${attempt.jobId}: ${what} estimated at ${call.estimate} is above the import's cap ${model.maxUsd}`,
      );
    }
  }

  private callFor(
    model: ImportModel,
    store: ImportStore,
    source: Readonly<ExtractionInput>,
    fullAnswer = false,
  ): ExtractionCall {
    return buildExtractionCall({
      price: model.price,
      source,
      schema: store.schema,
      language: store.language,
      currency: store.currency,
      ...(fullAnswer ? { fullAnswer: true } : {}),
    });
  }

  /**
   * Reserve a call's full estimate (5.8), or why nothing was reserved: its estimate is above the
   * import's whole cap (`too_large`), above what is left of it (`job_cap`), or does not fit the
   * store's job budget (`budget`). The caller then makes the call smaller, or stops.
   */
  private async reserveCall(
    model: ImportModel,
    attempt: ImportAttempt,
    tally: { spent: Decimal },
    call: ExtractionCall,
  ): Promise<'reserved' | ReserveStop> {
    if (call.estimate.greaterThan(model.maxUsd)) {
      return 'too_large';
    }
    if (call.estimate.greaterThan(new Decimal(model.maxUsd).minus(tally.spent))) {
      return 'job_cap';
    }
    const now = this.now();
    const reserved = await this.deps.jobs.reserve(
      attempt,
      call.estimate.toString(),
      now + IMPORT_LEASE_SECS,
      now,
    );
    return reserved ? 'reserved' : 'budget';
  }

  /**
   * One reserved model call (5.8): its items; what it charged (its price, in full even above its
   * estimate, which only a real estimator miss can be, and logged then) is settled and added to
   * `tally.spent`, a failed call's too.
   */
  private async extractOne(
    model: ImportModel,
    attempt: ImportAttempt,
    tally: { spent: Decimal },
    call: ExtractionCall,
    draft: ImportDraft,
  ): Promise<DraftItem[]> {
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
      const charged = chargeOf(outcome, call.estimate);
      if (charged.greaterThan(call.estimate)) {
        this.log(
          `import ${attempt.jobId}: a call cost ${charged}, over its ${call.estimate} estimate`,
        );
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

/** Why a call that could not be reserved stops the job: an image above the whole cap is its own. */
function stopOf(reservation: ReserveStop, source: Readonly<ExtractionInput>): string {
  return reservation === 'too_large' && source.kind === 'image' ? 'image_too_large' : reservation;
}

/** What the model read from a file, for review: every strict value waits for the merchant's tick (5.5). */
function modelRows(reading: { items: DraftItem[]; texts: Map<string, string> }): DraftRow[] {
  return reading.items.map((item) => {
    const source = reading.texts.get(refKey(item.sourceRef));
    return { item, accepted: {}, ...(source === undefined ? {} : { source }) };
  });
}

/**
 * Whether a cut unit's or image's full-answer retry the import's cap refused (5.8) could never be
 * read in a fresh import: what the cut call charged and the retry's estimate together above the
 * whole cap. The store's budget refusing it is never the cap's fault.
 */
function capTooLow(
  reservation: ReserveStop,
  cutCharged: Decimal,
  retry: ExtractionCall,
  model: ImportModel,
): boolean {
  return reservation !== 'budget' && cutCharged.plus(retry.estimate).greaterThan(model.maxUsd);
}

/**
 * A draft kept when the import stopped part way (5.8): the rows read so far, the file being read
 * marked with why it stopped, the files after it `not_read`.
 */
function partialDraft(
  draft: ImportDraft,
  reading: { index: number; items: DraftItem[]; texts: Map<string, string> },
  reason: string,
  uploads: number,
): ImportDraft {
  // The parser's `too_large` is a whole file: a page the model cannot take at once is its own.
  const error = reason === 'too_large' ? 'page_too_large' : reason;
  const files = draft.files.map((file) =>
    file.index === reading.index ? { ...file, error } : file,
  );
  for (let index = reading.index + 1; index < uploads; index += 1) {
    files.push({ index, units: 0, images: 0, error: 'not_read' });
  }
  return { rows: [...draft.rows, ...modelRows(reading)], dropped: draft.dropped, files };
}
