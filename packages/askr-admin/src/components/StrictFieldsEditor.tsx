import { FIELD_VALUE_ALL_LISTED, FIELD_VALUE_NONE, type FieldDefinition } from '@elisym/askr';

/** A strict list field's state in the editor (4.3): its value ids, `none`, and whether the list is complete. */
export interface StrictChoice {
  values: string[];
  none: boolean;
  complete: boolean;
}

/** The editor's strict fields: list fields marked strict in the store's schema. */
export function strictListFields(fields: readonly FieldDefinition[]): FieldDefinition[] {
  return fields.filter(
    (field) => field.strict && (field.type === 'multi-enum' || field.type === 'enum'),
  );
}

/** A field's choice as the listing holds it. */
export function choiceOf(values: readonly string[]): StrictChoice {
  return {
    values: values.filter(
      (value) => value !== FIELD_VALUE_NONE && value !== FIELD_VALUE_ALL_LISTED,
    ),
    none: values.includes(FIELD_VALUE_NONE),
    complete: values.includes(FIELD_VALUE_ALL_LISTED),
  };
}

/** The attr values a choice writes: `none` alone, or the ids and `all-listed` when ticked. */
export function valuesOfChoice(choice: StrictChoice): string[] {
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
        const choice = choices[field.name] ?? { values: [], none: false, complete: false };
        const toggle = (id: string, on: boolean) => {
          let values = choice.values.filter((value) => value !== id);
          if (on) {
            values = field.type === 'enum' ? [id] : [...choice.values, id];
          }
          onChange(field.name, { values, none: false, complete: false });
        };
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
                    onChange(field.name, { ...choice, complete: event.target.checked })
                  }
                />
                This list is complete (the product has no other {field.label.toLowerCase()})
              </label>
            ) : null}
            {choice.none || choice.values.length > 0 ? null : (
              <span className="text-12 text-text-2">Not specified: shown as “not specified”.</span>
            )}
          </fieldset>
        );
      })}
    </div>
  );
}
