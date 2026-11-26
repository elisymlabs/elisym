import { useState } from 'react';
import { errorMessage } from '../lib/errors';
import {
  type CatalogRow,
  EDITED_ELSEWHERE,
  LOAD_CURRENT,
  pendingText,
  staleText,
} from '../lib/owner-catalog';
import type { StoreSession } from '../lib/store-session';
import { BUTTON_SECONDARY, BUTTON_TEXT } from '../styles';
import { Notice } from './Notice';

interface Props {
  session: StoreSession;
  row: CatalogRow;
  /** Whether another product is being changed: one change at a time. */
  locked: boolean;
  onEdit: () => void;
  /** Edit from the product's current version (another key's newer one). */
  onLoadCurrent: () => void;
  /** The server's delete outcome, as it answered it. */
  onDeleted: (outcome: string) => void;
}

export const DELETE_EXPLAINED =
  'A product never published is removed. One with a published listing or orders stays in your store, off sale: its orders need it.';
export const NO_DRAFT_NOTE =
  'Made with another key of your owner (Askr, or an agent key). Editing it here saves a PayCore copy made from this version.';

/** What the row shows of a product: another key's version when it is the effective one, else the draft. */
function shown(row: CatalogRow): { title: string; price: string } {
  const { draft, effective } = row;
  if (row.foreign && effective?.status === 'listed') {
    const price =
      effective.price?.currency === 'USD'
        ? `$${effective.price.amount}`
        : `${effective.price?.amount ?? ''} ${effective.price?.currency ?? ''}`.trim();
    return { title: effective.title ?? row.d, price };
  }
  if (draft !== undefined) {
    return { title: draft.title, price: `$${draft.priceUsd}` };
  }
  return {
    title: effective?.title ?? row.d,
    price: effective?.priceUsd === undefined ? '' : `$${effective.priceUsd}`,
  };
}

/**
 * One product: its title, price and state, a badge when another key of the
 * owner edited it last ("Edited in Askr"), with edit and a confirmed delete of
 * the store's own copy. A copy older than another key's version says so and
 * offers to load the current version; a version another key dated ahead is
 * warned of.
 */
export function ProductItem({ session, row, locked, onEdit, onLoadCurrent, onDeleted }: Props) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const { title, price } = shown(row);
  const removed = row.effective?.status === 'removed';

  const remove = async () => {
    setBusy(true);
    setProblem(undefined);
    try {
      const answer = await session.api.deleteProduct(row.d);
      setConfirming(false);
      onDeleted(answer.outcome);
    } catch (error) {
      setProblem(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <li className="border-line flex flex-col gap-8 border-b pb-12">
      <div className="flex flex-wrap items-center justify-between gap-8">
        <div className="flex min-w-0 flex-col">
          <span className="text-14 flex flex-wrap items-center gap-8 font-medium break-words">
            {title}
            {row.foreign ? (
              <span
                className="bg-blue-bg text-blue rounded-6 text-12 px-6 py-2 font-normal"
                title={row.effective?.author}
              >
                {EDITED_ELSEWHERE}
              </span>
            ) : null}
          </span>
          <span className="text-13 text-text-2 font-mono break-all">
            {row.d}
            {price === '' ? '' : ` - ${price}`} - {row.onSale ? 'on sale' : 'off sale'}
            {removed ? ' (removed)' : ''}
          </span>
        </div>
        <div className="flex gap-8">
          <button
            type="button"
            className={BUTTON_SECONDARY}
            disabled={locked || busy}
            onClick={row.draft === undefined ? onLoadCurrent : onEdit}
          >
            Edit
          </button>
          {row.draft === undefined ? null : (
            <button
              type="button"
              className={BUTTON_SECONDARY}
              disabled={locked || busy || confirming}
              onClick={() => setConfirming(true)}
            >
              Delete
            </button>
          )}
        </div>
      </div>
      {row.draft === undefined ? <p className="text-13 text-text-2">{NO_DRAFT_NOTE}</p> : null}
      {row.stale ? (
        <div className="flex flex-col gap-8">
          <Notice tone="warn">{staleText(row.d, row.effective?.author)}</Notice>
          <div>
            <button
              type="button"
              className={BUTTON_SECONDARY}
              disabled={locked || busy}
              onClick={onLoadCurrent}
            >
              {LOAD_CURRENT}
            </button>
          </div>
        </div>
      ) : null}
      {row.pending.map((version) => (
        <Notice key={`${version.author}:${version.createdAt}`} tone="warn">
          {pendingText(version)}
        </Notice>
      ))}
      {confirming ? (
        <div className="flex flex-col gap-8">
          <Notice tone="warn">{DELETE_EXPLAINED}</Notice>
          <div className="flex items-center gap-12">
            <button
              type="button"
              className={BUTTON_SECONDARY}
              disabled={busy}
              onClick={() => void remove()}
            >
              Confirm delete
            </button>
            <button
              type="button"
              className={BUTTON_TEXT}
              disabled={busy}
              onClick={() => setConfirming(false)}
            >
              Keep it
            </button>
          </div>
        </div>
      ) : null}
      {problem === undefined ? null : <Notice tone="error">{problem}</Notice>}
    </li>
  );
}
