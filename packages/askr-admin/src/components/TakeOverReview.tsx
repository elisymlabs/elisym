import {
  type ReviewVersion,
  type TakeOverChoice,
  type TakeOverEntry,
  type TakeOverMode,
  defaultChoice,
} from '../lib/take-over';

interface Props {
  entries: readonly TakeOverEntry[];
  mode: TakeOverMode;
  choices: ReadonlyMap<string, TakeOverChoice>;
  onChoose: (d: string, choice: TakeOverChoice) => void;
  /** A key's name in the merchant's words (the server key, a PayCore store), else its npub. */
  nameOf: (key: string) => string;
  disabled?: boolean;
}

const CHOICE_LABELS: Readonly<Record<TakeOverChoice, string>> = {
  fallback: 'Use the other version',
  keep: "Keep this key's version",
  drop: 'Take it off sale',
};

function VersionCell({
  version,
  nameOf,
}: {
  version: ReviewVersion | undefined;
  nameOf: Props['nameOf'];
}) {
  if (version === undefined) {
    return <span className="text-text-3">Nothing: the product leaves the catalog</span>;
  }
  return (
    <span className="flex flex-col gap-2">
      <span className="tabular-nums">
        {version.visibility === 'deleted'
          ? 'removed'
          : `${version.price.amount} ${version.price.currency}, ${version.visibility.replace('-', ' ')}`}
      </span>
      <span className="text-12 text-text-3">by {nameOf(version.author)}</span>
    </span>
  );
}

/**
 * The per-product review before a writer leaves (D5): what the departing key
 * shows now (price, visibility, author), what the product falls back to without
 * it, and, for a compromised key, what the owner keeps. Nothing is signed here.
 */
export function TakeOverReview({
  entries,
  mode,
  choices,
  onChoose,
  nameOf,
  disabled = false,
}: Props) {
  if (entries.length === 0) {
    return <p className="text-14 text-text-2">This key's version is shown for no product.</p>;
  }
  return (
    <div className="overflow-x-auto">
      <table className="data-table">
        <thead>
          <tr>
            <th>Product</th>
            <th>This key's version</th>
            <th>Without it</th>
            <th>{mode === 'retire' ? 'Re-signed by Askr' : 'Keep'}</th>
          </tr>
        </thead>
        <tbody>
          {entries.map((entry) => {
            const choice = choices.get(entry.d) ?? defaultChoice(mode);
            const options: TakeOverChoice[] = ['fallback'];
            if (entry.keep !== undefined) {
              options.push('keep');
            }
            if (entry.drop !== undefined && entry.fallback !== undefined) {
              options.push('drop');
            }
            return (
              <tr key={entry.d}>
                <td className="max-w-240">
                  <span className="flex flex-col">
                    <span className="truncate font-medium">{entry.departing.title}</span>
                    <span className="text-12 text-text-3 truncate font-mono">{entry.d}</span>
                  </span>
                </td>
                <td>
                  <VersionCell version={entry.departing} nameOf={nameOf} />
                </td>
                <td>
                  <VersionCell version={entry.fallback} nameOf={nameOf} />
                </td>
                <td>
                  {mode === 'retire' ? (
                    <span className="text-13">
                      {entry.keep === undefined ? 'Cannot be read: falls back' : 'As it is now'}
                    </span>
                  ) : (
                    <select
                      className="input"
                      aria-label={`What ${entry.departing.title} shows`}
                      value={choice}
                      disabled={disabled}
                      onChange={(event) => {
                        const picked = options.find((option) => option === event.target.value);
                        if (picked !== undefined) {
                          onChoose(entry.d, picked);
                        }
                      }}
                    >
                      {options.map((option) => (
                        <option key={option} value={option}>
                          {CHOICE_LABELS[option]}
                        </option>
                      ))}
                    </select>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
