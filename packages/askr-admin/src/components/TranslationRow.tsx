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
 * approved: saved as the merchant's own, it is reviewed and never replaced.
 */
export function TranslationRow({ entry, typed, onType, onSave }: Props) {
  const shown = entry.override ?? entry.machine ?? '';
  const machineOnly = entry.override === undefined && entry.machine !== undefined;
  const approve = machineOnly && typed === shown;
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
        {machineOnly ? <span className="text-12 text-text-3">machine translated</span> : null}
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
