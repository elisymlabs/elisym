import type { StoreSession } from '../lib/store-session';
import type { RefundableView, StoreView } from '../lib/types';
import { Notice } from './Notice';
import { RefundableItem } from './RefundableItem';

interface Props {
  session: StoreSession;
  view: StoreView;
  items: readonly RefundableView[];
  onAnswered: () => void;
}

export const REFUNDABLE_EXPLAINED =
  'These payments reached your wallet but matched no price your store offers: the buyer most likely used an old app that read a retired price. No order was filled. Refund each from your wallet, then record the refund here; or dismiss one you refunded some other way.';

/** D11: payments to the owner with no matching terms, each a refundable item until refunded or dismissed. */
export function RefundableSection({ session, view, items, onAnswered }: Props) {
  if (items.length === 0) {
    return null;
  }
  return (
    <section className="flex flex-col gap-8" aria-labelledby="refundable-heading">
      <h2 id="refundable-heading" className="text-16 font-semibold">
        Payments to refund
      </h2>
      <Notice tone="warn">{REFUNDABLE_EXPLAINED}</Notice>
      <ul id="refundable-list" className="flex flex-col">
        {items.map((item) => (
          <RefundableItem
            key={item.key}
            session={session}
            view={view}
            item={item}
            onAnswered={onAnswered}
          />
        ))}
      </ul>
    </section>
  );
}
