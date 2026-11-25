import { STRINGS } from '@elisym/askr-widget';

interface Props {
  name: string;
  values: readonly string[];
  /** The picked value, or '' for none yet. */
  value: string;
  onChange: (value: string) => void;
}

/** One of a product's options (2.2): a select named for it, "Choose <name>" until picked. */
export function OptionSelect({ name, values, value, onChange }: Props) {
  return (
    <label className="text-14 flex items-center gap-8">
      <span>{name}</span>
      <select
        className="sf-input w-auto"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">{`${STRINGS.choose} ${name}`}</option>
        {values.map((entry) => (
          <option key={entry} value={entry}>
            {entry}
          </option>
        ))}
      </select>
    </label>
  );
}
