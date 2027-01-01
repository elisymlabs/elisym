import type { NostrEvent } from 'nostr-tools';
import { useCallback, useEffect, useState } from 'react';
import type { SessionDeps } from './deps';
import { type PayCoreStoreView, readPayCoreStoresWithEvents } from './paycore';

/** The owner's PayCore stores as the form offers them (C7 discovery). */
export type PayCoreChoices =
  | { state: 'reading' }
  | { state: 'failed'; retry: () => void }
  | {
      state: 'read';
      stores: PayCoreStoreView[];
      /** The owner's 30490s, deletions and the stores' profiles: the selling store is read from them. */
      events?: NostrEvent[];
      /** The owner they were read for. */
      owner?: string;
    };

/** Read the signed-in owner's PayCore stores from the Askr relay, with a retry on failure. */
export function usePayCoreChoices(deps: Pick<SessionDeps, 'reader' | 'signer' | 'now'>) {
  const [choices, setChoices] = useState<PayCoreChoices>({ state: 'reading' });
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((previous) => previous + 1), []);

  useEffect(() => {
    let current = true;
    const read = async () => {
      setChoices({ state: 'reading' });
      try {
        const read = await readPayCoreStoresWithEvents(deps.reader, deps.signer.pubkey, deps.now());
        if (current) {
          setChoices({
            state: 'read',
            stores: read.stores,
            events: read.events,
            owner: deps.signer.pubkey,
          });
        }
      } catch {
        if (current) {
          setChoices({ state: 'failed', retry });
        }
      }
    };
    void read();
    return () => {
      current = false;
    };
  }, [deps, attempt, retry]);

  return choices;
}
