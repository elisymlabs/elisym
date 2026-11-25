import type { StoreConfig } from '@elisym/askr';
import { useCallback, useEffect, useState } from 'react';
import { errorMessage } from '../lib/errors';
import type { StorefrontApi, TranslationString } from '../lib/storefront';
import type { Tier } from '../lib/types';
import { Notice } from './Notice';
import { Section } from './Section';
import { TranslationRow } from './TranslationRow';

interface Props {
  storefront: StorefrontApi;
  config: StoreConfig | undefined;
  /** The store's plan: it caps how many languages are translated (Q1). */
  tier?: Tier | null;
}

/**
 * Storefront languages besides the catalog's each plan translates (Q1), as migration `0013` of
 * `packages/askr-server/src/db/migrations.ts` sets them; the server applies its own number and
 * ignores the rest. Enterprise is set by the operator: no number here, nothing flagged.
 */
const PLAN_LANGUAGES: Readonly<Record<string, number>> = {
  free: 1,
  starter: 3,
  growth: 5,
  pro: 8,
  scale: 8,
};

/** The merchant's own text of a string once a save went through: `null` takes it back. */
function withOverride(entry: TranslationString, text: string | null): TranslationString {
  const { override: _override, ...rest } = entry;
  return text === null ? rest : { ...rest, override: text };
}

/**
 * The storefront's translations (7, m7): every text a visitor sees, its machine translation
 * (marked as such until reviewed) and the merchant's own, which always wins and is never
 * replaced. Safety labels are worth a look first.
 */
export function TranslationsSection({ storefront, config, tier }: Props) {
  const chosen = [
    ...new Set(config?.storefront?.languages.filter((lang) => lang !== config.language) ?? []),
  ];
  const cap = PLAN_LANGUAGES[tier?.name ?? ''];
  const languages = cap === undefined ? chosen : chosen.slice(0, cap);
  const beyondPlan = cap === undefined ? [] : chosen.slice(cap);
  const [lang, setLang] = useState(languages[0] ?? '');
  const [strings, setStrings] = useState<TranslationString[]>();
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    if (lang === '') {
      return;
    }
    try {
      const read = await storefront.translations(lang);
      setStrings(read.strings);
      setTyped(
        Object.fromEntries(
          read.strings.map((entry) => [entry.hash, entry.override ?? entry.machine ?? '']),
        ),
      );
    } catch (failure) {
      setError(errorMessage(failure));
    }
  }, [storefront, lang]);
  useEffect(() => {
    void load();
  }, [load]);

  if (chosen.length === 0) {
    return null;
  }
  /** Only the saved string changes: what is typed in every other one stays. */
  const save = async (entry: TranslationString) => {
    setError('');
    const trimmed = (typed[entry.hash] ?? '').trim();
    const text = trimmed === '' ? null : trimmed;
    try {
      await storefront.setTranslation(lang, entry.hash, text);
      const saved = withOverride(entry, text);
      setStrings((current) =>
        current?.map((candidate) => (candidate.hash === entry.hash ? saved : candidate)),
      );
      setTyped((current) => ({
        ...current,
        [entry.hash]: saved.override ?? saved.machine ?? '',
      }));
    } catch (failure) {
      setError(errorMessage(failure));
    }
  };
  return (
    <Section
      title="Translations"
      description="What visitors see in other languages. Machine translations appear on their own; yours always win. Approve a machine translation to make it yours."
    >
      {beyondPlan.length === 0 ? null : (
        <Notice tone="warn">
          Your plan translates {cap} language{cap === 1 ? '' : 's'} besides your catalog&apos;s:{' '}
          {beyondPlan.join(', ')} {beyondPlan.length === 1 ? 'is' : 'are'} not translated or offered
          to visitors. Choose a bigger plan, or take {beyondPlan.length === 1 ? 'it' : 'them'} out
          in Settings.
        </Notice>
      )}
      {languages.length === 0 ? null : (
        <select
          className="input w-auto"
          aria-label="Language"
          value={lang}
          onChange={(event) => setLang(event.target.value)}
        >
          {languages.map((code) => (
            <option key={code} value={code}>
              {code}
            </option>
          ))}
        </select>
      )}
      {error === '' ? null : <Notice tone="error">{error}</Notice>}
      {strings === undefined ? null : (
        <ul className="flex flex-col gap-8">
          {strings.map((entry) => (
            <TranslationRow
              key={entry.hash}
              entry={entry}
              typed={typed[entry.hash] ?? ''}
              onType={(text) => setTyped((current) => ({ ...current, [entry.hash]: text }))}
              onSave={() => void save(entry)}
            />
          ))}
        </ul>
      )}
    </Section>
  );
}
