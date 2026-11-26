import { useEffect, useState } from 'react';
import type { SessionDeps } from '../lib/deps';
import { readOwnerProducts } from '../lib/store-data';
import { Notice } from './Notice';

interface Props {
  deps: Pick<SessionDeps, 'reader' | 'signer' | 'now'>;
  serverKey: string;
}

/** Titles named at most; the rest are counted. */
const MAX_NAMED = 5;

/**
 * The connector's products another writer edited since (in PayCore, say): the
 * owner catalog shows that version, and the connector no longer updates them
 * (D6). Advisory: a relay that does not answer leaves it out.
 */
export function ForeignEdits({ deps, serverKey }: Props) {
  const [titles, setTitles] = useState<string[]>([]);

  useEffect(() => {
    let current = true;
    const read = async () => {
      const products = await readOwnerProducts(
        deps.reader,
        deps.signer.pubkey,
        serverKey,
        deps.now(),
      );
      const overridden = new Set(products.overridden);
      return products.listings.filter((item) => overridden.has(item.d)).map((item) => item.title);
    };
    read()
      .then((found) => {
        if (current) {
          setTitles(found);
        }
      })
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [deps, serverKey]);

  if (titles.length === 0) {
    return null;
  }
  const named = titles.slice(0, MAX_NAMED).join(', ');
  const more = titles.length > MAX_NAMED ? ` and ${titles.length - MAX_NAMED} more` : '';
  return (
    <Notice tone="warn">
      Edited in PayCore, the connector no longer updates {titles.length === 1 ? 'it' : 'them'}:{' '}
      {named}
      {more}. The version edited there is the one shoppers see.
    </Notice>
  );
}
