import type { CatalogVariant } from '@elisym/askr';
import type { ListLine } from '@elisym/askr-widget';
import type { Price } from './api';

/**
 * A list line for a card or a product (6), as the widget's `VisitorList.add` makes one: a picked
 * variant brings its values and its own price, which is exact, so "from" goes; the frequency of a
 * subscription stays.
 */
export function listLine(
  item: { d: string; title: string; price: Price },
  variant?: CatalogVariant,
): Omit<ListLine, 'quantity'> {
  const { price } = item;
  return {
    d: item.d,
    title: item.title,
    ...(variant === undefined || variant.values.length === 0 ? {} : { variant: variant.values }),
    amount: variant?.price ?? price.amount,
    currency: price.currency,
    ...(price.frequency === undefined ? {} : { frequency: price.frequency }),
    ...(price.from === true && variant === undefined ? { priceFrom: true as const } : {}),
  };
}
