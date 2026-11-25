import type { StoreConfig } from '@elisym/askr';
import { useCallback, useEffect, useState } from 'react';
import { ApiError } from '../lib/api';
import { errorMessage } from '../lib/errors';
import { npubOf } from '../lib/signer';
import type { StorefrontApi, StorefrontView } from '../lib/storefront';
import { CopyBlock } from './CopyBlock';
import { Notice } from './Notice';
import { Section } from './Section';
import { TextField } from './TextField';

interface Props {
  storefront: StorefrontApi;
  config: StoreConfig | undefined;
  /** The store owner's hex key: the site proof names it as the Store ID. */
  owner: string;
}

type Status = { tone: 'error' | 'success'; text: string } | undefined;

const SLUG_REASONS: Readonly<Record<string, string>> = {
  invalid:
    'Use 3 to 40 lowercase letters, digits and hyphens, not starting or ending with a hyphen.',
  reserved: 'That address is reserved. Pick another.',
  taken: 'Another store uses that address. Pick another.',
  held: 'That address is held for the store that used it. Pick another.',
  confusable: 'That address looks too much like another store’s. Pick another.',
  daily_limit: 'You changed the address 3 times today. Try again tomorrow.',
  monthly_limit: 'You changed the address 3 times this month. Try again next month.',
};

function slugError(failure: unknown): string {
  const reason =
    typeof failure === 'object' && failure !== null ? Reflect.get(failure, 'reason') : undefined;
  return typeof reason === 'string' && SLUG_REASONS[reason] !== undefined
    ? SLUG_REASONS[reason]
    : errorMessage(failure);
}

/** Why a site check did not prove the site (the server's `site_not_proven` reason). */
const SITE_REASONS: Readonly<Record<string, (origin: string) => string>> = {
  not_found: (origin) =>
    `Neither the tag on the home page of ${origin} nor ${origin}/.well-known/askr names your Store ID. Add one, wait a minute if your site caches pages, and check again.`,
  fetch_failed: (origin) =>
    `${origin} could not be read. Check that it is up and open to everyone, then check again.`,
  blocked: (origin) =>
    `${origin} refused the check, most often a bot check in front of the site. Let Askr read the home page or /.well-known/askr, then check again.`,
  not_configured: (origin) =>
    `${origin} is not one of your store's sites in the published settings. Add it in Settings first.`,
};

function siteError(failure: unknown, origin: string): string {
  if (failure instanceof ApiError && failure.code === 'site_not_proven') {
    const explain = SITE_REASONS[failure.reason ?? ''];
    if (explain !== undefined) {
      return explain(origin);
    }
  }
  return errorMessage(failure);
}

/**
 * The storefront's address (2.4) and the sites a QR code may lead to when there is no storefront
 * (3): the page lives at askr.elisym.network/s/<address>.
 */
export function StorefrontSection({ storefront, config, owner }: Props) {
  const [view, setView] = useState<StorefrontView>();
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<Status>();

  const load = useCallback(async () => {
    try {
      const read = await storefront.view();
      setView(read);
      setTyped(read.slug ?? '');
    } catch (failure) {
      setStatus({ tone: 'error', text: errorMessage(failure) });
    }
  }, [storefront]);
  useEffect(() => {
    void load();
  }, [load]);

  /** Releasing the live address waits for a second press. */
  const [releasing, setReleasing] = useState(false);

  const act = async (
    work: () => Promise<StorefrontView>,
    done: string,
    explain: (failure: unknown) => string = slugError,
  ) => {
    setBusy(true);
    setStatus(undefined);
    setReleasing(false);
    try {
      const next = await work();
      setView(next);
      setTyped(next.slug ?? '');
      setStatus({ tone: 'success', text: done });
    } catch (failure) {
      setStatus({ tone: 'error', text: explain(failure) });
    } finally {
      setBusy(false);
    }
  };

  const slug = typed.trim().toLowerCase();
  const enabled = config?.storefront !== undefined;
  return (
    <Section
      title="Storefront page"
      description="A page of your products with the assistant, for a menu QR code or a shop without a site. Turn it on in Settings, then pick its address here."
    >
      {enabled ? null : (
        <Notice tone="info">The storefront is off: turn it on in Settings, Storefront.</Notice>
      )}
      {view?.takenDown === true ? (
        <Notice tone="error">The storefront was taken down. Message us with your Store ID.</Notice>
      ) : null}
      {view?.url === null || view?.url === undefined ? null : (
        <p className="text-13">
          Your page:{' '}
          <a className="link" href={view.url} target="_blank" rel="noopener noreferrer">
            {view.url}
          </a>
        </p>
      )}
      <TextField
        id="storefront-slug"
        label="Page address"
        value={typed}
        placeholder="cafe-roma"
        hint="askr.elisym.network/s/ and this. You can change it 3 times a month."
        onChange={(value) => {
          setTyped(value);
          setStatus(undefined);
        }}
      />
      {status === undefined ? null : <Notice tone={status.tone}>{status.text}</Notice>}
      <div className="flex flex-wrap gap-8">
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy || slug === '' || slug === view?.slug}
          onClick={() => void act(() => storefront.setSlug(slug), 'Address saved.')}
        >
          Save address
        </button>
        {view?.slug === null || view?.slug === undefined || releasing ? null : (
          <button type="button" className="btn" disabled={busy} onClick={() => setReleasing(true)}>
            Let it go
          </button>
        )}
      </div>
      {releasing && view?.slug !== null && view?.slug !== undefined ? (
        <Notice tone="warn">
          <span className="flex flex-col gap-8">
            Let {view.slug} go? Your page stops opening at this address, and links shared with it
            stop working. It is held for you for a while; after that another store can take it.
            <span className="flex flex-wrap gap-8">
              <button
                type="button"
                className="btn btn-danger"
                disabled={busy}
                onClick={() => void act(() => storefront.releaseSlug(), 'Address let go.')}
              >
                Yes, let it go
              </button>
              <button type="button" className="btn" onClick={() => setReleasing(false)}>
                Keep it
              </button>
            </span>
          </span>
        </Notice>
      ) : null}
      {view === undefined || view.held.length === 0 ? null : (
        <p className="text-13 text-text-2">
          Kept for you for a year: {view.held.map((entry) => entry.slug).join(', ')}
        </p>
      )}
      {config === undefined || config.origins.length === 0 ? null : (
        <div className="flex flex-col gap-8">
          <h3 className="text-14 font-semibold">Your sites for QR codes</h3>
          <p className="text-13 text-text-2">
            With the storefront off, a QR code opens the chat on a site you proved is yours. Add
            this tag to the site&apos;s home page, or serve a small text file at /.well-known/askr
            with your Store ID on a line of its own, then press Check this site. Keep it there: Askr
            checks it again every week, and stops sending QR codes to a site it cannot read three
            times in a row.
          </p>
          <CopyBlock
            label="Meta tag"
            text={`<meta name="askr-verification" content="${npubOf(owner)}">`}
          />
          {config.origins.map((origin) => {
            const proven = view?.verifiedOrigins.includes(origin) === true;
            return (
              <div key={origin} className="text-13 flex flex-wrap items-center gap-8">
                <span>{origin}</span>
                {proven ? (
                  <span className="text-green">proven</span>
                ) : (
                  <button
                    type="button"
                    className="btn"
                    disabled={busy}
                    aria-label={`Check this site: ${origin}`}
                    onClick={() =>
                      void act(
                        () => storefront.verifySite(origin),
                        `${origin} proven.`,
                        (failure) => siteError(failure, origin),
                      )
                    }
                  >
                    Check this site
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </Section>
  );
}
