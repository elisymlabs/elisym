import { type ReactNode, useState } from 'react';
import { errorMessage } from '../lib/errors';
import { type StoreForm, originEntries } from '../lib/store-form';
import { Notice } from './Notice';
import { StoreFields } from './StoreFields';

interface Props {
  initial: StoreForm;
  submitLabel: string;
  /** Signs and posts; a thrown error is shown under the form. */
  onSubmit: (form: StoreForm) => Promise<string>;
  /** False while something must be settled first (shown in `children`). */
  canSubmit?: boolean;
  /** Shown just above the submit button. */
  children?: ReactNode;
}

export function StoreSettingsForm({
  initial,
  submitLabel,
  onSubmit,
  canSubmit = true,
  children,
}: Props) {
  const [form, setForm] = useState(initial);
  /**
   * A store with no site of its own (the storefront alone) cannot get its owner key back: the
   * recovery proves a site (Q5). Saving it asks the merchant to have kept the key first.
   */
  const noOwnSite = form.storefront && originEntries(form.origins).length === 0;
  const [backedUp, setBackedUp] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');

  const submit = async () => {
    if (noOwnSite && !backedUp) {
      setError('Tick that you have a copy of your secret key first.');
      return;
    }
    setBusy(true);
    setError('');
    setDone('');
    try {
      setDone(await onSubmit(form));
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="flex flex-col gap-24"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <StoreFields form={form} onChange={setForm} />
      {noOwnSite ? (
        <Notice tone="warn">
          <span className="flex flex-col gap-8">
            Without a site of your own, a lost secret key cannot be recovered: keep a copy of it (in
            a password manager, or the key file you saved when you made the store) before you save.
            <label className="flex items-center gap-8">
              <input
                type="checkbox"
                checked={backedUp}
                onChange={(event) => setBackedUp(event.target.checked)}
              />
              I have a copy of my secret key
            </label>
          </span>
        </Notice>
      ) : null}
      {error === '' ? null : <Notice tone="error">{error}</Notice>}
      {done === '' ? null : <Notice tone="success">{done}</Notice>}
      {children}
      {/* A solid bar that stays in reach at the bottom of the screen while the form scrolls. */}
      <div className="card sticky bottom-16 z-10 flex flex-wrap items-center justify-between gap-12 px-16 py-12 shadow-lg">
        <p className="text-13 text-text-2">
          Saving signs these settings with your secret key and replaces the previous ones.
        </p>
        <button
          type="submit"
          className="btn btn-primary"
          disabled={busy || !canSubmit || (noOwnSite && !backedUp)}
        >
          {busy ? 'Signing...' : submitLabel}
        </button>
      </div>
    </form>
  );
}
