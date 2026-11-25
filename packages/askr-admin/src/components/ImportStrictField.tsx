import { type DraftAttr, FIELD_VALUE_NONE, type FieldDefinition } from '@elisym/askr';
import { type ReactNode, useState } from 'react';
import type { RowChoice } from './ImportReviewRow';

interface Props {
  /** The row's place in the draft: names its conflict radios. */
  index: number;
  field: FieldDefinition;
  /** What the import read for this field in this row. */
  read: DraftAttr;
  /** The values that came ticked: an Askr CSV's, as written; none for anything the model read. */
  accepted: readonly string[];
  /** What the product says now, as the server compares it (`currentValues`). */
  now: readonly string[];
  /** Whether Apply meets a conflict for this field (`conflictsWith`). */
  differs: boolean;
  choice: RowChoice;
  onChange: (choice: RowChoice) => void;
}

/**
 * One strict field of a review row (5.5): each value the import read, ticked only when the
 * merchant ticks it (or it came from an Askr CSV); "Tick all n found" ticks them all after a
 * second, explicit "Yes, they are right"; "Untick all" clears them. "This list is complete" is
 * never ticked for the merchant, and any change to the values unticks it.
 */
export function ImportStrictField({
  index,
  field,
  read,
  accepted,
  now,
  differs,
  choice,
  onChange,
}: Props) {
  const [confirming, setConfirming] = useState(false);
  const offered = read.values;
  const chosen = choice.strictValues[field.name] ?? [];
  const allTicked = offered.every((id) => chosen.includes(id));
  const labelOf = (id: string) => {
    if (id === FIELD_VALUE_NONE) {
      return 'None';
    }
    return field.values.find((value) => value.id === id)?.label ?? id;
  };
  const setValues = (values: string[]) =>
    onChange({
      ...choice,
      strictValues: { ...choice.strictValues, [field.name]: values },
      complete: choice.complete.filter((name) => name !== field.name),
    });
  let bulk: ReactNode;
  if (confirming && !allTicked) {
    bulk = (
      <div className="text-13 flex flex-wrap items-center gap-8">
        <span>
          Tick {offered.map(labelOf).join(', ')} for {field.label}? Only if the product really has
          them.
        </span>
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => {
            setValues([...new Set([...chosen, ...offered])]);
            setConfirming(false);
          }}
        >
          Yes, they are right
        </button>
        <button type="button" className="btn btn-sm" onClick={() => setConfirming(false)}>
          Cancel
        </button>
      </div>
    );
  } else {
    bulk = (
      <div className="flex flex-wrap items-center gap-8">
        {allTicked ? null : (
          <button
            type="button"
            className="btn btn-sm"
            aria-label={`Tick all ${offered.length} ${field.label} values found`}
            onClick={() => setConfirming(true)}
          >
            Tick all {offered.length} found
          </button>
        )}
        {chosen.length === 0 ? null : (
          <button
            type="button"
            className="btn btn-sm"
            aria-label={`Untick all ${field.label} values`}
            onClick={() => {
              setValues([]);
              setConfirming(false);
            }}
          >
            Untick all
          </button>
        )}
      </div>
    );
  }
  return (
    <fieldset className="flex flex-col gap-4">
      <legend className="text-13 font-semibold">{field.label}</legend>
      <div className="text-13 flex flex-wrap gap-12">
        {offered.map((id) => (
          <label key={id} className="flex items-center gap-6">
            <input
              type="checkbox"
              checked={chosen.includes(id)}
              onChange={(event) => {
                // A value ticked or cleared by hand ends any pending "Tick all" question.
                setConfirming(false);
                setValues(
                  event.target.checked ? [...chosen, id] : chosen.filter((value) => value !== id),
                );
              }}
            />
            {labelOf(id)}
            {accepted.includes(id) ? '' : ' (confirm)'}
          </label>
        ))}
      </div>
      {bulk}
      {read.evidence === undefined ? null : (
        <p className="text-12 text-text-3">Read from: “{read.evidence}”</p>
      )}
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
          <span className="text-warn">The product says {now.map(labelOf).join(', ')} now.</span>
          <label className="flex items-center gap-4">
            <input
              type="radio"
              name={`conflict-${index}-${field.name}`}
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
              name={`conflict-${index}-${field.name}`}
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
}
