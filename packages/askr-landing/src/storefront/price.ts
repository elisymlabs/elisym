import { formatAmount } from '@elisym/askr-widget';
import type { Price } from './api';

/** A price as the storefront shows it: "from" for a range, the period for a subscription. */
export function priceText(price: Price): string {
  const amount = formatAmount(price.amount, price.currency);
  const shown = price.from === true ? `from ${amount}` : amount;
  return price.frequency === undefined ? shown : `${shown} / ${price.frequency}`;
}
