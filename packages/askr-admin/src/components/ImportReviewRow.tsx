import { type CatalogItemInput, FIELD_VALUE_ALL_LISTED, type FieldDefinition } from '@elisym/askr';
import Decimal from 'decimal.js-light';
import { useState } from 'react';
import type { DraftRow, ImportPlanRow } from '../lib/storefront';
import { ImportStrictField } from './ImportStrictField';

/** The merchant's choices for one row (5.4, 5.5). */
export interface RowChoice {
  skip: boolean;
  /** undefined: as planned; null: always new; a d: update that product. */
  match: string | null | undefined;
  strictValues: Record<string, string[]>;
  complete: string[];
  conflicts: Record<string, 'keep' | 'draft'>;
}

interface Props {
  /** The row's place in the draft: Apply names rows by it. */
  index: number;
  row: DraftRow;
  plan: ImportPlanRow | undefined;
  choice: RowChoice;
  products: readonly CatalogItemInput[];
  strictFields: readonly FieldDefinition[];
  /** Why the server refused this row on the last Apply. */
  problem?: string;
  onChange: (choice: RowChoice) => void;
}

const LOW_CONFIDENCE = 0.6;
/** Products a search lists at most: the review stays light with a catalog of thousands. */
const MATCHES_SHOWN = 8;

/**
 * The strict values a product holds now, by field name, as the server compares them (5.4): every
 * tag of the name, past the 30th too, `none` included, `all-listed` left out.
 */
export function currentValues(product: CatalogItemInput | undefined, name: string): string[] {
  return [...(product?.attrs ?? []), ...(product?.preservedAttrs ?? [])]
    .filter((attr) => attr.name === name && attr.value !== FIELD_VALUE_ALL_LISTED)
    .map((attr) => attr.value);
}

/**
 * Whether Apply meets a conflict for this field, by the server's own rule (`mergeDraftItem`): an
 * unknown field (no value now) takes the ticked values with no conflict (5.4).
 */
export function conflictsWith(now: readonly string[], chosen: readonly string[]): boolean {
  const values = [...new Set(chosen)].filter((value) => value !== FIELD_VALUE_ALL_LISTED);
  if (values.length === 0 || now.length === 0) {
    return false;
  }
  return !(now.length === values.length && now.every((value) => values.includes(value)));
}

/** Whether two prices differ as amounts ("4" and "4.00" do not); an unreadable one differs. */
function pricesDiffer(left: string, right: string): boolean {
  try {
    return !new Decimal(left).eq(new Decimal(right));
  } catch {
    return left !== right;
  }
}

function matchesOf(products: readonly CatalogItemInput[], query: string): CatalogItemInput[] {
  const wanted = query.trim().toLowerCase();
  if (wanted === '') {
    return [];
  }
  return products
    .filter(
      (product) =>
        product.title.toLowerCase().includes(wanted) || product.d.toLowerCase().includes(wanted),
    )
    .slice(0, MATCHES_SHOWN);
}

/**
 * One draft product on the review screen (5.4, 5.5): new or matched to an existing one, its
 * strict values (each waiting for the merchant's tick, unless an Askr CSV stated it), a conflict
 * with what the product says now, and the source it was read from.
 */
export function ImportReviewRow({
  index,
  row,
  plan,
  choice,
  products,
  strictFields,
  problem,
  onChange,
}: Props) {
  const { item } = row;
  const [query, setQuery] = useState('');
  const planned = plan?.kind === 'update' ? plan.d : undefined;
  // A row stating its own id keeps it: Apply never makes it new by hand (5.4).
  const stated = item.d !== undefined;
  // Made new by hand, a row updates only the product an earlier Apply of this import wrote for it;
  // so does a row whose choice was lost (a reload during publishing) once that product is listed.
  const madeNew =
    !stated &&
    (choice.match === null || (choice.match === undefined && plan?.manual !== undefined));
  const target = madeNew ? plan?.manual : (choice.match ?? planned);
  // "Make it new" goes back to the plan where the plan already makes the row new (and no earlier
  // Apply made it new by hand), or keeps the row's stated id: the plan's id is kept, and a retry
  // pairs the row with the product its first Apply created.
  const backToPlan = stated || (plan?.kind === 'new' && plan.manual === undefined);
  const canMakeNew =
    target !== undefined && !madeNew && (!backToPlan || typeof choice.match === 'string');
  const existing = products.find((product) => product.d === target);
  const low = item.confidence !== undefined && item.confidence < LOW_CONFIDENCE;
  const found = matchesOf(products, query);
  let becomes = 'A new product';
  if (target !== undefined) {
    becomes = `Updates ${existing?.title ?? target}`;
  }
  const variantPriced =
    existing !== undefined &&
    (existing.variants ?? []).length > 0 &&
    item.price !== undefined &&
    pricesDiffer(existing.price.amount, item.price);
  return (
    <li className={`card flex flex-col gap-8 ${low || problem !== undefined ? 'border-warn' : ''}`}>
      <div className="flex flex-wrap items-center justify-between gap-8">
        <div className="flex flex-col">
          <span className="text-14 font-semibold">{item.title}</span>
          <span className="text-13 text-text-2">
            {item.price ?? 'no price'}
            {item.topics.length > 0 ? ` · ${item.topics.join(', ')}` : ''}
            {low ? ' · check this one' : ''}
          </span>
        </div>
        <label className="text-13 flex items-center gap-6">
          <input
            type="checkbox"
            checked={choice.skip}
            onChange={(event) => onChange({ ...choice, skip: event.target.checked })}
          />
          Skip
        </label>
      </div>
      {problem === undefined ? null : (
        <p className="text-13 text-error" role="alert">
          {problem}
        </p>
      )}
      <fieldset disabled={choice.skip} className="text-13 flex flex-col gap-6">
        <div className="flex flex-wrap items-center gap-8">
          <span className="font-medium">{becomes}</span>
          {canMakeNew ? (
            <button
              type="button"
              className="btn btn-sm"
              aria-label={`Make ${item.title} a new product`}
              onClick={() => onChange({ ...choice, match: backToPlan ? undefined : null })}
            >
              Make it new
            </button>
          ) : null}
          <input
            className="input w-auto"
            type="search"
            aria-label={`Find the product ${item.title} updates`}
            placeholder="Find a product to update"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
        {found.length === 0 ? null : (
          <ul className="flex flex-wrap gap-6">
            {found.map((product) => (
              <li key={product.d}>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    onChange({ ...choice, match: product.d });
                    setQuery('');
                  }}
                >
                  Update {product.title} ({product.d})
                </button>
              </li>
            ))}
          </ul>
        )}
        {variantPriced ? (
          <p className="text-text-2">
            {existing.title} has variants: its price comes from them and stays{' '}
            {existing.price.amount}, not {item.price}.
          </p>
        ) : null}
      </fieldset>
      {strictFields.map((field) => {
        const read = item.attrs.find((attr) => attr.name === field.name);
        if (read === undefined || read.values.length === 0) {
          return null;
        }
        const now = currentValues(existing, field.name);
        return (
          <ImportStrictField
            key={field.name}
            index={index}
            field={field}
            read={read}
            accepted={row.accepted[field.name] ?? []}
            now={now}
            differs={conflictsWith(now, choice.strictValues[field.name] ?? [])}
            choice={choice}
            onChange={onChange}
          />
        );
      })}
      {row.source === undefined ? null : (
        <p className="text-12 text-text-3 whitespace-pre-wrap">From: {row.source}</p>
      )}
    </li>
  );
}
