import type { CatalogItemInput, FieldDefinition, ImportAction } from '@elisym/askr';
import type { DraftRow } from '../lib/storefront';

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
  row: DraftRow;
  plan: ImportAction | undefined;
  choice: RowChoice;
  products: readonly CatalogItemInput[];
  strictFields: readonly FieldDefinition[];
  onChange: (choice: RowChoice) => void;
}

const LOW_CONFIDENCE = 0.6;

const RESERVED = new Set(['none', 'all-listed']);

/** The strict values a product holds now, by field name (for conflicts). */
function currentValues(product: CatalogItemInput | undefined, name: string): string[] {
  return [...(product?.attrs ?? []), ...(product?.preservedAttrs ?? [])]
    .filter((attr) => attr.name === name && !RESERVED.has(attr.value))
    .map((attr) => attr.value);
}

/**
 * One draft product on the review screen (5.4, 5.5): new or matched to an existing one, its
 * strict values (accepted by the evidence rule, or waiting for the merchant), a conflict with
 * what the product says now, and the source it was read from.
 */
export function ImportReviewRow({ row, plan, choice, products, strictFields, onChange }: Props) {
  const { item } = row;
  const planned = plan?.kind === 'update' ? plan.d : undefined;
  const target = choice.match === null ? undefined : (choice.match ?? planned);
  const existing = products.find((product) => product.d === target);
  const low = item.confidence !== undefined && item.confidence < LOW_CONFIDENCE;
  return (
    <li className={`card flex flex-col gap-8 ${low ? 'border-warn' : ''}`}>
      <div className="flex flex-wrap items-center justify-between gap-8">
        <div className="flex flex-col">
          <span className="text-14 font-semibold">{item.title}</span>
          <span className="text-13 text-text-2">
            {item.price ?? 'no price'}
            {item.topics.length > 0 ? ` · ${item.topics.join(', ')}` : ''}
            {low ? ' · check this one' : ''}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-8">
          <select
            className="input w-auto"
            aria-label={`What ${item.title} becomes`}
            value={target ?? ''}
            disabled={choice.skip}
            onChange={(event) =>
              onChange({ ...choice, match: event.target.value === '' ? null : event.target.value })
            }
          >
            <option value="">A new product</option>
            {products.map((product) => (
              <option key={product.d} value={product.d}>
                Update {product.title}
              </option>
            ))}
          </select>
          <label className="text-13 flex items-center gap-6">
            <input
              type="checkbox"
              checked={choice.skip}
              onChange={(event) => onChange({ ...choice, skip: event.target.checked })}
            />
            Skip
          </label>
        </div>
      </div>
      {strictFields.map((field) => {
        const offered = item.attrs.find((attr) => attr.name === field.name)?.values ?? [];
        if (offered.length === 0) {
          return null;
        }
        const chosen = choice.strictValues[field.name] ?? [];
        const now = currentValues(existing, field.name);
        const differs =
          now.length > 0 &&
          (now.length !== chosen.length || now.some((value) => !chosen.includes(value)));
        const labelOf = (id: string) => field.values.find((value) => value.id === id)?.label ?? id;
        return (
          <fieldset key={field.name} className="flex flex-col gap-4">
            <legend className="text-13 font-semibold">{field.label}</legend>
            <div className="text-13 flex flex-wrap gap-12">
              {offered.map((id) => (
                <label key={id} className="flex items-center gap-6">
                  <input
                    type="checkbox"
                    checked={chosen.includes(id)}
                    onChange={(event) =>
                      onChange({
                        ...choice,
                        strictValues: {
                          ...choice.strictValues,
                          [field.name]: event.target.checked
                            ? [...chosen, id]
                            : chosen.filter((value) => value !== id),
                        },
                        complete: choice.complete.filter((name) => name !== field.name),
                      })
                    }
                  />
                  {labelOf(id)}
                  {row.accepted[field.name]?.includes(id) === true ? '' : ' (confirm)'}
                </label>
              ))}
            </div>
            {field.type === 'multi-enum' && chosen.length > 0 ? (
              <label className="text-13 flex items-center gap-6">
                <input
                  type="checkbox"
                  checked={choice.complete.includes(field.name)}
                  onChange={(event) =>
                    onChange({
                      ...choice,
                      complete: event.target.checked
                        ? [...choice.complete, field.name]
                        : choice.complete.filter((name) => name !== field.name),
                    })
                  }
                />
                This list is complete
              </label>
            ) : null}
            {differs ? (
              <div className="text-13 flex flex-wrap items-center gap-8">
                <span className="text-warn">
                  The product says {now.map(labelOf).join(', ')} now.
                </span>
                <label className="flex items-center gap-4">
                  <input
                    type="radio"
                    name={`${item.title}-${field.name}`}
                    checked={(choice.conflicts[field.name] ?? 'keep') === 'keep'}
                    onChange={() =>
                      onChange({
                        ...choice,
                        conflicts: { ...choice.conflicts, [field.name]: 'keep' },
                      })
                    }
                  />
                  Keep it
                </label>
                <label className="flex items-center gap-4">
                  <input
                    type="radio"
                    name={`${item.title}-${field.name}`}
                    checked={choice.conflicts[field.name] === 'draft'}
                    onChange={() =>
                      onChange({
                        ...choice,
                        conflicts: { ...choice.conflicts, [field.name]: 'draft' },
                      })
                    }
                  />
                  Use the import
                </label>
              </div>
            ) : null}
          </fieldset>
        );
      })}
      {row.source === undefined ? null : (
        <p className="text-12 text-text-3 whitespace-pre-wrap">From: {row.source}</p>
      )}
    </li>
  );
}
