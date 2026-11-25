import { FIELD_VALUE_ALL_LISTED, FIELD_VALUE_NONE, type FieldDefinition } from '@elisym/askr';

/**
 * A strict list field's state in the editor (4.3): its value ids, `none`, and whether the list is
 * complete. `unreadable` holds the listing's values when they contradict each other (`none` with
 * a value, ids the schema does not know, an enum with two values): the field reads as not
 * specified, and the editor shows it as such until the merchant picks again.
 */
export interface StrictChoice {
  values: string[];
  none: boolean;
  complete: boolean;
  unreadable?: string[];
}

export const NOT_SPECIFIED: StrictChoice = { values: [], none: false, complete: false };

/** The editor's strict fields: list fields marked strict in the store's schema. */
export function strictListFields(fields: readonly FieldDefinition[]): FieldDefinition[] {
  return fields.filter(
    (field) => field.strict && (field.type === 'multi-enum' || field.type === 'enum'),
  );
}

/** Whether a strict field's values read as one clear state, as the server reads them (4.3). */
function readable(field: FieldDefinition, values: readonly string[]): boolean {
  const unique = [...new Set(values)];
  const hasNone = unique.includes(FIELD_VALUE_NONE);
  const allListed = unique.includes(FIELD_VALUE_ALL_LISTED);
  const ids = unique.filter(
    (value) => value !== FIELD_VALUE_NONE && value !== FIELD_VALUE_ALL_LISTED,
  );
  const known = ids.every((id) => field.values.some((value) => value.id === id));
  if (!known) {
    return false;
  }
  if (field.type === 'enum') {
    return unique.length === 1;
  }
  if (hasNone) {
    return ids.length === 0 && !allListed;
  }
  return ids.length > 0;
}

/** A field's choice as the listing holds it; contradicting values come back as `unreadable`. */
export function choiceOf(field: FieldDefinition, values: readonly string[]): StrictChoice {
  if (values.length === 0) {
    return NOT_SPECIFIED;
  }
  if (!readable(field, values)) {
    return { ...NOT_SPECIFIED, unreadable: [...values] };
  }
  return {
    values: values.filter(
      (value) => value !== FIELD_VALUE_NONE && value !== FIELD_VALUE_ALL_LISTED,
    ),
    none: values.includes(FIELD_VALUE_NONE),
    complete: values.includes(FIELD_VALUE_ALL_LISTED),
  };
}

/**
 * The attr values a choice writes: `none` alone, or the ids and `all-listed` when ticked. An
 * unreadable choice the merchant has not touched writes its values back as they were.
 */
export function valuesOfChoice(choice: StrictChoice): string[] {
  if (choice.unreadable !== undefined) {
    return [...choice.unreadable];
  }
  if (choice.none) {
    return [FIELD_VALUE_NONE];
  }
  return choice.values.length === 0
    ? []
    : [...choice.values, ...(choice.complete ? [FIELD_VALUE_ALL_LISTED] : [])];
}

interface Props {
  fields: readonly FieldDefinition[];
  choices: Readonly<Record<string, StrictChoice>>;
  onChange: (name: string, choice: StrictChoice) => void;
}

/**
 * Safety fields of a product (4.3): each value ticked, or "none"; a list counts as complete only
 * when the merchant says so, and changing it takes that back (S1). Nothing ticked: not specified.
 */
export function StrictFieldsEditor({ fields, choices, onChange }: Props) {
  if (fields.length === 0) {
    return null;
  }
  return (
    <div className="flex flex-col gap-12">
      {fields.map((field) => {
        const choice = choices[field.name] ?? NOT_SPECIFIED;
        const toggle = (id: string, on: boolean) => {
          let values = choice.values.filter((value) => value !== id);
          if (on) {
            values = field.type === 'enum' ? [id] : [...values, id];
          }
          onChange(field.name, { values, none: false, complete: false });
        };
        let state = 'Not specified: shown as “not specified”.';
        if (choice.unreadable !== undefined) {
          state = `Unclear: the product says ${choice.unreadable.join(', ')}, which contradict each other, so it shows as “not specified”. It is saved as it is until you tick what is right.`;
        } else if (choice.none || choice.values.length > 0) {
          state = '';
        }
        return (
          <fieldset key={field.name} className="flex flex-col gap-6">
            <legend className="text-14 font-semibold">{field.label} (safety data)</legend>
            <div className="text-13 flex flex-wrap gap-12">
              {field.values.map((value) => (
                <label key={value.id} className="flex items-center gap-6">
                  <input
                    type="checkbox"
                    checked={!choice.none && choice.values.includes(value.id)}
                    disabled={choice.none}
                    onChange={(event) => toggle(value.id, event.target.checked)}
                  />
                  {value.label}
                </label>
              ))}
              <label className="flex items-center gap-6">
                <input
                  type="checkbox"
                  checked={choice.none}
                  onChange={(event) =>
                    onChange(field.name, {
                      values: [],
                      none: event.target.checked,
                      complete: false,
                    })
                  }
                />
                None
              </label>
            </div>
            {field.type === 'multi-enum' && !choice.none && choice.values.length > 0 ? (
              <label className="text-13 flex items-center gap-6">
                <input
                  type="checkbox"
                  checked={choice.complete}
                  onChange={(event) =>
                    onChange(field.name, {
                      values: choice.values,
                      none: false,
                      complete: event.target.checked,
                    })
                  }
                />
                This list is complete (the product has no other {field.label.toLowerCase()})
              </label>
            ) : null}
            {state === '' ? null : (
              <span
                className={`text-12 ${choice.unreadable === undefined ? 'text-text-2' : 'text-warn'}`}
              >
                {state}
              </span>
            )}
          </fieldset>
        );
      })}
    </div>
  );
}
