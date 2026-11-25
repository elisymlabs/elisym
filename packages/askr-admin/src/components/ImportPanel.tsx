import type { CatalogItemInput, FieldDefinition } from '@elisym/askr';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../lib/api';
import { errorMessage } from '../lib/errors';
import {
  IMPORT_ACCEPT,
  MAX_IMPORT_BYTES,
  MAX_IMPORT_FILES,
  importBytes,
} from '../lib/import-files';
import type { ApplyRow, ImportView, StorefrontApi } from '../lib/storefront';
import { keepImportId, keptImportId } from '../lib/tab-session';
import { ImportReviewRow, type RowChoice } from './ImportReviewRow';
import { Notice } from './Notice';
import { Section } from './Section';

interface Props {
  storefront: StorefrontApi;
  /** The store's owner key (hex): the tab keeps a running import per store. */
  store: string;
  products: readonly CatalogItemInput[];
  schemaFields: readonly FieldDefinition[];
  /** Read the catalog again once an import is applied. */
  onApplied: () => void;
  /** How often a running import is read again; tests shorten it. */
  pollMs?: number;
}

const POLL_MS = 3_000;
const WORST_FILE_SECS = 30;

const FAILURES: Readonly<Record<string, string>> = {
  budget: 'This month’s import budget ran out. It starts again with your next billing month.',
  import_unavailable:
    'Reading photos, PDFs and spreadsheets is not available right now. An Askr CSV still imports.',
  extraction_failed: 'The files could not be read. Try clearer photos or another file.',
  interrupted: 'The import stopped. Start it again.',
  store_not_served: 'Your store is loading on the server. Start the import again in a minute.',
};

/** Why one file of an import was not read (the server's `draft.files[].error`). */
const FILE_ERRORS: Readonly<Record<string, string>> = {
  missing: 'was not found on the server any more. Start a new import with it.',
  too_many_pages: 'has more than 10 pages. Split it, or send the pages that list products.',
  too_large: 'is too large to read.',
  timeout: 'took too long to read.',
  bad_type: 'is not a photo, PDF, spreadsheet or text file.',
};

/** Why Apply refused a row (the server's `import_rows` problems). */
const ROW_PROBLEMS: Readonly<Record<string, string>> = {
  no_such_product:
    'The product it updates is not in your catalog any more: pick another, or make it new.',
  same_product_twice: 'Another row updates the same product: skip one, or make one new.',
  value_not_in_draft: 'A ticked value is not one the import read: clear its box.',
  no_price: 'A new product needs a price: skip it, or have it update an existing product.',
  d_taken:
    'Its new ID is one a product you have already uses: have it update that product, or skip it.',
  strict_lost:
    'The product it updates lost part of a safety field: set that field in the product first, then apply, or skip the row.',
};

/** What an import that can no longer be reviewed says, by its status. */
const CLOSED: Readonly<Record<string, string>> = {
  applied: 'This import was applied already.',
  discarded: 'This import was discarded.',
  expired: 'This import expired before it was applied.',
  ready: 'This import’s draft could not be read.',
};

const GONE = 'That import is gone. Start a new one.';
const NOT_READY =
  'This import cannot be applied any more: it was applied, discarded or expired meanwhile.';

const EMPTY_CHOICE: RowChoice = {
  skip: false,
  match: undefined,
  strictValues: {},
  complete: [],
  conflicts: {},
};

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/** The `import_rows` problems of a refused Apply, by row index. */
function rowProblemsOf(failure: unknown): Record<number, string> {
  if (!(failure instanceof ApiError) || failure.code !== 'import_rows') {
    return {};
  }
  const { problems } = failure.detail;
  if (!Array.isArray(problems)) {
    return {};
  }
  const byRow: Record<number, string> = {};
  for (const problem of problems) {
    if (typeof problem !== 'object' || problem === null) {
      continue;
    }
    const index: unknown = Reflect.get(problem, 'index');
    const code: unknown = Reflect.get(problem, 'error');
    if (typeof index === 'number' && typeof code === 'string') {
      byRow[index] = ROW_PROBLEMS[code] ?? 'This row cannot be applied.';
    }
  }
  return byRow;
}

function isGone(failure: unknown): boolean {
  return failure instanceof ApiError && failure.code === 'not_found';
}

/** The server's "not ready" for an import that is no longer a draft (409, not 503). */
function isClosed(failure: unknown): boolean {
  return failure instanceof ApiError && failure.code === 'not_ready' && failure.status === 409;
}

/**
 * AI import (5): photos of a menu, PDFs, spreadsheets or pasted text become a draft the
 * merchant reviews row by row before anything is published. Strict values the source states
 * outright come ticked; the rest wait for a tick. Apply adds and updates; nothing is hidden
 * unless the whole catalog is replaced on purpose.
 */
export function ImportPanel({
  storefront,
  store,
  products,
  schemaFields,
  onApplied,
  pollMs = POLL_MS,
}: Props) {
  const [files, setFiles] = useState<File[]>([]);
  const [pasted, setPasted] = useState('');
  const [importId, setImportId] = useState<string | undefined>(() => keptImportId(store));
  const [view, setView] = useState<ImportView>();
  const [choices, setChoices] = useState<RowChoice[]>([]);
  const [problems, setProblems] = useState<Record<number, string>>({});
  const [replace, setReplace] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  /** An Apply or Discard on its way: a second press before the first re-renders does nothing. */
  const acting = useRef(false);
  const strictFields = schemaFields.filter((field) => field.strict);

  const finish = useCallback(
    (message: string) => {
      keepImportId(store, undefined);
      setImportId(undefined);
      setView(undefined);
      setChoices([]);
      setProblems({});
      setReplace(false);
      setError('');
      setDone(message);
    },
    [store],
  );

  const poll = useCallback(
    async (id: string) => {
      const read = await storefront.import(id);
      setView(read);
      if (read.status === 'ready' && read.draft !== null) {
        setChoices(
          read.draft.rows.map((row) => ({ ...EMPTY_CHOICE, strictValues: { ...row.accepted } })),
        );
      }
      return read;
    },
    [storefront],
  );

  useEffect(() => {
    if (importId === undefined) {
      return;
    }
    let live = true;
    const tick = async () => {
      try {
        const read = await poll(importId);
        if (live) {
          setError('');
        }
        if (live && (read.status === 'queued' || read.status === 'running')) {
          timer = setTimeout(() => void tick(), pollMs);
        }
      } catch (failure) {
        if (!live) {
          return;
        }
        if (isGone(failure)) {
          finish(GONE);
          return;
        }
        // A read that did not get through is tried again: the import runs on regardless.
        setError(errorMessage(failure));
        timer = setTimeout(() => void tick(), pollMs);
      }
    };
    let timer = setTimeout(() => void tick(), 0);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [importId, poll, pollMs, finish]);

  const sourceCount = files.length + (pasted.trim() === '' ? 0 : 1);
  const tooMany = sourceCount > MAX_IMPORT_FILES;

  const start = async () => {
    if (tooMany) {
      return;
    }
    setBusy(true);
    setError('');
    setDone('');
    try {
      const sources: Uint8Array[] = [];
      for (const file of files) {
        const read = await importBytes(file);
        if ('error' in read) {
          setError(read.error);
          return;
        }
        sources.push(read.bytes);
      }
      if (pasted.trim() !== '') {
        sources.push(new TextEncoder().encode(pasted));
      }
      if (sources.reduce((sum, bytes) => sum + bytes.length, 0) > MAX_IMPORT_BYTES) {
        setError('Use at most 40 MB in all.');
        return;
      }
      const uploads: string[] = [];
      for (const bytes of sources) {
        uploads.push((await storefront.uploadFile(bytes)).id);
      }
      const created = await storefront.createImport(uploads);
      keepImportId(store, created.id);
      setImportId(created.id);
      setFiles([]);
      setPasted('');
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };

  const apply = async () => {
    if (importId === undefined || acting.current) {
      return;
    }
    acting.current = true;
    const rows: ApplyRow[] = choices.map((choice, index) => ({
      index,
      ...(choice.skip ? { skip: true } : {}),
      ...(choice.match === undefined ? {} : { match: choice.match }),
      decisions: {
        strictValues: choice.strictValues,
        complete: choice.complete,
        conflicts: choice.conflicts,
      },
    }));
    setBusy(true);
    setError('');
    try {
      await storefront.applyImport(importId, rows, replace);
      finish('The import is being published. Products update in a minute.');
      onApplied();
    } catch (failure) {
      setProblems(rowProblemsOf(failure));
      if (isGone(failure)) {
        finish(GONE);
      } else if (isClosed(failure)) {
        setError(NOT_READY);
        // Read it again: the panel then shows how it ended, with Start over.
        void poll(importId).catch(() => undefined);
      } else if (failure instanceof ApiError && failure.code === 'not_ready') {
        setError('Your store is loading on the server. Apply again in a minute.');
      } else {
        setError(errorMessage(failure));
      }
    } finally {
      acting.current = false;
      setBusy(false);
    }
  };

  const discard = async () => {
    if (importId === undefined || acting.current) {
      return;
    }
    acting.current = true;
    setBusy(true);
    setError('');
    try {
      await storefront.discardImport(importId);
      finish('Import discarded.');
    } catch (failure) {
      // Already applied, discarded or gone: nothing is left to discard.
      if (isGone(failure) || isClosed(failure)) {
        finish('Import discarded.');
      } else {
        setError(errorMessage(failure));
      }
    } finally {
      acting.current = false;
      setBusy(false);
    }
  };

  const waiting = view?.status === 'queued' || view?.status === 'running';
  const draft = view?.status === 'ready' ? view.draft : null;
  const updates = new Set(
    choices.flatMap((choice, index) => {
      const planned = view?.plan[index];
      const target = choice.match ?? (planned?.kind === 'update' ? planned.d : undefined);
      return choice.skip || target === undefined || choice.match === null ? [] : [target];
    }),
  );
  const hidden = products.filter(
    (product) => product.visibility !== 'hidden' && !updates.has(product.d),
  ).length;
  const fileErrors = (draft?.files ?? []).flatMap((file) =>
    file.error === undefined
      ? []
      : [`File ${file.index + 1} ${FILE_ERRORS[file.error] ?? 'could not be read.'}`],
  );
  let closed = '';
  if (view !== undefined && !waiting && draft === null && view.status !== 'failed') {
    closed = CLOSED[view.status] ?? GONE;
  }
  // Every state with no review and nothing running offers a way back to a new import.
  const stuck =
    importId !== undefined && !waiting && draft === null && (view !== undefined || error !== '');
  return (
    <Section
      title="Import"
      description="Photos of a menu, a PDF, a spreadsheet or pasted text: the assistant reads them into products you check before anything is published."
    >
      {done === '' ? null : <Notice tone="success">{done}</Notice>}
      {error === '' ? null : <Notice tone="error">{error}</Notice>}
      {importId === undefined ? (
        <div className="flex flex-col gap-12">
          <input
            type="file"
            multiple
            accept={IMPORT_ACCEPT}
            aria-label="Files to import"
            onChange={(event) => setFiles([...(event.target.files ?? [])])}
          />
          <textarea
            className="input min-h-96"
            aria-label="Or paste text"
            placeholder="Or paste your menu or price list here"
            value={pasted}
            onChange={(event) => setPasted(event.target.value)}
          />
          {tooMany ? (
            <Notice tone="error">
              One import reads at most {MAX_IMPORT_FILES} files, pasted text counting as one: you
              have {sourceCount}. Pick fewer.
            </Notice>
          ) : null}
          <div>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || sourceCount === 0 || tooMany}
              onClick={() => void start()}
            >
              {busy ? 'Uploading...' : 'Read these'}
            </button>
          </div>
        </div>
      ) : null}
      {waiting ? (
        <Notice tone="info">
          Reading your files
          {view.ahead > 0
            ? `, ${plural(view.ahead, 'import')} ahead (about ${view.ahead * WORST_FILE_SECS} s at most per file)`
            : ''}
          ...
        </Notice>
      ) : null}
      {view?.status === 'failed' ? (
        <Notice tone="error">{FAILURES[view.error ?? ''] ?? 'The import failed.'}</Notice>
      ) : null}
      {closed === '' ? null : <Notice tone="info">{closed}</Notice>}
      {stuck ? (
        <div>
          <button type="button" className="btn" onClick={() => finish('')}>
            Start over
          </button>
        </div>
      ) : null}
      {draft === null ? null : (
        <div className="flex flex-col gap-12">
          <p className="text-13 text-text-2">
            {plural(draft.rows.length, 'product')} read
            {draft.dropped > 0 ? `, ${draft.dropped} lines skipped as unreadable` : ''}. Strict
            values marked (confirm) are only written once you tick them.
          </p>
          {fileErrors.length === 0 ? null : (
            <Notice tone="warn">
              <ul>
                {fileErrors.map((message) => (
                  <li key={message}>{message}</li>
                ))}
              </ul>
            </Notice>
          )}
          <ul className="flex flex-col gap-8">
            {draft.rows.map((row, index) => (
              <ImportReviewRow
                key={index}
                index={index}
                row={row}
                plan={view?.plan[index]}
                choice={choices[index] ?? EMPTY_CHOICE}
                products={products}
                strictFields={strictFields}
                {...(problems[index] === undefined ? {} : { problem: problems[index] })}
                onChange={(next) =>
                  setChoices((current) =>
                    current.map((choice, position) => (position === index ? next : choice)),
                  )
                }
              />
            ))}
          </ul>
          <label className="text-13 flex items-center gap-6">
            <input
              type="checkbox"
              checked={replace}
              onChange={(event) => setReplace(event.target.checked)}
            />
            Replace the whole catalog (hides {plural(hidden, 'product')} not in this import)
          </label>
          <div className="flex flex-wrap gap-8">
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() => void apply()}
            >
              {busy ? 'Publishing...' : 'Apply'}
            </button>
            <button type="button" className="btn" disabled={busy} onClick={() => void discard()}>
              Discard
            </button>
          </div>
        </div>
      )}
    </Section>
  );
}
