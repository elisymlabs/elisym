import { type CatalogItem, PRICE_AMOUNT_RE } from '@elisym/askr';
import { STORAGE_PREFIX } from './constants';
import { type KeyValueStorage, readItem, writeItem } from './storage';

/** The event the window gets when a store's list changed, so the storefront page can redraw. */
export const LIST_EVENT = 'askr-list';
/** A list keeps at most this many lines and this many of one line. */
export const MAX_LIST_LINES = 100;
export const MAX_LINE_QUANTITY = 99;

/** One line of the visitor's selection (6): what the card showed when it was added. */
export interface ListLine {
  d: string;
  title: string;
  /** The picked variant's values, when the product has options. */
  variant?: string[];
  amount: string;
  currency: string;
  frequency?: string;
  priceFrom?: true;
  quantity: number;
}

/** Where a store's list lives: this browser only, never sent anywhere (6). */
export function listKey(owner: string): string {
  return `${STORAGE_PREFIX}sf:${owner}:list`;
}

/**
 * A stored line read back, or none: a line this browser wrote, or one damaged or edited by hand,
 * is checked so one bad entry can never break the page (an amount `Decimal` would choke on, a
 * variant that is not a list); its quantity is held to `MAX_LINE_QUANTITY`.
 */
function readLine(value: unknown): ListLine | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const record: Record<string, unknown> = { ...value };
  const { d, title, variant, amount, currency, frequency, priceFrom, quantity } = record;
  const values =
    Array.isArray(variant) && variant.every((entry): entry is string => typeof entry === 'string')
      ? variant
      : undefined;
  if (
    typeof d !== 'string' ||
    typeof title !== 'string' ||
    typeof amount !== 'string' ||
    !PRICE_AMOUNT_RE.test(amount) ||
    typeof currency !== 'string' ||
    typeof quantity !== 'number' ||
    !Number.isInteger(quantity) ||
    quantity <= 0 ||
    (variant !== undefined && values === undefined) ||
    (frequency !== undefined && typeof frequency !== 'string')
  ) {
    return undefined;
  }
  return {
    d,
    title,
    ...(values === undefined ? {} : { variant: values }),
    amount,
    currency,
    ...(typeof frequency === 'string' ? { frequency } : {}),
    ...(priceFrom === true ? { priceFrom: true as const } : {}),
    quantity: Math.min(MAX_LINE_QUANTITY, quantity),
  };
}

const sameLine = (line: ListLine, d: string, variant: readonly string[] | undefined) =>
  line.d === d && (line.variant ?? []).join('\u0000') === (variant ?? []).join('\u0000');

/** The visitor's selection for one store, in `localStorage` (6). */
export class VisitorList {
  constructor(
    private readonly owner: string,
    private readonly storage: KeyValueStorage | undefined,
  ) {}

  lines(): ListLine[] {
    const text = readItem(this.storage, listKey(this.owner));
    if (text === undefined) {
      return [];
    }
    try {
      const parsed: unknown = JSON.parse(text);
      if (!Array.isArray(parsed)) {
        return [];
      }
      return parsed
        .map(readLine)
        .filter((line) => line !== undefined)
        .slice(0, MAX_LIST_LINES);
    } catch {
      return [];
    }
  }

  /** Add one of an item (with its picked variant): a line already there counts one more. */
  add(item: CatalogItem, variant?: { values: string[]; price: string }): boolean {
    const values = variant?.values;
    return this.addLine({
      d: item.d,
      title: item.title,
      ...(values === undefined || values.length === 0 ? {} : { variant: values }),
      amount: variant?.price ?? item.price.amount,
      currency: item.price.currency,
      ...(item.price.frequency === undefined ? {} : { frequency: item.price.frequency }),
      ...(item.priceFrom && variant === undefined ? { priceFrom: true as const } : {}),
    });
  }

  /** Add one of a line as a page shows it (the storefront's cards): one more when it is there. */
  addLine(line: Omit<ListLine, 'quantity'>): boolean {
    const lines = this.lines();
    const found = lines.find((entry) => sameLine(entry, line.d, line.variant));
    if (found !== undefined) {
      found.quantity = Math.min(MAX_LINE_QUANTITY, found.quantity + 1);
    } else {
      if (lines.length >= MAX_LIST_LINES) {
        return false;
      }
      lines.push({ ...line, quantity: 1 });
    }
    return this.save(lines);
  }

  /** Set a line's quantity; zero removes it. */
  set(d: string, variant: readonly string[] | undefined, quantity: number): boolean {
    const lines = this.lines()
      .map((line) =>
        sameLine(line, d, variant)
          ? { ...line, quantity: Math.min(MAX_LINE_QUANTITY, Math.max(0, Math.floor(quantity))) }
          : line,
      )
      .filter((line) => line.quantity > 0);
    return this.save(lines);
  }

  clear(): boolean {
    return this.save([]);
  }

  private save(lines: ListLine[]): boolean {
    const saved = writeItem(this.storage, listKey(this.owner), JSON.stringify(lines));
    if (saved) {
      globalThis.dispatchEvent?.(new CustomEvent(LIST_EVENT, { detail: { owner: this.owner } }));
    }
    return saved;
  }
}
