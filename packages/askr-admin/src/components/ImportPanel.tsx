import type { CatalogItemInput, FieldDefinition } from '@elisym/askr';
import { useCallback, useEffect, useState } from 'react';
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

/**
 * AI import (5): photos of a menu, PDFs, spreadsheets or pasted text become a draft the
 * merchant reviews row by row before anything is published. Strict values the source states
 * outright come ticked; the rest wait for a tick. Apply adds and updates; nothing is hidden
 * unless the whole catalog is replaced on purpose.
 */
export function ImportPanel({
  storefront,
  products,
  schemaFields,
  onApplied,
  pollMs = POLL_MS,
}: Props) {
  const [files, setFiles] = useState<File[]>([]);
  const [pasted, setPasted] = useState('');
  const [importId, setImportId] = useState<string | undefined>(keptImportId);
  const [view, setView] = useState<ImportView>();
  const [choices, setChoices] = useState<RowChoice[]>([]);
  const [replace, setReplace] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const strictFields = schemaFields.filter((field) => field.strict);

  const poll = useCallback(
    async (id: string) => {
      const read = await storefront.import(id);
      setView(read);
      if (read.status === 'ready' && read.draft !== null) {
        setChoices(
          read.draft.rows.map((row) => ({
            skip: false,
            match: undefined,
            strictValues: { ...row.accepted },
            complete: [],
            conflicts: {},
          })),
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
        if (live && (read.status === 'queued' || read.status === 'running')) {
          timer = setTimeout(() => void tick(), pollMs);
        }
      } catch (failure) {
        if (live) {
          setError(errorMessage(failure));
        }
      }
    };
    let timer = setTimeout(() => void tick(), 0);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [importId, poll, pollMs]);

  const start = async () => {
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
      keepImportId(created.id);
      setImportId(created.id);
      setFiles([]);
      setPasted('');
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };

  const finish = (message: string) => {
    keepImportId(undefined);
    setImportId(undefined);
    setView(undefined);
    setChoices([]);
    setReplace(false);
    setDone(message);
  };

  const apply = async () => {
    if (importId === undefined) {
      return;
    }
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
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };

  const discard = async () => {
    if (importId === undefined) {
      return;
    }
    setBusy(true);
    try {
      await storefront.discardImport(importId);
    } catch {
      // A draft already gone is gone either way.
    } finally {
      setBusy(false);
      finish('Import discarded.');
    }
  };

  const waiting = view?.status === 'queued' || view?.status === 'running';
  const updates = new Set(
    choices.flatMap((choice, index) => {
      const planned = view?.plan[index];
      const target = choice.match ?? (planned?.kind === 'update' ? planned.d : undefined);
      return choice.skip || target === undefined || choice.match === null ? [] : [target];
    }),
  );
  const hidden = products.filter((product) => !updates.has(product.d)).length;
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
            onChange={(event) =>
              setFiles([...(event.target.files ?? [])].slice(0, MAX_IMPORT_FILES))
            }
          />
          <textarea
            className="input min-h-96"
            aria-label="Or paste text"
            placeholder="Or paste your menu or price list here"
            value={pasted}
            onChange={(event) => setPasted(event.target.value)}
          />
          <div>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || (files.length === 0 && pasted.trim() === '')}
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
            ? `, ${view.ahead} import${view.ahead === 1 ? '' : 's'} ahead (about ${view.ahead * WORST_FILE_SECS} s at most per file)`
            : ''}
          ...
        </Notice>
      ) : null}
      {view?.status === 'failed' ? (
        <>
          <Notice tone="error">{FAILURES[view.error ?? ''] ?? 'The import failed.'}</Notice>
          <div>
            <button type="button" className="btn" onClick={() => finish('')}>
              Start over
            </button>
          </div>
        </>
      ) : null}
      {view?.status === 'ready' && view.draft !== null ? (
        <div className="flex flex-col gap-12">
          <p className="text-13 text-text-2">
            {view.draft.rows.length} products read
            {view.draft.dropped > 0 ? `, ${view.draft.dropped} lines skipped as unreadable` : ''}.
            Strict values marked (confirm) are only written once you tick them.
          </p>
          <ul className="flex flex-col gap-8">
            {view.draft.rows.map((row, index) => (
              <ImportReviewRow
                key={index}
                row={row}
                plan={view.plan[index]}
                choice={
                  choices[index] ?? {
                    skip: false,
                    match: undefined,
                    strictValues: {},
                    complete: [],
                    conflicts: {},
                  }
                }
                products={products}
                strictFields={strictFields}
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
            Replace the whole catalog (hides {hidden} product{hidden === 1 ? '' : 's'} not in this
            import)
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
      ) : null}
    </Section>
  );
}
