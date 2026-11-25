import { STRINGS, formatAmount } from '@elisym/askr-widget';
import type { Price } from './api';

/** An amount with its currency, exact (`formatAmount`); one it cannot read is shown as given. */
export function amountText(amount: string, currency: string): string {
  try {
    return formatAmount(amount, currency);
  } catch {
    return `${amount} ${currency}`;
  }
}

/**
 * A price as the storefront shows it, as the widget's cards do: the period for a subscription,
 * and the widget's "from {price}" for a range, in the page's language.
 */
export function priceText(price: Price): string {
  const amount = amountText(price.amount, price.currency);
  const shown = price.frequency === undefined ? amount : `${amount} / ${price.frequency}`;
  return price.from === true ? STRINGS.from.replace('{price}', () => shown) : shown;
}
