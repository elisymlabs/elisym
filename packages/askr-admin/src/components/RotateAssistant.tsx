import { type StoreConfig, decryptPrivateConfigWith } from '@elisym/askr';
import { useState } from 'react';
import { type SessionDeps, postSigned } from '../lib/deps';
import { errorMessage } from '../lib/errors';
import { HELP } from '../lib/help';
import { newestConfig } from '../lib/save';
import { npubOf } from '../lib/signer';
import { readAuthority } from '../lib/store-data';
import { authorizationsOf, formOfConfig, signStoreEvents } from '../lib/store-form';
import type { StoreView } from '../lib/types';
import { ConfigUnreadable } from './ConfigUnreadable';
import { Notice } from './Notice';
import { Section } from './Section';

interface Props {
  deps: SessionDeps;
  view: StoreView;
  config: StoreConfig | undefined;
  /** Set when the relay could not be read: no rotation starts over an unknown config. */
  configError: string;
  onRetry: () => Promise<void>;
  onChanged: () => Promise<void>;
}

/** Rotate the assistant key A (1.5): the server makes the next A, O re-signs the config naming it. */
export function RotateAssistant({ deps, view, config, configError, onRetry, onChanged }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');

  const rotate = async () => {
    setBusy(true);
    setError('');
    setDone('');
    try {
      // The newest settings: the relay's, or a save the server stored but has not published.
      const source = newestConfig(config, deps.journal);
      const privatePart =
        source === undefined
          ? undefined
          : await decryptPrivateConfigWith(source, deps.signer.decrypt);
      if (source !== undefined && privatePart === undefined) {
        throw new Error(
          'The private instructions could not be decrypted, so the settings cannot be signed for a new key. Open Settings, enter them again and save, then rotate.',
        );
      }
      const { nextAssistant } = await deps.api.rotateAssistant();
      if (typeof nextAssistant !== 'string') {
        throw new Error('The server did not return a new assistant key. Retry.');
      }
      if (source === undefined || privatePart === undefined) {
        setDone(
          'A new assistant key is ready. Open Settings and save to sign settings that name it.',
        );
        await onChanged();
        return;
      }
      const form = formOfConfig(source, privatePart);
      const keys = { assistant: nextAssistant, serverKey: view.catalogKey };
      const authority = await readAuthority(deps.reader, deps.signer.pubkey, deps.now());
      const events = await signStoreEvents({
        form,
        keys,
        signer: deps.signer,
        now: deps.now(),
        previousCreatedAt: source.createdAt,
        // Only the config changes: the source's authorizations (both keys of a PayCore store)
        // stay as they are.
        authorized: new Set(
          authorizationsOf(form, view.catalogKey).map((authorization) => authorization.key),
        ),
        authorityEvents: authority.events,
      });
      await postSigned(deps, events);
      setDone(
        'Signed. The current assistant keeps answering until the new settings are published; then the new one takes over.',
      );
      await onChanged();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section
      title="Assistant key"
      info={HELP.assistantKey}
      description="Rotate it if you think it leaked. Your settings are signed again for the new key, and its private instructions are encrypted to it."
    >
      <dl className="kv">
        <div>
          <dt>Current</dt>
          <dd className="text-13 font-mono">{npubOf(view.assistant)}</dd>
        </div>
        {view.nextAssistant === null ? null : (
          <div>
            <dt>Next</dt>
            <dd className="text-13 font-mono">{npubOf(view.nextAssistant)}</dd>
          </div>
        )}
      </dl>
      {view.nextAssistant === null ? null : (
        <Notice tone="info">
          A rotation is under way. It completes once settings naming the next key are published.
        </Notice>
      )}
      {configError === '' ? null : <ConfigUnreadable error={configError} onRetry={onRetry} />}
      {error === '' ? null : <Notice tone="error">{error}</Notice>}
      {done === '' ? null : <Notice tone="success">{done}</Notice>}
      <div className="flex justify-end">
        <button
          type="button"
          className="btn"
          disabled={busy || configError !== ''}
          onClick={() => void rotate()}
        >
          {view.nextAssistant === null ? 'Rotate assistant key' : 'Sign settings for the next key'}
        </button>
      </div>
    </Section>
  );
}
