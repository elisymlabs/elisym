import { buildCatalogRevocation } from '@elisym/askr';
import type { NostrEvent } from 'nostr-tools';
import { useState } from 'react';
import { type SessionDeps, postSigned } from '../lib/deps';
import { errorMessage } from '../lib/errors';
import { nextAuthDate } from '../lib/save';
import {
  type TakeOverChoice,
  type TakeOverMode,
  keyName,
  publishTakeOver,
  takeOverEntries,
  takeOverItems,
} from '../lib/take-over';
import { Notice } from './Notice';
import { Segmented } from './Segmented';
import { TakeOverReview } from './TakeOverReview';

interface Props {
  deps: SessionDeps;
  /** The catalog key being revoked (never the server key: that one is rotated). */
  writer: string;
  /** The owner catalog as read: authority, listings and deletions. */
  events: readonly NostrEvent[];
  writers: ReadonlySet<string>;
  /** Whether the server key can take products over now (an active store, its key authorized). */
  canRetire: boolean;
  names: ReadonlyMap<string, string>;
  newestAt: ReadonlyMap<string, number> | undefined;
  onDone: (message: string) => Promise<void>;
  onCancel: () => void;
}

const MODE_OPTIONS = [
  { value: 'retire', label: 'Retire' },
  { value: 'compromised', label: 'Compromised' },
] as const;

/**
 * Revoke a catalog key with a take-over (D5): Retire re-signs as the server key
 * every product whose version is this key's; Compromised drops its versions so
 * each falls back to the other writers', or to what the owner picks. The
 * revocation is signed only once every take-over product reached the relay; a
 * failure revokes nothing.
 */
export function RevokeWriter({
  deps,
  writer,
  events,
  writers,
  canRetire,
  names,
  newestAt,
  onDone,
  onCancel,
}: Props) {
  const [mode, setMode] = useState<TakeOverMode>(canRetire ? 'retire' : 'compromised');
  const [choices, setChoices] = useState<ReadonlyMap<string, TakeOverChoice>>(new Map());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const now = deps.now();
  const entries = takeOverEntries(events, writers, writer, now);
  const items = takeOverItems(entries, choices, mode);
  const needsServer = items.length > 0;

  const revoke = async () => {
    setBusy(true);
    setError('');
    try {
      if (needsServer && !canRetire) {
        throw new Error(
          'Askr cannot sign products for your store right now (the store is not active, or its server key is not authorized), so only the other versions can be used.',
        );
      }
      const taken = await publishTakeOver(deps.api, items);
      if (!taken.ok) {
        throw new Error(`Nothing was revoked: the take-over did not finish. ${taken.message}`);
      }
      const createdAt = nextAuthDate(writer, deps.now(), newestAt, deps.journal);
      const event = await deps.signer.signEvent(buildCatalogRevocation(writer, createdAt));
      await postSigned(deps, [event]);
      await onDone(
        items.length === 0
          ? 'Revoked. Its products fall back to your other keys.'
          : `Revoked. ${items.length} product${items.length === 1 ? ' is' : 's are'} now signed by Askr.`,
      );
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-12">
      <Segmented
        label="How this key leaves"
        value={mode}
        options={
          canRetire ? MODE_OPTIONS : MODE_OPTIONS.filter((option) => option.value !== 'retire')
        }
        onChange={(value) => setMode(value === 'retire' ? 'retire' : 'compromised')}
      />
      <Notice tone={mode === 'retire' ? 'info' : 'warn'}>
        {mode === 'retire'
          ? 'Retire: Askr signs the products below as they are now, so nothing changes for shoppers or in PayCore, then this key is revoked.'
          : "Compromised: this key's versions are dropped. Each product below falls back to your other keys' version, unless you keep this key's version or take it off sale."}
      </Notice>
      <TakeOverReview
        entries={entries}
        mode={mode}
        choices={choices}
        onChoose={(d, choice) => setChoices((current) => new Map(current).set(d, choice))}
        nameOf={(key) => keyName(names, key)}
        disabled={busy}
      />
      {error === '' ? null : <Notice tone="error">{error}</Notice>}
      <div className="flex gap-8">
        <button
          type="button"
          className="btn btn-danger"
          disabled={busy}
          onClick={() => void revoke()}
        >
          {needsServer ? 'Take over and revoke' : 'Revoke this key'}
        </button>
        <button type="button" className="btn" disabled={busy} onClick={onCancel}>
          Keep it
        </button>
      </div>
    </div>
  );
}
