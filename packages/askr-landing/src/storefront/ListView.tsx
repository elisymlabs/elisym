import type { ListLine, VisitorList } from '@elisym/askr-widget';
import Decimal from 'decimal.js-light';
import { useState } from 'react';
import { priceText } from './price';
import type { StorefrontStrings } from './strings';

interface Props {
  list: VisitorList;
  lines: readonly ListLine[];
  /** The store shows the list's total (Q3). */
  showTotal: boolean;
  strings: StorefrontStrings;
  onClose: () => void;
}

/**
 * The visitor's selection (6): quantities, the total of one-off prices (subscriptions are left out
 * and said so; a list in more than one currency has no total, and says so), and a large "show to
 * staff" view. It never leaves this browser.
 */
export function ListView({ list, lines, showTotal, strings, onClose }: Props) {
  const [forStaff, setForStaff] = useState(false);
  const once = lines.filter((line) => line.frequency === undefined);
  const currencies = new Set(once.map((line) => line.currency));
  // Every stored amount is a plain decimal (`VisitorList` drops any other), so this never throws.
  const total = once.reduce(
    (sum, line) => sum.plus(new Decimal(line.amount).times(line.quantity)),
    new Decimal(0),
  );
  const [currency] = currencies;
  const someFrom = once.some((line) => line.priceFrom === true);
  const leftOut = once.length < lines.length ? ` (${strings.subscriptionsLeftOut})` : '';
  let totalLine: string | undefined;
  if (showTotal && currencies.size > 1) {
    totalLine = strings.noTotal;
  } else if (showTotal && currency !== undefined) {
    // `toFixed()`: plain notation however large or small the sum, never `1e+21`.
    const sum = priceText({
      amount: total.toFixed(),
      currency,
      ...(someFrom ? { from: true } : {}),
    });
    totalLine = `${strings.total}: ${sum}${leftOut}`;
  }
  return (
    <section
      className={`sf-card flex flex-col gap-12 ${forStaff ? 'text-20' : ''}`}
      aria-label={strings.myList}
    >
      <div className="flex items-center justify-between gap-8">
        <h2 className="text-18 font-semibold">{strings.myList}</h2>
        <div className="flex gap-8">
          <button type="button" className="sf-btn" onClick={() => setForStaff((value) => !value)}>
            {forStaff ? strings.back : strings.showToStaff}
          </button>
          <button type="button" className="sf-btn" onClick={onClose}>
            {strings.close}
          </button>
        </div>
      </div>
      {lines.length === 0 ? <p className="text-text-2">{strings.nothingYet}</p> : null}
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
                    aria-label={`${strings.oneLess}: ${line.title}`}
                    onClick={() => list.set(line.d, line.variant, line.quantity - 1)}
                  >
                    -
                  </button>
                  <button
                    type="button"
                    className="sf-btn"
                    aria-label={`${strings.oneMore}: ${line.title}`}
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
      {totalLine === undefined ? null : <p className="font-semibold">{totalLine}</p>}
      {forStaff || lines.length === 0 ? null : (
        <div>
          <button type="button" className="sf-btn" onClick={() => list.clear()}>
            {strings.clearList}
          </button>
        </div>
      )}
    </section>
  );
}
