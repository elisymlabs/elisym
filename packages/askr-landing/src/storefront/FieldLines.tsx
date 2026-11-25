import type { FieldReading } from '@elisym/askr';
import { fieldText } from '@elisym/askr-widget';

interface Props {
  fields: readonly FieldReading[];
  strictNote: string | null;
  /** The widget's words for the note when the store wrote none. */
  defaultNote: string;
}

/** A product's fields (4.3): strict ones always, unknown said so, and the note under them. */
export function FieldLines({ fields, strictNote, defaultNote }: Props) {
  if (fields.length === 0) {
    return null;
  }
  return (
    <dl className="text-13 flex flex-col gap-2">
      {fields.map((field) => (
        <div key={field.name} className="flex gap-4">
          <dt className="text-text-2">{field.label}:</dt>
          <dd className={field.strict ? 'font-semibold' : ''}>{fieldText(field)}</dd>
        </div>
      ))}
      {fields.some((field) => field.strict) ? (
        <p className="text-12 text-text-2">{strictNote ?? defaultNote}</p>
      ) : null}
    </dl>
  );
}
