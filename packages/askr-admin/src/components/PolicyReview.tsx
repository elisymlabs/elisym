import type { Policy } from '@elisym/askr';

interface Props {
  policies: readonly Policy[];
  kept: ReadonlySet<string>;
  onToggle: (slug: string, keep: boolean) => void;
  disabled?: boolean;
}

/**
 * The policies a catalog key rotation signs again as the new key, each shown
 * with its text and date: after a compromised key only the ones the owner
 * confirms are kept, so a text a thief wrote is never signed again (D5).
 */
export function PolicyReview({ policies, kept, onToggle, disabled = false }: Props) {
  if (policies.length === 0) {
    return <p className="text-14 text-text-2">No policies to carry over.</p>;
  }
  return (
    <ul className="border-line rounded-10 rows flex flex-col border">
      {policies.map((policy) => (
        <li key={policy.slug} className="flex flex-col gap-6 px-14 py-12">
          <label className="text-14 flex items-center gap-8 font-medium">
            <input
              type="checkbox"
              checked={kept.has(policy.slug)}
              disabled={disabled}
              onChange={(event) => onToggle(policy.slug, event.target.checked)}
            />
            Keep {policy.title}
          </label>
          <span className="text-12 text-text-3">
            Signed {new Date(policy.createdAt * 1000).toISOString().slice(0, 10)}
          </span>
          <pre className="text-13 text-text-2 max-h-160 overflow-auto whitespace-pre-wrap">
            {policy.body}
          </pre>
        </li>
      ))}
    </ul>
  );
}
