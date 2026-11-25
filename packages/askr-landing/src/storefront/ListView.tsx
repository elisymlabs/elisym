import type { ListLine, VisitorList } from '@elisym/askr-widget';
import Decimal from 'decimal.js-light';
import { useState } from 'react';
import { priceText } from './price';

interface Props {
  list: VisitorList;
  lines: readonly ListLine[];
  /** The store shows the list's total (Q3). */
  showTotal: boolean;
  onClose: () => void;
}

/**
 * The visitor's selection (6): quantities, the total of one-off prices (subscriptions are left out
 * and said so), and a large "show to staff" view. It never leaves this browser.
 */
export function ListView({ list, lines, showTotal, onClose }: Props) {
  const [forStaff, setForStaff] = useState(false);
  const once = lines.filter((line) => line.frequency === undefined);
  const currencies = new Set(once.map((line) => line.currency));
  const total = once.reduce(
    (sum, line) => sum.plus(new Decimal(line.amount).times(line.quantity)),
    new Decimal(0),
  );
  const [currency] = currencies;
  const someFrom = once.some((line) => line.priceFrom === true);
  return (
    <section
      className={`sf-card flex flex-col gap-12 ${forStaff ? 'text-20' : ''}`}
      aria-label="My list"
    >
      <div className="flex items-center justify-between gap-8">
        <h2 className="text-18 font-semibold">My list</h2>
        <div className="flex gap-8">
          <button type="button" className="sf-btn" onClick={() => setForStaff((value) => !value)}>
            {forStaff ? 'Back' : 'Show to staff'}
          </button>
          <button type="button" className="sf-btn" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
      {lines.length === 0 ? <p className="text-text-2">Nothing here yet.</p> : null}
      <ul className="flex flex-col gap-8">
        {lines.map((line) => (
          <li
            key={`${line.d}\u0000${(line.variant ?? []).join('\u0000')}`}
            className="flex items-center justify-between gap-12"
          >
            <span>
              {line.quantity} x {line.title}
              {line.variant === undefined ? '' : ` (${line.variant.join(', ')})`}
            </span>
            <span className="flex items-center gap-8">
              {priceText({
                amount: line.amount,
                currency: line.currency,
                ...(line.frequency === undefined ? {} : { frequency: line.frequency }),
                ...(line.priceFrom === true ? { from: true as const } : {}),
              })}
              {forStaff ? null : (
                <>
                  <button
                    type="button"
                    className="sf-btn"
                    aria-label={`One less ${line.title}`}
                    onClick={() => list.set(line.d, line.variant, line.quantity - 1)}
                  >
                    -
                  </button>
                  <button
                    type="button"
                    className="sf-btn"
                    aria-label={`One more ${line.title}`}
                    onClick={() => list.set(line.d, line.variant, line.quantity + 1)}
                  >
                    +
                  </button>
                </>
              )}
            </span>
          </li>
        ))}
      </ul>
      {showTotal && once.length > 0 && currencies.size === 1 && currency !== undefined ? (
        <p className="font-semibold">
          Total: {someFrom ? 'from ' : ''}
          {priceText({ amount: total.toString(), currency })}
          {once.length < lines.length ? ' (subscriptions not included)' : ''}
        </p>
      ) : null}
      {forStaff || lines.length === 0 ? null : (
        <div>
          <button type="button" className="sf-btn" onClick={() => list.clear()}>
            Clear the list
          </button>
        </div>
      )}
    </section>
  );
}
