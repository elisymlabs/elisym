import type { TranslationString } from '../lib/storefront';

interface Props {
  entry: TranslationString;
  typed: string;
  onType: (text: string) => void;
  onSave: () => void;
}

/** The source text names the field; a long description is cut so a screen reader stays brief. */
const NAME_CHARS = 60;

function shortText(text: string): string {
  return text.length <= NAME_CHARS ? text : `${text.slice(0, NAME_CHARS).trimEnd()}...`;
}

/**
 * One string of the storefront and its translation (7, m7). Unchanged machine text can be
 * approved: saved as the merchant's own, it is reviewed and never replaced. Source text kept
 * because the machine's answer changed a number or unit is not a translation to approve: the
 * merchant can still type one of their own.
 */
export function TranslationRow({ entry, typed, onType, onSave }: Props) {
  const shown = entry.override ?? entry.machine ?? '';
  const machineOnly = entry.override === undefined && entry.machine !== undefined;
  const keptSource = machineOnly && entry.keptSource === true;
  const approve = machineOnly && !keptSource && typed === shown;
  let note: string | undefined;
  if (keptSource) {
    note = 'kept in the source language (a number or unit differed)';
  } else if (machineOnly) {
    note = 'machine translated';
  }
  return (
    <li className="flex flex-col gap-4">
      <span className="text-13">{entry.text}</span>
      <div className="flex flex-wrap items-center gap-8">
        <input
          className="input grow"
          aria-label={`Translation of ${shortText(entry.text)}`}
          value={typed}
          placeholder="Not translated yet"
          onChange={(event) => onType(event.target.value)}
        />
        {note === undefined ? null : <span className="text-12 text-text-3">{note}</span>}
        <button
          type="button"
          className="btn"
          disabled={!approve && typed === shown}
          onClick={onSave}
        >
          {approve ? 'Approve' : 'Save'}
        </button>
      </div>
    </li>
  );
}
