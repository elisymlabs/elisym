import type { ReactNode } from 'react';
import { npubOf } from '../lib/signer';
import type { WriterEntry } from '../lib/take-over';
import { Notice } from './Notice';

interface Props {
  entry: WriterEntry;
  /** What the store uses this key for now, if anything. */
  uses: string[];
  isServerKey: boolean;
  /** The owner kept it in the inventory, on this device. */
  kept: boolean;
  now: number;
  busy: boolean;
  onKeep: () => void;
  onRevoke: () => void;
  /** The revoke review, while open for this key. */
  revoking?: ReactNode;
}

/** Writers lapsing within this many seconds get a warning (an expiring 30497, D5). */
const EXPIRY_WARNING_SECS = 14 * 24 * 60 * 60;

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/**
 * One key that writes the owner catalog: what it is, what it wrote, and keep or
 * revoke. A PayCore store and the server key are not revoked here.
 */
export function WriterRow({
  entry,
  uses,
  isServerKey,
  kept,
  now,
  busy,
  onKeep,
  onRevoke,
  revoking,
}: Props) {
  const kinds: string[] = [];
  if (entry.catalogKey) {
    kinds.push('catalog key');
  }
  if (entry.storeKey) {
    kinds.push('PayCore store');
  }
  let note: ReactNode = null;
  if (entry.storeKey) {
    note = (
      <Notice tone="info">
        A PayCore store writes your catalog through PayCore for as long as its store authorization
        is active
        {entry.catalogKey ? ', so revoking its catalog key here would not take it out' : ''}. Remove
        or replace the store in PayCore to stop it writing.
      </Notice>
    );
  } else if (isServerKey) {
    note = (
      <Notice tone="info">
        Askr signs your admin, CSV and connector products with this key. Rotate it, or revoke it as
        compromised, under Catalog key rotation below.
      </Notice>
    );
  }
  const expiry =
    entry.expiresAt === undefined
      ? null
      : new Date(entry.expiresAt * 1000).toISOString().slice(0, 10);
  const canRevoke = !entry.storeKey && !isServerKey && revoking === undefined;
  return (
    <li className="flex flex-col gap-10 px-14 py-12">
      <div className="flex flex-wrap items-center justify-between gap-8">
        <div className="flex min-w-0 flex-col gap-2">
          <span className="text-13 truncate font-mono">{npubOf(entry.key)}</span>
          <span className="text-12 text-text-3">{[...kinds, ...uses].join(', ')}</span>
          <span className="text-12 text-text-3">
            Shown for {plural(entry.listed, 'product')}; has versions of{' '}
            {plural(entry.versions, 'product')}.
          </span>
        </div>
        <span className="flex gap-8">
          {kept || isServerKey || entry.versions === 0 ? null : (
            <button type="button" className="btn btn-sm" disabled={busy} onClick={onKeep}>
              Keep
            </button>
          )}
          {canRevoke ? (
            <button
              type="button"
              className="btn btn-ghost btn-danger btn-sm"
              disabled={busy}
              onClick={onRevoke}
            >
              Revoke
            </button>
          ) : null}
        </span>
      </div>
      {expiry === null || entry.expiresAt === undefined ? null : (
        <Notice tone={entry.expiresAt - now < EXPIRY_WARNING_SECS ? 'warn' : 'info'}>
          {entry.expiresAt <= now
            ? `Its authorization expired on ${expiry}: it no longer writes your catalog.`
            : `Its authorization expires on ${expiry}. Its products leave your catalog then, unless you authorize it again before.`}
        </Notice>
      )}
      {note}
      {revoking ?? null}
    </li>
  );
}
