import type { StoreConfig } from '@elisym/askr';
import { useCallback, useEffect, useState } from 'react';
import { errorMessage } from '../lib/errors';
import type { StorefrontApi, TranslationString } from '../lib/storefront';
import { Notice } from './Notice';
import { Section } from './Section';

interface Props {
  storefront: StorefrontApi;
  config: StoreConfig | undefined;
}

/**
 * The storefront's translations (7, m7): every text a visitor sees, its machine translation
 * (marked as such until reviewed) and the merchant's own, which always wins and is never
 * replaced. Safety labels are worth a look first.
 */
export function TranslationsSection({ storefront, config }: Props) {
  const languages = config?.storefront?.languages.filter((lang) => lang !== config.language) ?? [];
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

  if (languages.length === 0) {
    return null;
  }
  const save = async (entry: TranslationString) => {
    setError('');
    const text = (typed[entry.hash] ?? '').trim();
    try {
      await storefront.setTranslation(lang, entry.hash, text === '' ? null : text);
      await load();
    } catch (failure) {
      setError(errorMessage(failure));
    }
  };
  return (
    <Section
      title="Translations"
      description="What visitors see in other languages. Machine translations appear on their own; yours always win."
    >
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
      {error === '' ? null : <Notice tone="error">{error}</Notice>}
      {strings === undefined ? null : (
        <ul className="flex flex-col gap-8">
          {strings.map((entry) => (
            <li key={entry.hash} className="flex flex-col gap-4">
              <span className="text-13">{entry.text}</span>
              <div className="flex flex-wrap items-center gap-8">
                <input
                  className="input grow"
                  aria-label={`Translation of ${entry.text}`}
                  value={typed[entry.hash] ?? ''}
                  placeholder="Not translated yet"
                  onChange={(event) =>
                    setTyped((current) => ({ ...current, [entry.hash]: event.target.value }))
                  }
                />
                {entry.override === undefined && entry.machine !== undefined ? (
                  <span className="text-12 text-text-3">machine translated</span>
                ) : null}
                <button
                  type="button"
                  className="btn"
                  disabled={(typed[entry.hash] ?? '') === (entry.override ?? entry.machine ?? '')}
                  onClick={() => void save(entry)}
                >
                  Save
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}
