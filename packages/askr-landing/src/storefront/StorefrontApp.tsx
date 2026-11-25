import type { FieldDefinition } from '@elisym/askr';
import {
  LIST_EVENT,
  type ListLine,
  VisitorList,
  applyLanguage,
  resolveLanguage,
  storageArea,
} from '@elisym/askr-widget';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  type Card,
  type Product,
  type Route,
  type StoreHeader,
  fetchPage,
  fetchProduct,
  routeOf,
} from './api';
import { CatalogView } from './CatalogView';
import { ChatElement } from './ChatElement';
import { ListView } from './ListView';
import { ProductView } from './ProductView';
import { ReportLink } from './ReportLink';

interface Props {
  /** The API's fetch; tests pass their own. */
  fetcher?: typeof fetch;
}

type Load =
  | { state: 'loading' }
  | { state: 'missing' }
  | { state: 'unavailable'; reason: string }
  | { state: 'error' }
  | { state: 'ready' };

const UNAVAILABLE: Readonly<Record<string, string>> = {
  taken_down: 'This page was taken down.',
  disabled: 'This store has no page here any more.',
  inactive: 'This store is not open here right now.',
};
const SRC_RE = /^[a-z2-7]{8}$/;

function langKey(owner: string): string {
  return `askr:sf:${owner}:lang`;
}

/** The storefront page (2): the catalog, a product, the visitor's list and the assistant. */
export function StorefrontApp({ fetcher = fetch }: Props) {
  const [route, setRoute] = useState<Route>(() => routeOf(location.pathname));
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [store, setStore] = useState<StoreHeader>();
  const [fields, setFields] = useState<FieldDefinition[]>([]);
  const [cards, setCards] = useState<Card[]>([]);
  const [partial, setPartial] = useState(false);
  const [product, setProduct] = useState<Product>();
  const [lang, setLang] = useState<string | undefined>(
    () => new URLSearchParams(location.search).get('lang') ?? undefined,
  );
  const [src] = useState(() => {
    const given = new URLSearchParams(location.search).get('src');
    return given !== null && SRC_RE.test(given) ? given : undefined;
  });
  const [lines, setLines] = useState<ListLine[]>([]);
  const [listOpen, setListOpen] = useState(false);
  const [chatRequest, setChatRequest] = useState(0);

  const navigate = useCallback((path: string) => {
    history.pushState(null, '', path);
    setRoute(routeOf(path));
    scrollTo(0, 0);
  }, []);
  useEffect(() => {
    const onPop = () => setRoute(routeOf(location.pathname));
    addEventListener('popstate', onPop);
    return () => removeEventListener('popstate', onPop);
  }, []);

  const slug = route.kind === 'none' ? undefined : route.slug;
  const owner = store?.owner;
  const list = useMemo(
    () => (owner === undefined ? undefined : new VisitorList(owner, storageArea('localStorage'))),
    [owner],
  );
  useEffect(() => {
    if (list === undefined) {
      return;
    }
    setLines(list.lines());
    const onList = () => setLines(list.lines());
    addEventListener(LIST_EVENT, onList);
    return () => removeEventListener(LIST_EVENT, onList);
  }, [list]);

  // The catalog: its first page, then the rest one after another (2.5).
  useEffect(() => {
    if (slug === undefined) {
      setLoad({ state: 'missing' });
      return;
    }
    let live = true;
    const run = async () => {
      let cursor: string | undefined;
      let first = true;
      do {
        const answer = await fetchPage(slug, lang, cursor, fetcher);
        if (!live) {
          return;
        }
        if (answer.kind === 'moved') {
          navigate(`/s/${answer.to}`);
          return;
        }
        if (answer.kind !== 'ok') {
          if (first) {
            setLoad(
              answer.kind === 'unavailable'
                ? { state: 'unavailable', reason: answer.reason }
                : { state: answer.kind === 'missing' ? 'missing' : 'error' },
            );
          }
          setPartial(false);
          return;
        }
        const page = answer.body;
        if (first) {
          setStore(page.store);
          setFields(page.schema.fields);
          setCards(page.items);
          setLoad({ state: 'ready' });
          applyLanguage(resolveLanguage([page.store.lang, page.store.language]));
          document.title = page.store.name;
        } else {
          setCards((current) => [...current, ...page.items]);
        }
        first = false;
        cursor = page.cursor ?? undefined;
        setPartial(cursor !== undefined);
      } while (cursor !== undefined);
    };
    void run();
    return () => {
      live = false;
    };
  }, [slug, lang, fetcher, navigate]);

  // A product page: its own read, translated as the catalog.
  useEffect(() => {
    if (route.kind !== 'product') {
      setProduct(undefined);
      return;
    }
    let live = true;
    void fetchProduct(route.slug, route.d, lang, fetcher).then((answer) => {
      if (live) {
        setProduct(answer.kind === 'ok' ? answer.body.product : undefined);
      }
    });
    return () => {
      live = false;
    };
  }, [route, lang, fetcher]);

  const chooseLanguage = (next: string) => {
    setLang(next);
    if (owner !== undefined) {
      storageArea('localStorage')?.setItem(langKey(owner), next);
    }
  };
  useEffect(() => {
    if (owner === undefined || lang !== undefined) {
      return;
    }
    const kept = storageArea('localStorage')?.getItem(langKey(owner));
    if (kept !== null && kept !== undefined && store?.languages.includes(kept) === true) {
      setLang(kept);
    }
  }, [owner, lang, store]);

  if (load.state !== 'ready' || store === undefined || slug === undefined) {
    let message = 'Loading...';
    if (load.state === 'missing') {
      message = 'There is no store page here yet.';
    } else if (load.state === 'unavailable') {
      message = UNAVAILABLE[load.reason] ?? UNAVAILABLE.inactive ?? '';
    } else if (load.state === 'error') {
      message = 'This page could not be loaded. Retry in a moment.';
    }
    return (
      <main className="mx-auto flex max-w-960 flex-col gap-16 p-16">
        <p className="text-15">{message}</p>
      </main>
    );
  }

  const listing = store.handoff === 'list' && list !== undefined;
  const addCard = (card: Card) =>
    list?.addLine({
      d: card.d,
      title: card.title,
      amount: card.price.amount,
      currency: card.price.currency,
      ...(card.price.frequency === undefined ? {} : { frequency: card.price.frequency }),
      ...(card.price.from === true ? { priceFrom: true as const } : {}),
    });
  const count = lines.reduce((sum, line) => sum + line.quantity, 0);
  return (
    <main className="mx-auto flex max-w-960 flex-col gap-24 p-16">
      <header className="flex flex-wrap items-center justify-between gap-12">
        <div className="flex items-center gap-12">
          {store.logo === null ? null : (
            <img
              src={store.logo}
              alt=""
              referrerPolicy="no-referrer"
              className="rounded-8 h-40 w-40"
            />
          )}
          <h1 className="text-24 font-semibold">{store.name}</h1>
        </div>
        <div className="flex flex-wrap items-center gap-8">
          {store.languages.length < 2 ? null : (
            <select
              className="sf-input w-auto"
              aria-label="Language"
              value={store.lang}
              onChange={(event) => chooseLanguage(event.target.value)}
            >
              {store.languages.map((code) => (
                <option key={code} value={code}>
                  {code}
                </option>
              ))}
            </select>
          )}
          {listing ? (
            <button type="button" className="sf-btn" onClick={() => setListOpen((open) => !open)}>
              My list ({count})
            </button>
          ) : null}
          <button
            type="button"
            className="sf-btn sf-btn-primary"
            onClick={() => setChatRequest((value) => value + 1)}
          >
            Ask the assistant
          </button>
        </div>
      </header>
      {listOpen && list !== undefined ? (
        <ListView
          list={list}
          lines={lines}
          showTotal={store.listTotal}
          onClose={() => setListOpen(false)}
        />
      ) : null}
      {route.kind === 'product' && product !== undefined ? (
        <ProductView
          product={product}
          strictNote={store.strictNote}
          onBack={() => navigate(`/s/${slug}`)}
          {...(listing
            ? {
                onAdd: (chosen: Product) =>
                  addCard({ ...chosen, summary: chosen.summary ?? '', fields: chosen.fields }),
              }
            : {})}
        />
      ) : (
        <CatalogView
          slug={slug}
          cards={cards}
          fields={fields}
          partial={partial}
          strictNote={store.strictNote}
          {...(listing ? { onAdd: addCard } : {})}
          onOpen={navigate}
        />
      )}
      <footer className="text-12 text-text-2 flex flex-wrap items-center justify-between gap-8">
        {store.branding ? (
          <a href="https://askr.elisym.network" target="_blank" rel="noopener noreferrer">
            Powered by Askr
          </a>
        ) : (
          <span />
        )}
        <ReportLink slug={slug} fetcher={fetcher} />
      </footer>
      <ChatElement owner={store.owner} src={src} openRequest={chatRequest} />
    </main>
  );
}
