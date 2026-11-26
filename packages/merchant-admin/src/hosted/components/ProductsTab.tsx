import { type ReactNode, useRef, useState } from 'react';
import { errorMessage } from '../lib/errors';
import {
  type CatalogRow,
  PRICE_AUTHORITY,
  basedOnFor,
  catalogRows,
  recordFromEffective,
} from '../lib/owner-catalog';
import type { StoreSession } from '../lib/store-session';
import type { CatalogReadOnly, PendingVersion, ProductRecord, StoreView } from '../lib/types';
import { useProducts } from '../lib/use-products';
import { BUTTON_SECONDARY } from '../styles';
import { CsvImport } from './CsvImport';
import { Notice } from './Notice';
import { ProductEditor } from './ProductEditor';
import { ProductItem } from './ProductItem';

interface Props {
  session: StoreSession;
  view: StoreView;
  onChanged: () => void;
}

export const PRODUCT_SAVED = 'Product saved.';
export const PRODUCT_REMOVED = 'The product was removed.';
export const PRODUCT_STOPPED =
  'The product has a published listing or orders, so it stays in your store, off sale.';
export const PRODUCT_DELETED = 'The product was deleted or taken off sale.';
export const NO_PRODUCTS = 'No products yet. Add one, or import a CSV file.';
export const CURRENT_UNREADABLE =
  'The current version of this product could not be read from the relays just now, so it was not loaded. Retry in a moment.';

const DELETE_OUTCOMES: Readonly<Record<string, string>> = {
  removed: PRODUCT_REMOVED,
  stopped: PRODUCT_STOPPED,
};

/** The server's delete outcome, in a fixed sentence; an unknown one gets the plain one. */
function deleteOutcomeText(outcome: string): string {
  return (
    (Object.hasOwn(DELETE_OUTCOMES, outcome) ? DELETE_OUTCOMES[outcome] : undefined) ??
    PRODUCT_DELETED
  );
}

type Editing =
  | { kind: 'new' }
  | {
      kind: 'edit';
      product: ProductRecord;
      readOnly: CatalogReadOnly | undefined;
      /** The draft is older than this key's version (not published until loaded from it). */
      staleAuthor: string | undefined;
      pending: PendingVersion[];
    };

/** The editor over a row's own draft: based on the effective version unless the draft is older than it. */
function editDraft(row: CatalogRow, draft: ProductRecord): Editing {
  const basedOn = basedOnFor(row);
  return {
    kind: 'edit',
    product: { ...draft, ...(basedOn === undefined ? {} : { basedOn }) },
    readOnly: row.effective?.readOnly,
    staleAuthor: row.stale ? row.effective?.author : undefined,
    pending: row.pending,
  };
}

/**
 * The store's products as its owner catalog sells them: the store's drafts and
 * other keys' products ("Edited in Askr"), with the editor, delete, CSV
 * import, and how many are on sale of the cap.
 */
export function ProductsTab({ session, view, onChanged }: Props) {
  const { products, catalog, problem, reload } = useProducts(session.api);
  const [editing, setEditing] = useState<Editing | undefined>(undefined);
  const [importing, setImporting] = useState(false);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const [loadProblem, setLoadProblem] = useState<string | undefined>(undefined);
  const loads = useRef(0);
  const cap = view.maxProducts ?? session.meta.pendingMaxProducts;
  const rows = products === undefined ? undefined : catalogRows(products, catalog);
  const onSale = rows?.filter((row) => row.onSale).length ?? 0;
  const sellsCatalog = catalog?.enabled === true || session.meta.catalog;

  /** Edit `row` from its current version, read again: another key's edit is the base. */
  const loadCurrent = async (row: CatalogRow) => {
    loads.current += 1;
    const load = loads.current;
    setNotice(undefined);
    setLoadProblem(undefined);
    let effective = row.effective;
    let pending = row.pending;
    try {
      const answer = await session.api.product(row.d);
      effective = answer.catalog?.effective ?? effective;
      pending = answer.catalog?.pending ?? pending;
    } catch (error) {
      if (load === loads.current) {
        setLoadProblem(errorMessage(error));
      }
      return;
    }
    if (load !== loads.current) {
      return;
    }
    if (effective === undefined || effective.id === undefined) {
      if (row.draft !== undefined) {
        setEditing(editDraft(row, row.draft));
      }
      return;
    }
    // The watcher's cache names the version but not its fields: never edit "from" text not seen.
    if (effective.status === undefined) {
      setLoadProblem(CURRENT_UNREADABLE);
      return;
    }
    setEditing({
      kind: 'edit',
      product: recordFromEffective(effective, row.draft),
      readOnly: effective.readOnly,
      staleAuthor: undefined,
      pending,
    });
  };

  const changed = (text: string | undefined) => {
    setNotice(text);
    reload();
    onChanged();
  };

  let list: ReactNode;
  if (rows === undefined) {
    list =
      problem === undefined ? <p className="text-13 text-text-2">Loading products...</p> : null;
  } else if (rows.length === 0) {
    list = <p className="text-13 text-text-2">{NO_PRODUCTS}</p>;
  } else {
    list = (
      <ul id="product-list" className="flex flex-col gap-12">
        {rows.map((row) => (
          <ProductItem
            key={row.d}
            session={session}
            row={row}
            locked={editing !== undefined || importing}
            onEdit={() => {
              setNotice(undefined);
              if (row.draft !== undefined) {
                setEditing(editDraft(row, row.draft));
              }
            }}
            onLoadCurrent={() => void loadCurrent(row)}
            onDeleted={(outcome) => changed(deleteOutcomeText(outcome))}
          />
        ))}
      </ul>
    );
  }
  const editingRow =
    editing?.kind === 'edit' ? rows?.find((row) => row.d === editing.product.d) : undefined;

  return (
    <div className="flex flex-col gap-24">
      <div className="flex flex-wrap items-center justify-between gap-12">
        <p id="product-cap" className="text-14">
          On sale: {onSale} of the {cap} your plan allows.
        </p>
        <button
          type="button"
          className={BUTTON_SECONDARY}
          disabled={products === undefined || editing !== undefined || importing}
          onClick={() => {
            setNotice(undefined);
            setEditing({ kind: 'new' });
          }}
        >
          Add product
        </button>
      </div>
      {sellsCatalog ? <Notice tone="info">{PRICE_AUTHORITY}</Notice> : null}
      {problem === undefined ? null : <Notice tone="error">{problem}</Notice>}
      {loadProblem === undefined ? null : <Notice tone="error">{loadProblem}</Notice>}
      {notice === undefined ? null : <Notice tone="info">{notice}</Notice>}
      {editing === undefined ? null : (
        <ProductEditor
          key={
            editing.kind === 'edit' ? `${editing.product.d}:${editing.product.basedOn ?? ''}` : ''
          }
          session={session}
          product={editing.kind === 'edit' ? editing.product : undefined}
          takenIds={(rows ?? []).map((row) => row.d)}
          {...(editing.kind === 'edit' && editing.readOnly !== undefined
            ? { readOnly: editing.readOnly }
            : {})}
          {...(editing.kind === 'edit' && editing.staleAuthor !== undefined
            ? { staleAuthor: editing.staleAuthor }
            : {})}
          pending={editing.kind === 'edit' ? editing.pending : []}
          {...(editingRow === undefined
            ? {}
            : { onLoadCurrent: () => void loadCurrent(editingRow) })}
          onSaved={() => {
            setEditing(undefined);
            changed(PRODUCT_SAVED);
          }}
          onCancel={() => setEditing(undefined)}
        />
      )}
      {list}
      <CsvImport
        session={session}
        locked={editing !== undefined || importing}
        rows={rows ?? []}
        onBusy={setImporting}
        onImported={() => changed(undefined)}
      />
    </div>
  );
}
