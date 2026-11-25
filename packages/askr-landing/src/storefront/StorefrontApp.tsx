import type { CatalogVariant, FieldDefinition } from '@elisym/askr';
import {
  LIST_EVENT,
  type ListLine,
  VisitorList,
  applyLanguage,
  readItem,
  removeItem,
  resolveLanguage,
  storageArea,
  writeItem,
} from '@elisym/askr-widget';
import { type ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import {
  type Answer,
  type Card,
  type Product,
  type Route,
  type StoreHeader,
  fetchPage,
  fetchProduct,
  productPath,
  routeOf,
} from './api';
import { CatalogView } from './CatalogView';
import { ChatElement } from './ChatElement';
import { listLine } from './list-line';
import { ListView } from './ListView';
import { ProductView } from './ProductView';
import { ReportLink } from './ReportLink';
import { type StorefrontStrings, storefrontStrings } from './strings';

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

/** How far the catalog's pages came in (2.5): still loading, all in, or a later one failed. */
type Progress = 'loading' | 'complete' | 'incomplete';

/** A product page's read, for the product (slug and `d`) it was made for. */
type ProductLoad =
  | { key: string; state: 'ready'; product: Product }
  | { key: string; state: 'missing' }
  | { key: string; state: 'error' };

const SRC_RE = /^[a-z2-7]{8}$/;
/** A language tag as an address or this browser gives it; the server decides what it serves. */
const LANG_RE = /^[a-z]{2,3}(?:-[a-z0-9]{1,8})*$/i;

/**
 * The language the visitor picked on a store's page, by its slug: read before the first request,
 * when the store's owner key is not known yet (2.4, 7).
 */
export function langKey(slug: string): string {
  return `askr:sf:${slug}:lang`;
}

function productKey(slug: string, d: string): string {
  return `${slug}\u0000${d}`;
}

/**
 * The language the page asks for first, lower-cased: the address's `?lang=`, else the one kept
 * for the store.
 */
function initialLang(): string | undefined {
  const given = new URLSearchParams(location.search).get('lang');
  if (given !== null && LANG_RE.test(given)) {
    return given.toLowerCase();
  }
  const route = routeOf(location.pathname);
  if (route.kind === 'none') {
    return undefined;
  }
  const kept = readItem(storageArea('localStorage'), langKey(route.slug));
  return kept !== undefined && LANG_RE.test(kept) ? kept.toLowerCase() : undefined;
}

/** What a failed first catalog read means for the page. */
function failedLoad(answer: Exclude<Answer<unknown>, { kind: 'ok' } | { kind: 'moved' }>): Load {
  if (answer.kind === 'unavailable') {
    return { state: 'unavailable', reason: answer.reason };
  }
  return { state: answer.kind };
}

/** The words for a page that is not showing a catalog. */
function loadMessage(load: Load, strings: StorefrontStrings): string {
  if (load.state === 'missing') {
    return strings.missing;
  }
  if (load.state === 'error') {
    return strings.error;
  }
  if (load.state !== 'unavailable') {
    return strings.loading;
  }
  if (load.reason === 'taken_down') {
    return strings.takenDown;
  }
  return load.reason === 'disabled' ? strings.disabled : strings.inactive;
}

/** The storefront page (2): the catalog, a product, the visitor's list and the assistant. */
export function StorefrontApp({ fetcher = fetch }: Props) {
  const [route, setRoute] = useState<Route>(() => routeOf(location.pathname));
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [store, setStore] = useState<StoreHeader>();
  const [fields, setFields] = useState<FieldDefinition[]>([]);
  const [cards, setCards] = useState<Card[]>([]);
  const [progress, setProgress] = useState<Progress>('loading');
  const [productLoad, setProductLoad] = useState<ProductLoad>();
  const [lang, setLang] = useState(initialLang);
  const [src] = useState(() => {
    const given = new URLSearchParams(location.search).get('askr_src');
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
  // A renamed slug (2.4): the same page under the new one, the product and query kept. It takes
  // the old address's place in history, so Back does not lead to it and over here again.
  const follow = useCallback((to: string) => {
    const current = routeOf(location.pathname);
    const path =
      (current.kind === 'product' ? productPath(to, current.d) : undefined) ?? `/s/${to}`;
    history.replaceState(null, '', `${path}${location.search}${location.hash}`);
    setRoute(routeOf(path));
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
          follow(answer.to);
          return;
        }
        if (answer.kind !== 'ok') {
          if (first) {
            setLoad(failedLoad(answer));
          } else {
            // The pages before it stay; the page says some products are missing (2.5).
            setProgress('incomplete');
          }
          return;
        }
        const page = answer.body;
        cursor = page.cursor ?? undefined;
        if (first) {
          setStore(page.store);
          setFields(page.schema.fields);
          setCards(page.items);
          setLoad({ state: 'ready' });
          document.title = page.store.name;
        } else {
          setCards((current) => [...current, ...page.items]);
        }
        first = false;
        setProgress(cursor === undefined ? 'complete' : 'loading');
      } while (cursor !== undefined);
    };
    void run();
    return () => {
      live = false;
    };
  }, [slug, lang, fetcher, follow]);

  // A product page: its own read, translated as the catalog. Never the catalog under its address.
  useEffect(() => {
    if (route.kind !== 'product') {
      setProductLoad(undefined);
      return;
    }
    const key = productKey(route.slug, route.d);
    let live = true;
    void fetchProduct(route.slug, route.d, lang, fetcher).then((answer) => {
      if (!live) {
        return;
      }
      if (answer.kind === 'ok') {
        setProductLoad({ key, state: 'ready', product: answer.body.product });
      } else if (answer.kind === 'missing') {
        setProductLoad({ key, state: 'missing' });
      } else if (answer.kind !== 'moved') {
        // A read that failed (network, server): the product may well exist.
        setProductLoad({ key, state: 'error' });
      }
    });
    return () => {
      live = false;
    };
  }, [route, lang, fetcher]);

  // A kept language the store no longer offers is forgotten. Only the kept one is checked: a
  // stray `?lang=` the store does not offer leaves a good kept language as it is.
  useEffect(() => {
    if (store === undefined || slug === undefined) {
      return;
    }
    const area = storageArea('localStorage');
    const kept = readItem(area, langKey(slug));
    const offered = store.languages.map((code) => code.toLowerCase());
    if (kept !== undefined && !offered.includes(kept.toLowerCase())) {
      removeItem(area, langKey(slug));
    }
  }, [store, slug]);

  const language = resolveLanguage(
    store === undefined ? [lang, navigator.language] : [store.lang, store.language],
  );
  // Before the children render: the cards read the widget's texts (sold out, add to my list),
  // and the chat element is given the same language, so it never switches them back.
  const strings = useMemo(() => {
    applyLanguage(language);
    return storefrontStrings(language);
  }, [language]);
  useEffect(() => {
    document.documentElement.lang = language;
  }, [language]);

  if (load.state !== 'ready' || store === undefined || slug === undefined) {
    return (
      <main className="mx-auto flex max-w-960 flex-col gap-16 p-16">
        <p className="text-15">{loadMessage(load, strings)}</p>
      </main>
    );
  }

  const chooseLanguage = (next: string) => {
    setLang(next);
    writeItem(storageArea('localStorage'), langKey(slug), next);
  };
  const listing = store.handoff === 'list' && list !== undefined;
  const addCard = (card: Card) => list?.addLine(listLine(card));
  const addProduct = (product: Product, variant: CatalogVariant | undefined) =>
    list?.addLine(listLine(product, variant));
  const count = lines.reduce((sum, line) => sum + line.quantity, 0);

  let content: ReactNode;
  if (route.kind === 'product') {
    const shown = productLoad?.key === productKey(route.slug, route.d) ? productLoad : undefined;
    if (shown?.state === 'ready') {
      content = (
        <ProductView
          key={shown.key}
          product={shown.product}
          strictNote={store.strictNote}
          strings={strings}
          onBack={() => navigate(`/s/${slug}`)}
          {...(listing ? { onAdd: addProduct } : {})}
        />
      );
    } else if (shown?.state === 'missing' || shown?.state === 'error') {
      content = (
        <div className="flex flex-col gap-16">
          <div>
            <button type="button" className="sf-btn" onClick={() => navigate(`/s/${slug}`)}>
              {strings.back}
            </button>
          </div>
          <p className="text-15">
            {shown.state === 'missing' ? strings.productMissing : strings.error}
          </p>
        </div>
      );
    } else {
      content = <p className="text-15">{strings.loading}</p>;
    }
  } else {
    content = (
      <CatalogView
        slug={slug}
        cards={cards}
        fields={fields}
        partial={progress !== 'complete'}
        incomplete={progress === 'incomplete'}
        strictNote={store.strictNote}
        strings={strings}
        {...(listing ? { onAdd: addCard } : {})}
        onOpen={navigate}
      />
    );
  }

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
              aria-label={strings.language}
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
              {`${strings.myList} (${count})`}
            </button>
          ) : null}
          <button
            type="button"
            className="sf-btn sf-btn-primary"
            onClick={() => setChatRequest((value) => value + 1)}
          >
            {strings.ask}
          </button>
        </div>
      </header>
      {listOpen && listing ? (
        <ListView
          list={list}
          lines={lines}
          showTotal={store.listTotal}
          strings={strings}
          onClose={() => setListOpen(false)}
        />
      ) : null}
      {content}
      <footer className="text-12 text-text-2 flex flex-wrap items-center justify-between gap-8">
        {store.branding ? (
          <a href="https://askr.elisym.network" target="_blank" rel="noopener noreferrer">
            {strings.poweredBy}
          </a>
        ) : (
          <span />
        )}
        <ReportLink slug={slug} fetcher={fetcher} strings={strings} />
      </footer>
      <ChatElement owner={store.owner} src={src} lang={language} openRequest={chatRequest} />
    </main>
  );
}
