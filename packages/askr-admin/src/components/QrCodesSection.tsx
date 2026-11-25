import { useCallback, useEffect, useState } from 'react';
import { errorMessage } from '../lib/errors';
import { download, qrPngBlob, qrSvgText } from '../lib/qr';
import type { QrCode, QrCodesView, StorefrontApi } from '../lib/storefront';
import { Notice } from './Notice';
import { QrImage } from './QrImage';
import { QrPrintSheet } from './QrPrintSheet';
import { Section } from './Section';

interface Props {
  storefront: StorefrontApi;
  /** The store's name, printed on table tents. */
  storeName: string;
}

const LABEL_CHARS = 40;

/**
 * QR codes (3): each prints a stable link, so a code on paper keeps working when the page's
 * address changes; opens and conversations per code for 30 days; print as table tents or a
 * sticker sheet through the browser's own print.
 */
export function QrCodesSection({ storefront, storeName }: Props) {
  const [view, setView] = useState<QrCodesView>();
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [layout, setLayout] = useState<'tents' | 'stickers'>('tents');

  const run = useCallback(async (work: () => Promise<QrCodesView>) => {
    setBusy(true);
    setError('');
    try {
      setView(await work());
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }, []);
  useEffect(() => {
    void run(() => storefront.qrCodes());
  }, [run, storefront]);

  const active = view?.codes.filter((code) => code.archivedAt === null) ?? [];
  const archived = view?.codes.filter((code) => code.archivedAt !== null) ?? [];
  const trimmed = label.trim();
  return (
    <Section
      title="QR codes"
      description={`Print them for tables, the door or flyers. Your plan has ${view?.max ?? 0}.`}
    >
      <div className="flex flex-wrap items-end gap-8">
        <label className="field grow" htmlFor="qr-label">
          <span className="field-label">New code</span>
          <input
            id="qr-label"
            className="input"
            value={label}
            maxLength={LABEL_CHARS}
            placeholder="Table 5"
            onChange={(event) => setLabel(event.target.value)}
          />
        </label>
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy || trimmed === '' || active.length >= (view?.max ?? 0)}
          onClick={() =>
            void run(async () => {
              const next = await storefront.createQrCode(trimmed);
              setLabel('');
              return next;
            })
          }
        >
          Add code
        </button>
      </div>
      {error === '' ? null : <Notice tone="error">{error}</Notice>}
      {active.length === 0 ? null : (
        <ul className="flex flex-col gap-12">
          {active.map((code) => (
            <QrRow
              key={code.id}
              code={code}
              busy={busy}
              onRename={(next) => void run(() => storefront.renameQrCode(code.id, next))}
              onArchive={() => void run(() => storefront.archiveQrCode(code.id, true))}
            />
          ))}
        </ul>
      )}
      {archived.length === 0 ? null : (
        <div className="flex flex-col gap-6">
          <h3 className="text-14 font-semibold">Archived</h3>
          {archived.map((code) => (
            <div key={code.id} className="text-13 flex items-center gap-8">
              <span>{code.label}</span>
              <button
                type="button"
                className="btn"
                aria-label={`Restore ${code.label}`}
                disabled={busy}
                onClick={() => void run(() => storefront.archiveQrCode(code.id, false))}
              >
                Restore
              </button>
            </div>
          ))}
        </div>
      )}
      {active.length === 0 ? null : (
        <div className="flex flex-wrap items-center gap-8">
          <select
            className="input w-auto"
            aria-label="Print layout"
            value={layout}
            onChange={(event) =>
              setLayout(event.target.value === 'stickers' ? 'stickers' : 'tents')
            }
          >
            <option value="tents">Table tents (A6, one per page)</option>
            <option value="stickers">Stickers (A4 sheet)</option>
          </select>
          <button type="button" className="btn" onClick={() => globalThis.print()}>
            Print
          </button>
        </div>
      )}
      <QrPrintSheet codes={active} layout={layout} storeName={storeName} />
    </Section>
  );
}

interface RowProps {
  code: QrCode;
  busy: boolean;
  onRename: (label: string) => void;
  onArchive: () => void;
}

/** One code: its image, name, numbers and actions. */
function QrRow({ code, busy, onRename, onArchive }: RowProps) {
  const [name, setName] = useState(code.label);
  const file = code.label.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/gu, '') || code.id;
  return (
    <li className="flex flex-wrap items-center gap-12">
      <QrImage value={code.url} size={72} label={`QR code ${code.label}`} />
      <div className="flex grow flex-col gap-4">
        <input
          className="input"
          aria-label={`Name of code ${code.label}`}
          value={name}
          maxLength={LABEL_CHARS}
          onChange={(event) => setName(event.target.value)}
        />
        <span className="text-12 text-text-2">
          {code.opens} opens, {code.conversations} conversations in 30 days
        </span>
      </div>
      <div className="flex flex-wrap gap-6">
        <button
          type="button"
          className="btn"
          aria-label={`Rename ${code.label}`}
          disabled={busy || name.trim() === '' || name.trim() === code.label}
          onClick={() => onRename(name.trim())}
        >
          Rename
        </button>
        <button
          type="button"
          className="btn"
          aria-label={`SVG of ${code.label}`}
          onClick={() =>
            download(new Blob([qrSvgText(code.url)], { type: 'image/svg+xml' }), `${file}.svg`)
          }
        >
          SVG
        </button>
        <button
          type="button"
          className="btn"
          aria-label={`PNG of ${code.label}`}
          onClick={() =>
            void qrPngBlob(code.url).then((blob) => {
              if (blob !== null) {
                download(blob, `${file}.png`);
              }
            })
          }
        >
          PNG
        </button>
        <button
          type="button"
          className="btn"
          aria-label={`Archive ${code.label}`}
          disabled={busy}
          onClick={onArchive}
        >
          Archive
        </button>
      </div>
    </li>
  );
}
