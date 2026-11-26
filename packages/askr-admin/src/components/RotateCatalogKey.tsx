import {
  KIND_CATALOG_AUTH,
  KIND_CONFIG,
  CONFIG_D_TAG,
  type Policy,
  type StoreConfig,
  buildCatalogAuth,
  buildCatalogRevocation,
  decryptPrivateConfigWith,
  writerDeletionFilters,
} from '@elisym/askr';
import { KIND_PRODUCT, assertNotRevoked, tagValue } from '@elisym/commerce';
import type { NostrEvent } from 'nostr-tools';
import { type ReactNode, useState } from 'react';
import { SYNC_POLL_MS } from '../constants';
import type { CatalogRotationRequest } from '../lib/api';
import type { SessionDeps } from '../lib/deps';
import { errorMessage } from '../lib/errors';
import { newestConfig, nextAuthDate } from '../lib/save';
import { npubOf } from '../lib/signer';
import {
  readAuthority,
  readOwnerCatalogEvents,
  readPolicies,
  tooManyWritersMessage,
} from '../lib/store-data';
import { type StoreForm, authorizationsOf, formOfConfig, signStoreEvents } from '../lib/store-form';
import {
  type TakeOverChoice,
  type TakeOverEntry,
  keyName,
  takeOverEntries,
  takeOverItems,
} from '../lib/take-over';
import type { CatalogRotationView, StoreView } from '../lib/types';
import { Notice } from './Notice';
import { PolicyReview } from './PolicyReview';
import { Section } from './Section';
import { TakeOverReview } from './TakeOverReview';

interface Props {
  deps: SessionDeps;
  view: StoreView;
  config: StoreConfig | undefined;
  /** Read the store again (its rotation state) after a step. */
  onChanged: () => Promise<void>;
  /** How long step 2's sync is waited for between polls; tests shorten it. */
  pollMs?: number;
}

/** Polls of `GET /store` while step 2's paced sync runs (about ten minutes at the default pace). */
const MAX_MIGRATE_POLLS = 200;

const STEP_LABELS = [
  'Authorize the new key',
  'Sign your products and policies again as the new key',
  'Sign settings naming the new key',
  'Switch Askr to the new key',
  'Revoke the old key',
];

interface Review {
  entries: TakeOverEntry[];
  policies: Policy[];
}

/** The read config's keys with `from` replaced by `next`, wherever it named the old server key. */
function withServerKey(form: StoreForm, from: string, next: string): StoreForm {
  const swap = (key: string) => (key === from ? next : key);
  return {
    ...form,
    merchantKey: form.merchantKey === npubOf(from) ? npubOf(next) : form.merchantKey,
    ...(form.keptPolicy === undefined
      ? {}
      : {
          keptPolicy: {
            ...form.keptPolicy,
            catalogKey: swap(form.keptPolicy.catalogKey),
            policyKey: swap(form.keptPolicy.policyKey),
          },
        }),
  };
}

/**
 * Rotate the server catalog key K (D5): the server makes K' and every role K
 * holds moves to it, one step at a time, each on the relay before the next. A
 * step that failed is retried with the same K'. Revoking K as compromised is
 * always allowed: it is revoked at once, and nothing writes for the store until
 * the rotation switches to K'.
 */
export function RotateCatalogKey({ deps, view, config, onChanged, pollMs = SYNC_POLL_MS }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const [confirmingCompromised, setConfirmingCompromised] = useState(false);
  const [review, setReview] = useState<Review>();
  const [choices, setChoices] = useState<ReadonlyMap<string, TakeOverChoice>>(new Map());
  const [keptPolicies, setKeptPolicies] = useState<ReadonlySet<string>>(new Set());
  const rotation = view.catalogRotation;
  if (rotation === undefined) {
    return null;
  }

  const run = async (work: () => Promise<string>) => {
    setBusy(true);
    setError('');
    setDone('');
    try {
      setDone(await work());
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
      await onChanged().catch(() => undefined);
    }
  };

  const send = async (request: CatalogRotationRequest): Promise<CatalogRotationView> => {
    const answer = await deps.api.rotateCatalogKey(request);
    if ('event' in request && request.event !== undefined) {
      deps.journal.note([request.event]);
    }
    return answer.rotation;
  };

  const revocationOf = async (key: string) => {
    const authority = await readAuthority(deps.reader, deps.signer.pubkey, deps.now());
    const createdAt = nextAuthDate(key, deps.now(), authority.newestAt, deps.journal);
    return deps.signer.signEvent(buildCatalogRevocation(key, createdAt));
  };

  const begin = (compromised: boolean) =>
    run(async () => {
      setConfirmingCompromised(false);
      const event = compromised ? await revocationOf(view.catalogKey) : undefined;
      await send(
        event === undefined ? { action: 'begin' } : { action: 'begin', compromised: true, event },
      );
      return compromised
        ? 'The server key is revoked. Continue the rotation below so Askr can write your catalog again.'
        : 'A new catalog key is ready. Continue to move your catalog to it.';
    });

  const loadReview = async (from: string, compromised: boolean) => {
    const now = deps.now();
    const read = await readOwnerCatalogEvents(deps.reader, deps.signer.pubkey, now);
    if (!read.ok) {
      throw new Error(tooManyWritersMessage(read.count));
    }
    // After a compromised revoke the old key writes no more, so its own events are read apart.
    const extra: NostrEvent[] = [];
    if (!read.writers.writers.has(from)) {
      const own = await deps.reader.query({ kinds: [KIND_PRODUCT], authors: [from] });
      const ds = own.flatMap((event) => {
        const d = tagValue(event.tags, 'd');
        return d === undefined ? [] : [d];
      });
      extra.push(...own);
      // Its deletions of those addresses only, by `#a`: never an unfiltered kind 5 read.
      for (const filter of ds.length === 0 ? [] : writerDeletionFilters([from], ds)) {
        extra.push(...(await deps.reader.query(filter)));
      }
    }
    const entries = takeOverEntries([...read.events, ...extra], read.writers.writers, from, now);
    const policies = await readPolicies(deps.reader, from, now);
    setReview({ entries, policies });
    setChoices(new Map());
    // A compromised key's texts are kept only when the owner confirms each (never by default).
    setKeptPolicies(new Set(compromised ? [] : policies.map((policy) => policy.slug)));
  };

  const waitForMigration = async (next: string): Promise<void> => {
    for (let polls = 0; polls < MAX_MIGRATE_POLLS; polls += 1) {
      const fresh = await deps.api.store();
      const state = fresh.catalogRotation;
      if (state === undefined || state.next !== next) {
        throw new Error('The rotation changed meanwhile. Read the page again.');
      }
      if (state.step >= 2) {
        return;
      }
      if (fresh.catalogSync?.state === 'failed') {
        throw new Error(
          `Signing your products as the new key failed: ${fresh.catalogSync.error}. Continue to retry.`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
    throw new Error('Signing your products as the new key is still running. Continue later.');
  };

  const signConfig = async (from: string, next: string) => {
    const source = newestConfig(config, deps.journal);
    if (source === undefined) {
      throw new Error('Your settings are not read yet, so they cannot be signed for the new key.');
    }
    const privatePart = await decryptPrivateConfigWith(source, deps.signer.decrypt);
    if (privatePart === undefined) {
      throw new Error(
        'The private instructions could not be decrypted, so the settings cannot be signed for the new key. Open Settings, enter them again and save, then continue.',
      );
    }
    const form = withServerKey(formOfConfig(source, privatePart), from, next);
    const authority = await readAuthority(deps.reader, deps.signer.pubkey, deps.now());
    const [event] = await signStoreEvents({
      form,
      keys: { assistant: view.nextAssistant ?? view.assistant, serverKey: next },
      signer: deps.signer,
      now: deps.now(),
      previousCreatedAt: Math.max(
        source.createdAt,
        deps.journal.latest(KIND_CONFIG, CONFIG_D_TAG)?.created_at ?? 0,
      ),
      // The new key was authorized in step 1, and the source's other keys stay as they are.
      authorized: new Set(authorizationsOf(form, next).map((authorization) => authorization.key)),
      authorityEvents: authority.events,
    });
    if (event === undefined) {
      throw new Error('The settings could not be signed.');
    }
    return event;
  };

  /** The next step after the last one done; step 2 needs the review first. */
  const advance = (state: CatalogRotationView) =>
    run(async () => {
      const { next, from } = state;
      if (next === null || from === null) {
        throw new Error('No rotation is under way.');
      }
      if (state.step === 0) {
        const authority = await readAuthority(deps.reader, deps.signer.pubkey, deps.now());
        assertNotRevoked(authority.events, deps.signer.pubkey, next, KIND_CATALOG_AUTH);
        const createdAt = nextAuthDate(next, deps.now(), authority.newestAt, deps.journal);
        const event = await deps.signer.signEvent(
          buildCatalogAuth({ key: next, mode: 'hosted', createdAt }),
        );
        await send({ action: 'authorize', event });
        await loadReview(from, state.compromised);
        return 'The new key is authorized. Review your products and policies below.';
      }
      if (state.step === 1) {
        if (review === undefined) {
          await loadReview(from, state.compromised);
          return 'Review your products and policies below, then continue.';
        }
        const mode = state.compromised ? 'compromised' : 'retire';
        const items = takeOverItems(review.entries, choices, mode);
        const policies = review.policies
          .filter((policy) => keptPolicies.has(policy.slug))
          .map((policy) => ({ slug: policy.slug, title: policy.title, body: policy.body }));
        await send({ action: 'migrate', items, policies });
        await waitForMigration(next);
        setReview(undefined);
        return 'Your products and policies are signed as the new key. Continue to sign your settings.';
      }
      if (state.step === 2) {
        await send({ action: 'config', event: await signConfig(from, next) });
        return 'Your settings name the new key. Continue to switch Askr to it.';
      }
      if (state.step === 3) {
        await send({ action: 'swap' });
        return 'Askr writes as the new key now. Continue to revoke the old one.';
      }
      await send({ action: 'revoke', event: await revocationOf(from) });
      return 'Done: the old catalog key is revoked and the new one holds every role.';
    });

  const abort = (next: string) =>
    run(async () => {
      await send({ action: 'abort', event: await revocationOf(next) });
      setReview(undefined);
      return rotation.compromised
        ? 'The rotation is stopped and the new key revoked. Your store has no Askr writer until you rotate again.'
        : 'The rotation is stopped and the new key revoked. Askr keeps writing as the current key.';
    });

  const { next, from, step, compromised } = rotation;
  let body: ReactNode;
  if (next === null) {
    body = (
      <div className="flex flex-col gap-12">
        {compromised ? (
          <Notice tone="error">
            Your server key is revoked as compromised, so nothing publishes your products until a
            rotation switches Askr to a new key. Your connector is paused meanwhile.
          </Notice>
        ) : null}
        {confirmingCompromised ? (
          <Notice tone="error">
            <span className="flex flex-col gap-8">
              <span>
                Revoke the server key now? Its products and policies leave your catalog at once
                (each product falls back to your other keys&apos; version), and your connector and
                admin edits pause until the rotation completes.
              </span>
              <span className="flex gap-8">
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={busy}
                  onClick={() => void begin(true)}
                >
                  Revoke as compromised
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => setConfirmingCompromised(false)}
                >
                  Keep it
                </button>
              </span>
            </span>
          </Notice>
        ) : null}
        <div className="flex flex-wrap justify-end gap-8">
          {compromised || confirmingCompromised ? null : (
            <button
              type="button"
              className="btn btn-ghost btn-danger"
              disabled={busy || view.status !== 'active'}
              onClick={() => setConfirmingCompromised(true)}
            >
              Revoke as compromised...
            </button>
          )}
          <button
            type="button"
            className="btn"
            disabled={busy || view.status !== 'active'}
            onClick={() => void begin(false)}
          >
            Rotate catalog key
          </button>
        </div>
      </div>
    );
  } else {
    body = (
      <div className="flex flex-col gap-12">
        {compromised ? (
          <Notice tone="error">
            Your store has no Askr writer until the switch (step 4): your connector and admin edits
            are paused.
          </Notice>
        ) : null}
        <dl className="kv">
          <div>
            <dt>Current</dt>
            <dd className="text-13 font-mono">{npubOf(from ?? view.catalogKey)}</dd>
          </div>
          <div>
            <dt>New</dt>
            <dd className="text-13 font-mono">{npubOf(next)}</dd>
          </div>
        </dl>
        <ol className="text-14 flex flex-col gap-4">
          {STEP_LABELS.map((label, index) => (
            <li key={label} className={index < step ? 'text-text-3' : ''}>
              {index < step ? 'Done: ' : `${index + 1}. `}
              {label}
            </li>
          ))}
        </ol>
        {step === 1 && review !== undefined ? (
          <div className="flex flex-col gap-12">
            <Notice tone={compromised ? 'warn' : 'info'}>
              {compromised
                ? "The old key may have been used by someone else: each product falls back to your other keys' version unless you keep the old key's, and only the policies you tick are kept."
                : 'The products the old key shows now are signed again as the new key, as they are, with its policies.'}
            </Notice>
            <TakeOverReview
              entries={review.entries}
              mode={compromised ? 'compromised' : 'retire'}
              choices={choices}
              onChoose={(d, choice) => setChoices((current) => new Map(current).set(d, choice))}
              nameOf={(key) =>
                keyName(
                  new Map([
                    [from ?? '', 'the old server key'],
                    [next, 'the new server key'],
                  ]),
                  key,
                )
              }
              disabled={busy}
            />
            <PolicyReview
              policies={review.policies}
              kept={keptPolicies}
              onToggle={(slug, keep) =>
                setKeptPolicies((current) => {
                  const updated = new Set(current);
                  if (keep) {
                    updated.add(slug);
                  } else {
                    updated.delete(slug);
                  }
                  return updated;
                })
              }
              disabled={busy}
            />
          </div>
        ) : null}
        <div className="flex flex-wrap justify-end gap-8">
          {step < 4 ? (
            <button
              type="button"
              className="btn btn-ghost btn-danger"
              disabled={busy}
              onClick={() => void abort(next)}
            >
              Stop and revoke the new key
            </button>
          ) : null}
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || view.status !== 'active'}
            onClick={() => void advance(rotation)}
          >
            {step === 1 && review !== undefined ? 'Sign and continue' : 'Continue'}
          </button>
        </div>
      </div>
    );
  }

  return (
    <Section
      title="Catalog key rotation"
      description="Askr's server key signs your admin, CSV and connector products and your policies. Rotate it if you think it leaked; revoke it as compromised if someone else may be using it."
    >
      {body}
      {error === '' ? null : <Notice tone="error">{error}</Notice>}
      {done === '' ? null : <Notice tone="success">{done}</Notice>}
    </Section>
  );
}
