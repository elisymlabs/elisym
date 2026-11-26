import { catalogRows } from '../lib/owner-catalog';
import type { StoreSession } from '../lib/store-session';
import { useProducts } from '../lib/use-products';
import { Notice } from './Notice';

interface Props {
  session: StoreSession;
}

export const REVIEW_EXPLAINED =
  "Your store's own products are marked sold out. Products another key of your owner edited last (in Askr, or an agent key) are left as they are: each keeps that key's version in your owner catalog, sold through another store of yours if you have one. This store cannot sign anything for another key, so its own versions are only dropped, never handed over.";
export const REVIEW_READING = 'Reading your products...';

/**
 * D5: what a store's removal does to each product of the owner catalog, shown
 * before the suspension (the only mode, `compromised`: the store's own events
 * are dropped, every other key's version stays).
 */
export function SuspendReview({ session }: Props) {
  const { products, catalog, problem } = useProducts(session.api);
  if (products === undefined) {
    return problem === undefined ? (
      <p className="text-13 text-text-2" role="status">
        {REVIEW_READING}
      </p>
    ) : (
      <Notice tone="error">{problem}</Notice>
    );
  }
  const rows = catalogRows(products, catalog);
  const own = rows.filter((row) => !row.foreign);
  const others = rows.filter((row) => row.foreign);
  return (
    <div id="suspend-review" className="flex flex-col gap-8">
      <p className="text-14 text-text-2">{REVIEW_EXPLAINED}</p>
      <div className="text-13 grid gap-12 sm:grid-cols-2">
        <div className="flex flex-col gap-4">
          <span className="font-medium">Marked sold out ({own.length})</span>
          <ul id="suspend-review-own" className="flex flex-col gap-2">
            {own.map((row) => (
              <li key={row.d} className="font-mono break-all">
                {row.d}
              </li>
            ))}
          </ul>
        </div>
        <div className="flex flex-col gap-4">
          <span className="font-medium">Left with another key ({others.length})</span>
          <ul id="suspend-review-others" className="flex flex-col gap-2">
            {others.map((row) => (
              <li key={row.d} className="font-mono break-all" title={row.effective?.author}>
                {row.d}
              </li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
}
