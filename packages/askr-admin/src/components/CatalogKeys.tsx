import { KIND_CATALOG_AUTH, type StoreConfig, buildCatalogAuth } from '@elisym/askr';
import { assertNotRevoked } from '@elisym/commerce';
import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { type SessionDeps, postSigned } from '../lib/deps';
import { errorMessage } from '../lib/errors';
import { HELP } from '../lib/help';
import { keepWriter, keptWriters } from '../lib/inventory';
import { nextAuthDate, savedMessage } from '../lib/save';
import { parsePublicKey } from '../lib/signer';
import {
  type AuthorityRead,
  readAuthority,
  readOwnerCatalogEvents,
  tooManyWritersMessage,
} from '../lib/store-data';
import { writerInventory } from '../lib/take-over';
import type { StoreView } from '../lib/types';
import { Notice } from './Notice';
import { RevokeWriter } from './RevokeWriter';
import { Section } from './Section';
import { TextField } from './TextField';
import { WriterRow } from './WriterRow';

interface Props {
  deps: SessionDeps;
  view: StoreView;
  config: StoreConfig | undefined;
}

type CatalogRead = Awaited<ReturnType<typeof readOwnerCatalogEvents>>;

/**
 * The keys that write the owner catalog (30497 catalog keys, 30490 PayCore
 * stores): authorize a catalog key, revoke one with a take-over (D5), and the
 * rollout inventory that asks to keep or revoke each key with products.
 */
export function CatalogKeys({ deps, view, config }: Props) {
  const [authority, setAuthority] = useState<AuthorityRead>();
  const [catalog, setCatalog] = useState<CatalogRead>();
  const [readError, setReadError] = useState('');
  const [pasted, setPasted] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const [revoking, setRevoking] = useState<string>();
  const [kept, setKept] = useState(() => keptWriters(deps.signer.pubkey));

  const read = useCallback(async () => {
    try {
      const now = deps.now();
      const [authorities, owned] = await Promise.all([
        readAuthority(deps.reader, deps.signer.pubkey, now),
        readOwnerCatalogEvents(deps.reader, deps.signer.pubkey, now),
      ]);
      setAuthority(authorities);
      setCatalog(owned);
      setReadError('');
    } catch {
      setAuthority(undefined);
      setCatalog(undefined);
      setReadError(
        'The authorized keys could not be read, so none can be authorized or revoked until they are. Retry in a moment.',
      );
    }
  }, [deps]);

  useEffect(() => {
    void read();
  }, [read]);

  const authorize = async () => {
    setBusy(true);
    setError('');
    setDone('');
    try {
      const key = parsePublicKey(pasted);
      if (key === undefined) {
        throw new Error('Paste the key: it starts with npub1.');
      }
      if (authority === undefined) {
        throw new Error('The authorized keys are not read yet. Retry in a moment.');
      }
      // A revoked key is never authorized again (D10): a new key takes its place.
      try {
        assertNotRevoked(authority.events, deps.signer.pubkey, key, KIND_CATALOG_AUTH);
      } catch {
        throw new Error(
          'You revoked this key, and a revoked key is never authorized again. Make a new key and authorize that one.',
        );
      }
      const mode = key === view.catalogKey ? 'hosted' : 'self-host';
      const createdAt = nextAuthDate(key, deps.now(), authority.newestAt, deps.journal);
      const event = await deps.signer.signEvent(buildCatalogAuth({ key, mode, createdAt }));
      await postSigned(deps, [event]);
      setPasted('');
      setDone(savedMessage(view));
      await read();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };

  const usesOf = (key: string): string[] => {
    const uses: string[] = [];
    if (key === view.catalogKey) {
      uses.push('the server key of this admin');
    }
    if (key === config?.catalogKey) {
      uses.push('your product source');
    }
    if (key === config?.policyKey) {
      uses.push('your policies');
    }
    return uses;
  };

  const names = new Map<string, string>([[view.catalogKey, 'Askr (server key)']]);
  for (const store of authority?.stores ?? []) {
    names.set(store.key, 'your PayCore store');
  }

  let list: ReactNode = null;
  let inventoryNotice: ReactNode = null;
  if (catalog !== undefined && !catalog.ok) {
    list = <Notice tone="error">{tooManyWritersMessage(catalog.count)}</Notice>;
  } else if (catalog !== undefined) {
    const now = deps.now();
    const entries = writerInventory(catalog.events, deps.signer.pubkey, catalog.writers, now);
    const toReview = entries.filter(
      (entry) => entry.versions > 0 && entry.key !== view.catalogKey && !kept.has(entry.key),
    );
    if (toReview.length > 0) {
      inventoryNotice = (
        <Notice tone="warn">
          {toReview.length === 1 ? 'One key writes' : `${toReview.length} keys write`} your catalog
          and {toReview.length === 1 ? 'is' : 'are'} not reviewed yet. Every product a key writes is
          sold through PayCore once your store sells the catalog: keep each key you use, revoke the
          rest.
        </Notice>
      );
    }
    const canRetire =
      view.status === 'active' &&
      catalog.writers.catalogKeys.has(view.catalogKey) &&
      view.catalogRotation?.compromised !== true;
    list =
      entries.length === 0 ? (
        <p className="text-14 text-text-2">No key is authorized yet.</p>
      ) : (
        <ul className="border-line rounded-10 rows flex flex-col border">
          {entries.map((entry) => (
            <WriterRow
              key={entry.key}
              entry={entry}
              uses={usesOf(entry.key)}
              isServerKey={entry.key === view.catalogKey}
              kept={kept.has(entry.key)}
              now={now}
              busy={busy}
              onKeep={() => setKept(keepWriter(deps.signer.pubkey, entry.key))}
              onRevoke={() => {
                setDone('');
                setRevoking(entry.key);
              }}
              {...(revoking === entry.key
                ? {
                    revoking: (
                      <RevokeWriter
                        deps={deps}
                        writer={entry.key}
                        events={catalog.events}
                        writers={catalog.writers.writers}
                        canRetire={canRetire}
                        names={names}
                        newestAt={authority?.newestAt}
                        onCancel={() => setRevoking(undefined)}
                        onDone={async (message) => {
                          setRevoking(undefined);
                          setDone(message);
                          await read();
                        }}
                      />
                    ),
                  }
                : {})}
            />
          ))}
        </ul>
      );
  }

  return (
    <Section
      title="Catalog keys"
      info={HELP.catalogKeys}
      description="The keys that write your catalog: Askr's server key, your PayCore store, and any key you authorize to publish from your backend, the SDK or an AI agent."
    >
      {readError === '' ? null : (
        <Notice tone="warn">
          {readError}{' '}
          <button type="button" className="underline" onClick={() => void read()}>
            Retry
          </button>
        </Notice>
      )}
      <Notice tone="info">
        Every key here sets the prices PayCore charges: a product any catalog key (an agent or a
        self-host key too) publishes or reprices sells at that price through your PayCore store.
      </Notice>
      {inventoryNotice}
      {list}
      <div className="flex flex-col gap-12">
        <TextField
          id="authorize-key"
          info={HELP.catalogKey}
          label="Authorize a catalog key"
          value={pasted}
          placeholder="npub1..."
          hint="The public key your backend, SDK or MCP server publishes your products with."
          onChange={setPasted}
        />
        <div className="flex justify-end">
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || authority === undefined || pasted.trim() === ''}
            onClick={() => void authorize()}
          >
            Sign and authorize
          </button>
        </div>
      </div>
      {error === '' ? null : <Notice tone="error">{error}</Notice>}
      {done === '' ? null : <Notice tone="success">{done}</Notice>}
    </Section>
  );
}
