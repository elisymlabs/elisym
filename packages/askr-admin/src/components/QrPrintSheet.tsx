import { createPortal } from 'react-dom';
import type { QrCode } from '../lib/storefront';
import { QrImage } from './QrImage';

interface Props {
  codes: readonly QrCode[];
  layout: 'tents' | 'stickers';
  storeName: string;
}

/**
 * What the browser prints (3, N4): table tents, one A6 page per code, or an A4 sheet of
 * stickers. Hidden on screen; a child of body of its own, so the print stylesheet shows only this,
 * in normal flow. Any script prints, as the browser draws the text.
 */
export function QrPrintSheet({ codes, layout, storeName }: Props) {
  return createPortal(
    <div className={`print-root print-sheet print-${layout}`} aria-hidden="true">
      {codes.map((code) => (
        <div key={code.id} className="print-code">
          {layout === 'tents' ? <p className="print-store">{storeName}</p> : null}
          <QrImage value={code.url} label={code.label} />
          <p className="print-label">{code.label}</p>
          {layout === 'tents' ? (
            <p className="print-hint">Scan for the menu and our assistant</p>
          ) : null}
        </div>
      ))}
    </div>,
    document.body,
  );
}
