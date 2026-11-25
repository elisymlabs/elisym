import type { FieldDefinition, FieldReading } from '@elisym/askr';
import { type ListLine, VisitorList, applyLanguage, listKey } from '@elisym/askr-widget';
import { type ReactElement, act } from 'react';
import { type Root, createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type Card,
  type Product,
  fetchPage,
  fetchProduct,
  productPath,
  report,
  routeOf,
} from '../src/storefront/api';
import { Description } from '../src/storefront/Description';
import { FieldLines } from '../src/storefront/FieldLines';
import { byTopic, facetFields, matches } from '../src/storefront/filters';
import { ListView } from '../src/storefront/ListView';
import { priceText } from '../src/storefront/price';
import { ProductCard } from '../src/storefront/ProductCard';
import { ProductView } from '../src/storefront/ProductView';
import { StorefrontApp, langKey } from '../src/storefront/StorefrontApp';
import { storefrontStrings } from '../src/storefront/strings';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

let root: Root | undefined;
let container: HTMLElement | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  localStorage.clear();
  applyLanguage('en');
  document.documentElement.lang = '';
  history.replaceState(null, '', '/');
});

async function show(element: ReactElement): Promise<HTMLElement> {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  await act(async () => root?.unmount());
  container?.remove();
  const box = document.createElement('div');
  document.body.append(box);
  container = box;
  root = createRoot(box);
  await act(async () => root?.render(element));
  return box;
}

async function render(path: string, fetcher: typeof fetch): Promise<HTMLElement> {
  history.replaceState(null, '', path);
  return show(<StorefrontApp fetcher={fetcher} />);
}

async function settle(until: () => boolean): Promise<void> {
  for (let round = 0; round < 100 && !until(); round += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  }
  if (!until()) {
    throw new Error('did not settle');
  }
}

async function click(element: Element | null | undefined): Promise<void> {
  if (!(element instanceof HTMLElement)) {
    throw new Error('nothing to click');
  }
  await act(async () => element.click());
}

async function choose(select: Element | null | undefined, value: string): Promise<void> {
  if (!(select instanceof HTMLSelectElement)) {
    throw new Error('no select');
  }
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

const button = (box: HTMLElement, label: string) =>
  [...box.querySelectorAll('button')].find((candidate) => candidate.textContent === label);
const text = (box: HTMLElement) => box.textContent ?? '';
const EN = storefrontStrings('en');

const DIET: FieldDefinition = {
  name: 'diet',
  label: 'Diet',
  type: 'multi-enum',
  values: [
    { id: 'vegan', label: 'Vegan', aliases: [] },
    { id: 'gluten-free', label: 'Gluten free', aliases: [] },
  ],
  retired: [],
  facet: true,
  onCard: true,
  strict: false,
};

function reading(overrides: Partial<FieldReading> = {}): FieldReading {
  return {
    name: 'diet',
    label: 'Diet',
    type: 'multi-enum',
    strict: false,
    state: 'values',
    values: ['vegan'],
    labels: ['Vegan'],
    complete: false,
    ...overrides,
  };
}

function card(d: string, title: string, topic: string, amount: string, vegan: boolean): Card {
  return {
    d,
    title,
    summary: '',
    price: { amount, currency: 'USD' },
    visibility: 'on-sale',
    topics: [topic],
    fields: vegan ? [reading()] : [],
  };
}

function product(overrides: Partial<Product> = {}): Product {
  return {
    d: 'latte',
    title: 'Latte',
    description: '',
    images: [],
    price: { amount: '4.5', currency: 'EUR' },
    visibility: 'on-sale',
    topics: [],
    options: [],
    variants: [],
    fields: [],
    links: [],
    ...overrides,
  };
}

const STORE = {
  name: 'Cafe <script>alert(1)</script>',
  language: 'en',
  languages: ['en'],
  lang: 'en',
  currency: 'USD',
  handoff: 'list',
  strictNote: null,
  listTotal: true,
  logo: null,
  branding: true,
  owner: 'a'.repeat(64),
  assistant: 'b'.repeat(64),
};

function respond(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function catalog(
  items: Card[],
  store: Record<string, unknown> = {},
  cursor: string | null = null,
  fields: FieldDefinition[] = [DIET],
) {
  return () =>
    respond(200, {
      store: { ...STORE, ...store },
      schema: { fields },
      total: items.length,
      items,
      cursor,
    });
}

function fakeApi(pages: Record<string, () => Response | Promise<Response>>) {
  const asked: string[] = [];
  const inits: (RequestInit | undefined)[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    asked.push(`${url.pathname}${url.search}`);
    inits.push(init);
    const answer = pages[`${url.pathname}${url.search}`] ?? pages[url.pathname];
    return answer === undefined ? respond(404, {}) : answer();
  }) as typeof fetch;
  return { fetcher, asked, inits };
}

function storedLines(owner = STORE.owner): unknown[] {
  return JSON.parse(localStorage.getItem(listKey(owner)) ?? '[]');
}

function deferred(): { wait: Promise<void>; release: () => void } {
  let release: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

describe('storefront routes and the API (2.1, 2.5, m2)', () => {
  it('reads a catalog and a product path, and nothing else', () => {
    expect(routeOf('/s/cafe')).toEqual({ kind: 'catalog', slug: 'cafe' });
    expect(routeOf('/s/cafe/')).toEqual({ kind: 'catalog', slug: 'cafe' });
    expect(routeOf(productPath('cafe', 'a/b c') ?? '')).toEqual({
      kind: 'product',
      slug: 'cafe',
      d: 'a/b c',
    });
    expect(routeOf('/s/Cafe')).toEqual({ kind: 'none' });
    expect(routeOf('/s/cafe/x/y')).toEqual({ kind: 'none' });
    expect(routeOf('/s/cafe/x')).toEqual({ kind: 'none' });
    expect(routeOf('/s/cafe/p')).toEqual({ kind: 'none' });
    expect(routeOf('/s/cafe/p/x/y')).toEqual({ kind: 'none' });
    expect(routeOf('/t/cafe')).toEqual({ kind: 'none' });
    expect(routeOf('/s/cafe/p/%E0')).toEqual({ kind: 'none' });
    expect(routeOf('/')).toEqual({ kind: 'none' });
  });

  it('gives a dot-segment product no path (F15)', () => {
    expect(productPath('cafe', '.')).toBeUndefined();
    expect(productPath('cafe', '..')).toBeUndefined();
    expect(productPath('cafe', '...')).toBe('/s/cafe/p/...');
    expect(productPath('cafe', 'a.b')).toBe('/s/cafe/p/a.b');
  });

  it('sends the language and cursor, encodes d, and never sends credentials', async () => {
    const { fetcher, asked, inits } = fakeApi({});
    await fetchPage('cafe', 'ru', 'next', fetcher);
    await fetchPage('cafe', undefined, undefined, fetcher);
    await fetchProduct('cafe', 'a/b?c#d', 'de', fetcher);
    await fetchProduct('cafe', 'x', undefined, fetcher);
    await report('cafe', 'adult', fetcher);
    expect(asked).toEqual([
      '/v1/storefront/cafe?lang=ru&cursor=next',
      '/v1/storefront/cafe',
      '/v1/storefront/cafe/p/a%2Fb%3Fc%23d?lang=de',
      '/v1/storefront/cafe/p/x',
      '/v1/storefront/cafe/report',
    ]);
    expect(inits.map((init) => init?.credentials)).toEqual(Array(5).fill('omit'));
    expect(JSON.parse(String(inits[4]?.body))).toEqual({ reason: 'adult' });
  });

  it('reads an answer: ok only for a 2xx, a moved slug only when it is one', async () => {
    const answer = (status: number, body: unknown) =>
      fetchPage('cafe', undefined, undefined, (async () => respond(status, body)) as typeof fetch);
    expect(await answer(200, { moved: 'new-cafe' })).toEqual({ kind: 'moved', to: 'new-cafe' });
    expect((await answer(200, { moved: '../admin' })).kind).toBe('ok');
    expect((await answer(500, { moved: 'Not A Slug' })).kind).toBe('error');
    expect(await answer(410, { unavailable: true, reason: 'disabled' })).toEqual({
      kind: 'unavailable',
      reason: 'disabled',
    });
    expect(await answer(410, { unavailable: true })).toEqual({
      kind: 'unavailable',
      reason: 'inactive',
    });
    expect((await answer(500, { store: STORE, items: [] })).kind).toBe('error');
    expect((await answer(404, {})).kind).toBe('missing');
    const broken = await fetchPage(
      'cafe',
      undefined,
      undefined,
      (async () => new Response('nope', { status: 200 })) as typeof fetch,
    );
    expect(broken.kind).toBe('error');
    const down = await fetchPage('cafe', undefined, undefined, (async () => {
      throw new Error('offline');
    }) as typeof fetch);
    expect(down.kind).toBe('error');
    expect(await report('cafe', 'scam', (async () => respond(500, {})) as typeof fetch)).toBe(
      false,
    );
  });
});

describe('storefront filters (2.2)', () => {
  const soup = { ...card('soup', 'Tomato soup', 'Soups', '5', true), summary: 'Hot and red' };
  const steak = card('steak', 'Steak', 'Mains', '20', false);

  it('searches every word and keeps a facet to products that state it', () => {
    expect(matches(soup, 'tomato SOUP', {})).toBe(true);
    expect(matches(soup, 'tomato steak', {})).toBe(false);
    expect(matches(soup, '', { diet: ['vegan'] })).toBe(true);
    expect(matches(steak, '', { diet: ['vegan'] })).toBe(false);
    expect(matches(steak, '', { diet: [] })).toBe(true);
  });

  it('searches the summary and the topics too', () => {
    expect(matches(soup, 'red', {})).toBe(true);
    expect(matches(soup, 'soups hot', {})).toBe(true);
    expect(matches(steak, 'mains', {})).toBe(true);
    expect(matches(steak, 'red', {})).toBe(false);
  });

  it('a field not stated as values never passes a facet', () => {
    const unknown = { ...soup, fields: [reading({ state: 'unknown', values: ['vegan'] })] };
    expect(matches(unknown, '', { diet: ['vegan'] })).toBe(false);
    const none = { ...soup, fields: [reading({ state: 'none', values: ['vegan'] })] };
    expect(matches(none, '', { diet: ['vegan'] })).toBe(false);
  });

  it('filters by facet fields of list or yes/no type only, and a yes/no one by yes', () => {
    const field = (name: string, type: FieldDefinition['type'], facet: boolean) => ({
      ...DIET,
      name,
      type,
      facet,
      values: type === 'bool' ? [] : DIET.values,
    });
    expect(
      facetFields([
        field('diet', 'multi-enum', true),
        field('cut', 'enum', true),
        field('halal', 'bool', true),
        field('note', 'text', true),
        field('weight', 'number', true),
        field('size', 'enum', false),
      ]).map((entry) => entry.name),
    ).toEqual(['diet', 'cut', 'halal']);
    const halal = {
      ...steak,
      fields: [reading({ name: 'halal', type: 'bool', values: ['yes'], labels: ['Yes'] })],
    };
    expect(matches(halal, '', { halal: ['yes'] })).toBe(true);
    expect(matches(steak, '', { halal: ['yes'] })).toBe(false);
  });

  it('groups by first topic, no topic last', () => {
    const loose = { ...steak, d: 'x', topics: [] };
    expect(byTopic([loose, soup, steak]).map((group) => group.topic)).toEqual([
      'Soups',
      'Mains',
      '',
    ]);
  });
});

describe("the page's own texts (7)", () => {
  it('speak every language the widget speaks, English for any other', () => {
    for (const code of ['ru', 'es', 'de', 'fr', 'pt', 'it', 'zh', 'ja', 'ko']) {
      const words = storefrontStrings(code);
      expect(words.ask).not.toBe(EN.ask);
      expect(Object.values(words).every((value) => value.trim().length > 0)).toBe(true);
    }
    expect(storefrontStrings('xx')).toBe(EN);
  });
});

describe('prices (2.2, 6)', () => {
  it('a period for a subscription, "from" for a range, in the page language', () => {
    expect(priceText({ amount: '4.5', currency: 'EUR' })).toBe('4.50 EUR');
    expect(priceText({ amount: '4.5', currency: 'EUR', frequency: 'month' })).toBe(
      '4.50 EUR / month',
    );
    expect(priceText({ amount: '4.5', currency: 'EUR', from: true })).toBe('from 4.50 EUR');
    applyLanguage('ja');
    expect(priceText({ amount: '4.5', currency: 'EUR', from: true })).toBe('4.50 EURから');
    applyLanguage('en');
    expect(priceText({ amount: 'ten', currency: 'EUR' })).toBe('ten EUR');
  });
});

describe('the list view (6)', () => {
  const OWNER = 'c'.repeat(64);

  async function listOf(lines: Omit<ListLine, 'quantity'>[], showTotal = true) {
    const list = new VisitorList(OWNER, localStorage);
    list.clear();
    for (const line of lines) {
      list.addLine(line);
    }
    const box = await show(
      <ListView
        list={list}
        lines={list.lines()}
        showTotal={showTotal}
        strings={EN}
        onClose={() => undefined}
      />,
    );
    return { list, box };
  }

  it('totals one-off lines, leaving subscriptions out and saying so', async () => {
    const { box } = await listOf([
      { d: 'a', title: 'Soup', amount: '0.1', currency: 'USD' },
      { d: 'b', title: 'Box', amount: '9', currency: 'USD', frequency: 'month' },
    ]);
    expect(text(box)).toContain('Total: 0.10 USD (subscriptions not included)');
    expect(text(box)).toContain('9.00 USD / month');
    const plain = await listOf([{ d: 'a', title: 'Soup', amount: '0.1', currency: 'USD' }]);
    expect(text(plain.box)).toContain('Total: 0.10 USD');
    expect(text(plain.box)).not.toContain('subscriptions');
  });

  it('a list in two currencies says it has no total', async () => {
    const { box } = await listOf([
      { d: 'a', title: 'Soup', amount: '1', currency: 'USD' },
      { d: 'b', title: 'Tea', amount: '2', currency: 'EUR' },
    ]);
    expect(text(box)).toContain(EN.noTotal);
    expect(text(box)).not.toContain('Total:');
  });

  it('shows no total when the store hides it', async () => {
    const { box } = await listOf([{ d: 'a', title: 'Soup', amount: '1', currency: 'USD' }], false);
    expect(text(box)).not.toContain('Total');
    const mixed = await listOf(
      [
        { d: 'a', title: 'Soup', amount: '1', currency: 'USD' },
        { d: 'b', title: 'Tea', amount: '2', currency: 'EUR' },
      ],
      false,
    );
    expect(text(mixed.box)).not.toContain(EN.noTotal);
  });

  it('shows the picked variant and "from", on the line and the total', async () => {
    const { box } = await listOf([
      { d: 'a', title: 'Latte', amount: '4', currency: 'EUR', variant: ['Large', 'Oat'] },
      { d: 'b', title: 'Cake', amount: '2', currency: 'EUR', priceFrom: true },
    ]);
    expect(text(box)).toContain('1 x Latte (Large, Oat)');
    expect(text(box)).toContain('from 2.00 EUR');
    expect(text(box)).toContain('Total: from 6.00 EUR');
  });

  it('a sum is written out, never in exponent notation', async () => {
    const tiny = await listOf([{ d: 'a', title: 'Grain', amount: '0.0000001', currency: 'EUR' }]);
    expect(text(tiny.box)).toContain('Total: 0.0000001 EUR');
    const lines = Array.from({ length: 21 }, (_unused, index) => ({
      d: `y${index}`,
      title: 'Yacht',
      amount: '999999999999',
      currency: 'EUR',
    }));
    const { list } = await listOf(lines);
    for (const line of lines) {
      list.set(line.d, undefined, 99);
    }
    const box = await show(
      <ListView
        list={list}
        lines={list.lines()}
        showTotal
        strings={EN}
        onClose={() => undefined}
      />,
    );
    expect(text(box)).toContain('Total: 2078999999997921.00 EUR');
  });

  it('- and + change a quantity, and Clear empties the list', async () => {
    const { list, box } = await listOf([{ d: 'a', title: 'Soup', amount: '1', currency: 'USD' }]);
    await click(box.querySelector('button[aria-label="One more: Soup"]'));
    expect(list.lines()[0]?.quantity).toBe(2);
    const fresh = await show(
      <ListView
        list={list}
        lines={list.lines()}
        showTotal
        strings={EN}
        onClose={() => undefined}
      />,
    );
    await click(fresh.querySelector('button[aria-label="One less: Soup"]'));
    expect(list.lines()[0]?.quantity).toBe(1);
    await click(button(fresh, EN.clearList));
    expect(list.lines()).toEqual([]);
  });
});

describe('a product card (2.2)', () => {
  async function cardOf(target: Card, onAdd?: (card: Card) => void) {
    const opened: string[] = [];
    const box = await show(
      <ul>
        <ProductCard
          card={target}
          slug="cafe"
          strictNote={null}
          {...(onAdd === undefined ? {} : { onAdd })}
          onOpen={(path) => opened.push(path)}
        />
      </ul>,
    );
    return { box, opened };
  }

  it('a sold-out product cannot be added; a pre-order one says so and can', async () => {
    const soldOut = await cardOf(
      { ...card('a', 'Soup', 'Soups', '1', false), visibility: 'sold-out' },
      () => undefined,
    );
    expect(button(soldOut.box, 'Add to my list')).toBeUndefined();
    expect(text(soldOut.box)).toContain('Sold out');
    const later = await cardOf(
      { ...card('a', 'Soup', 'Soups', '1', false), visibility: 'pre-order' },
      () => undefined,
    );
    expect(text(later.box)).toContain('Pre-order');
    expect(button(later.box, 'Add to my list')).toBeDefined();
    const onSale = await cardOf(card('a', 'Soup', 'Soups', '1', false), () => undefined);
    expect(text(onSale.box)).not.toContain('Pre-order');
  });

  it('loads the image with no referrer', async () => {
    const { box } = await cardOf({
      ...card('a', 'Soup', 'Soups', '1', false),
      image: 'https://img.example/soup.webp',
    });
    expect(box.querySelector('img')?.getAttribute('referrerpolicy')).toBe('no-referrer');
  });

  it("opens its page in place on a plain click only; a modified click is the browser's", async () => {
    const { box, opened } = await cardOf(card('a b', 'Soup', 'Soups', '1', false));
    const link = box.querySelector('a');
    expect(link?.getAttribute('href')).toBe('/s/cafe/p/a%20b');
    const modifiers = [
      { ctrlKey: true },
      { metaKey: true },
      { shiftKey: true },
      { altKey: true },
      { button: 1 },
    ];
    for (const modifier of modifiers) {
      const event = new MouseEvent('click', { bubbles: true, cancelable: true, ...modifier });
      await act(async () => link?.dispatchEvent(event));
      expect(event.defaultPrevented).toBe(false);
    }
    expect(opened).toEqual([]);
    const plain = new MouseEvent('click', { bubbles: true, cancelable: true });
    await act(async () => link?.dispatchEvent(plain));
    expect(plain.defaultPrevented).toBe(true);
    expect(opened).toEqual(['/s/cafe/p/a%20b']);
  });

  it('a product whose d is a dot segment has no link (F15)', async () => {
    const { box } = await cardOf(card('..', 'Soup', 'Soups', '1', false));
    expect(box.querySelector('a')).toBeNull();
    expect(text(box)).toContain('Soup');
  });
});

describe('fields and descriptions (4.3, 2.2)', () => {
  it("the note shows under strict fields only, in the store's words when it wrote some", async () => {
    const strict = reading({ name: 'allergens', label: 'Allergens', strict: true });
    let box = await show(
      <FieldLines fields={[strict]} strictNote="Ask us" defaultNote="Confirm" />,
    );
    expect(text(box)).toContain('Ask us');
    box = await show(<FieldLines fields={[strict]} strictNote={null} defaultNote="Confirm" />);
    expect(text(box)).toContain('Confirm');
    box = await show(<FieldLines fields={[reading()]} strictNote="Ask us" defaultNote="Confirm" />);
    expect(text(box)).toBe('Diet:Vegan; others not specified');
  });

  it('renders a description through the widget renderer, never as HTML', async () => {
    const box = await show(<Description text={'# Fresh\n\n- one\n- two\n\n<b>bold</b>'} />);
    expect(box.querySelector('.heading strong')?.textContent).toBe('Fresh');
    expect([...box.querySelectorAll('li')].map((item) => item.textContent)).toEqual(['one', 'two']);
    expect(box.querySelector('b')).toBeNull();
    expect(text(box)).toContain('<b>bold</b>');
  });
});

describe('a product page (2.2, 6)', () => {
  const SIZED = product({
    price: { amount: '4.5', currency: 'EUR', from: true },
    options: [{ name: 'Size', values: ['S', 'L'] }],
    variants: [
      { id: '1', price: '4.5', available: true, values: ['S'] },
      { id: '2', price: '5', available: false, values: ['L'] },
    ],
  });

  async function page(target: Product, onAdd?: Parameters<typeof ProductView>[0]['onAdd']) {
    return show(
      <ProductView
        product={target}
        strictNote={null}
        strings={EN}
        onBack={() => undefined}
        {...(onAdd === undefined ? {} : { onAdd })}
      />,
    );
  }

  it('prints variant prices exactly, and picks a variant before it adds', async () => {
    const added: unknown[] = [];
    const box = await page(SIZED, (chosen, variant) => added.push([chosen.d, variant?.id]));
    expect(text(box)).toContain('S: 4.50 EUR');
    expect(text(box)).toContain('L: 5.00 EUR (Sold out)');
    expect(box.querySelector('p.text-18')?.textContent).toBe('from 4.50 EUR');
    expect(button(box, 'Add to my list')?.disabled).toBe(true);
    await choose(box.querySelector('select'), 'L');
    // The picked variant is sold out: nothing to add.
    expect(button(box, 'Add to my list')).toBeUndefined();
    expect(box.querySelector('p.text-18')?.textContent).toBe('5.00 EUR');
    await choose(box.querySelector('select'), 'S');
    expect(box.querySelector('p.text-18')?.textContent).toBe('4.50 EUR');
    await click(button(box, 'Add to my list'));
    expect(added).toEqual([['latte', '1']]);
  });

  it('a sold-out product has no add button', async () => {
    const box = await page(product({ visibility: 'sold-out' }), () => undefined);
    expect(button(box, 'Add to my list')).toBeUndefined();
    expect(text(box)).toContain('Sold out');
  });

  it("shows the store's page and other https links with their host, opened safely", async () => {
    const box = await page(
      product({
        page: 'https://shop.example/latte',
        links: [
          'https://shop.example/latte',
          'https://reviews.example/latte',
          'http://plain.example/latte',
          'javascript:alert(1)',
        ],
      }),
    );
    const links = [...box.querySelectorAll('a')];
    expect(links.map((link) => link.textContent)).toEqual([
      'View on shop.example',
      'View on reviews.example',
    ]);
    for (const link of links) {
      expect(link.getAttribute('rel')).toBe('noopener noreferrer');
      expect(link.getAttribute('target')).toBe('_blank');
    }
  });

  it('lists each link once, as the browser opens it, never the page link again (F5)', async () => {
    const box = await page(
      product({
        page: 'https://shop.example/latte',
        links: [
          'https://SHOP.example/latte',
          'https://reviews.example/latte',
          'https://REVIEWS.example:443/latte',
        ],
      }),
    );
    expect([...box.querySelectorAll('a')].map((link) => link.getAttribute('href'))).toEqual([
      'https://shop.example/latte',
      'https://reviews.example/latte',
    ]);
  });

  it('the description goes through the renderer', async () => {
    const box = await page(product({ description: '- a <img src=x>' }));
    expect(box.querySelector('li')?.textContent).toBe('a <img src=x>');
    expect(box.querySelector('img')).toBeNull();
  });
});

describe('the storefront page (2)', () => {
  it('loads every page, filters, adds to the list and totals it with decimals', async () => {
    const { fetcher, asked } = fakeApi({
      '/v1/storefront/cafe': catalog([card('soup', 'Soup', 'Soups', '0.1', true)], {}, 'next'),
      '/v1/storefront/cafe?cursor=next': catalog([card('tea', 'Tea', 'Drinks', '0.2', false)]),
    });
    const box = await render('/s/cafe', fetcher);
    await settle(() => text(box).includes('Tea'));
    expect(asked).toEqual(['/v1/storefront/cafe', '/v1/storefront/cafe?cursor=next']);
    // Merchant text is text, never markup.
    expect(box.querySelector('h1')?.textContent).toBe('Cafe <script>alert(1)</script>');
    expect(box.querySelector('script')).toBeNull();
    expect(document.title).toBe('Cafe <script>alert(1)</script>');
    expect(text(box)).toContain('Diet:Vegan');
    expect(box.querySelector('input')?.placeholder).toBe('Search');
    expect(text(box)).not.toContain(EN.someMissing);
    await click(button(box, 'Vegan'));
    expect(text(box)).not.toContain('Tea');
    await click(button(box, 'Vegan'));
    for (const add of [...box.querySelectorAll('button')].filter(
      (entry) => entry.textContent === 'Add to my list',
    )) {
      await click(add);
    }
    await click(button(box, 'My list (2)'));
    // 0.1 + 0.2 is 0.30 here, not 0.30000000000000004.
    expect(text(box)).toContain('Total: 0.30 USD');
    await click(box.querySelector('button[aria-label="One more: Soup"]'));
    await settle(() => text(box).includes('Total: 0.40 USD'));
    await click(button(box, 'Show to staff'));
    expect(box.querySelector('button[aria-label="One more: Soup"]')).toBeNull();
    expect(text(box)).toContain('Powered by Askr');
  });

  it('keeps a failed later page marked: search says so, and some products are missing (F8)', async () => {
    const { fetcher } = fakeApi({
      '/v1/storefront/cafe': catalog([card('soup', 'Soup', 'Soups', '1', false)], {}, 'next'),
      '/v1/storefront/cafe?cursor=next': () => respond(500, {}),
    });
    const box = await render('/s/cafe', fetcher);
    await settle(() => text(box).includes(EN.someMissing));
    expect(box.querySelector('input')?.placeholder).toBe(EN.searchLoaded);
    expect(text(box)).toContain('Soup');
  });

  it('a card keeps its period and "from" in the list line', async () => {
    const monthly = {
      ...card('box', 'Box', 'Boxes', '5', false),
      price: { amount: '5', currency: 'USD', frequency: 'month', from: true as const },
    };
    const { fetcher } = fakeApi({ '/v1/storefront/cafe': catalog([monthly]) });
    const box = await render('/s/cafe', fetcher);
    await settle(() => text(box).includes('Box'));
    await click(button(box, 'Add to my list'));
    expect(storedLines()).toEqual([
      {
        d: 'box',
        title: 'Box',
        amount: '5',
        currency: 'USD',
        frequency: 'month',
        priceFrom: true,
        quantity: 1,
      },
    ]);
  });

  it('offers the list only when the store hands off to one', async () => {
    const { fetcher } = fakeApi({
      '/v1/storefront/cafe': catalog([card('soup', 'Soup', 'Soups', '1', false)], {
        handoff: 'link',
      }),
    });
    const box = await render('/s/cafe', fetcher);
    await settle(() => text(box).includes('Soup'));
    expect(button(box, 'Add to my list')).toBeUndefined();
    const labels = [...box.querySelectorAll('button')].map((entry) => entry.textContent ?? '');
    expect(labels.some((label) => label.startsWith('My list'))).toBe(false);
  });

  it('speaks the store language: its own texts, the cards, the chat and the document (F2)', async () => {
    const soup = {
      ...card('soup', 'Суп', 'Супы', '1', false),
      price: { amount: '1', currency: 'USD', from: true as const },
    };
    const { fetcher } = fakeApi({
      '/v1/storefront/cafe': catalog(
        [soup],
        { language: 'ru', languages: ['ru'], lang: 'ru' },
        null,
        [{ ...DIET, name: 'halal', label: 'Халяль', type: 'bool', values: [] }],
      ),
    });
    const box = await render('/s/cafe', fetcher);
    await settle(() => text(box).includes('Суп'));
    const ru = storefrontStrings('ru');
    expect(button(box, ru.ask)).toBeDefined();
    expect(button(box, 'В мой выбор')).toBeDefined();
    expect(text(box)).toContain('от 1.00 USD');
    expect(document.documentElement.lang).toBe('ru');
    expect(box.querySelector('askr-chat')?.getAttribute('lang')).toBe('ru');
    expect(box.querySelector('input')?.placeholder).toBe(ru.search);
    expect(button(box, ru.yes)).toBeDefined();
  });

  it('hands the chat a well-formed QR code only, from ?askr_src= (3)', async () => {
    const api = () => fakeApi({ '/v1/storefront/cafe': catalog([]) }).fetcher;
    let box = await render('/s/cafe?askr_src=abcdefgh', api());
    await settle(() => box.querySelector('askr-chat') !== null);
    expect(box.querySelector('askr-chat')?.getAttribute('src')).toBe('abcdefgh');
    expect(box.querySelector('askr-chat')?.getAttribute('mode')).toBe('page');
    expect(box.querySelector('askr-chat')?.getAttribute('store')).toBe(STORE.owner);
    for (const search of ['?askr_src=ABCDEFGH', '?askr_src=abcdefg1', '?src=abcdefgh']) {
      box = await render(`/s/cafe${search}`, api());
      await settle(() => box.querySelector('askr-chat') !== null);
      expect(box.querySelector('askr-chat')?.hasAttribute('src')).toBe(false);
    }
  });

  it('keeps the picked language for the store and asks for it first next time (F16)', async () => {
    const twoLanguages = { languages: ['en', 'de'] };
    const { fetcher, asked } = fakeApi({
      '/v1/storefront/cafe': catalog([card('soup', 'Soup', 'Soups', '1', false)], twoLanguages),
      '/v1/storefront/cafe?lang=de': catalog([card('soup', 'Suppe', 'Suppen', '1', false)], {
        ...twoLanguages,
        lang: 'de',
      }),
    });
    let box = await render('/s/cafe', fetcher);
    await settle(() => text(box).includes('Soup'));
    await choose(box.querySelector('select[aria-label="Language"]'), 'de');
    await settle(() => text(box).includes('Suppe'));
    expect(localStorage.getItem(langKey('cafe'))).toBe('de');
    asked.splice(0);
    box = await render('/s/cafe', fetcher);
    await settle(() => text(box).includes('Suppe'));
    // Asked in the kept language at once: no read in the catalog's language first.
    expect(asked).toEqual(['/v1/storefront/cafe?lang=de']);
  });

  it('forgets a kept language the store does not offer, and ignores a malformed one', async () => {
    const { fetcher, asked } = fakeApi({
      '/v1/storefront/cafe': catalog([card('soup', 'Soup', 'Soups', '1', false)]),
      '/v1/storefront/cafe?lang=fr': catalog([card('soup', 'Soup', 'Soups', '1', false)]),
    });
    localStorage.setItem(langKey('cafe'), 'fr');
    let box = await render('/s/cafe', fetcher);
    await settle(() => text(box).includes('Soup'));
    expect(asked).toEqual(['/v1/storefront/cafe?lang=fr']);
    await settle(() => localStorage.getItem(langKey('cafe')) === null);
    localStorage.setItem(langKey('cafe'), 'fr"><');
    asked.splice(0);
    box = await render('/s/cafe', fetcher);
    await settle(() => text(box).includes('Soup'));
    expect(asked).toEqual(['/v1/storefront/cafe']);
  });

  it('a stray ?lang= leaves a good kept language, and asks lower-cased (F3)', async () => {
    const twoLanguages = { languages: ['en', 'de'] };
    const { fetcher, asked } = fakeApi({
      '/v1/storefront/cafe': catalog([card('soup', 'Soup', 'Soups', '1', false)], twoLanguages),
      '/v1/storefront/cafe?lang=de': catalog([card('soup', 'Suppe', 'Suppen', '1', false)], {
        ...twoLanguages,
        lang: 'de',
      }),
    });
    localStorage.setItem(langKey('cafe'), 'de');
    let box = await render('/s/cafe?lang=fr', fetcher);
    await settle(() => text(box).includes('Soup'));
    expect(asked).toEqual(['/v1/storefront/cafe?lang=fr']);
    expect(localStorage.getItem(langKey('cafe'))).toBe('de');
    asked.splice(0);
    box = await render('/s/cafe?lang=DE', fetcher);
    await settle(() => text(box).includes('Suppe'));
    expect(asked).toEqual(['/v1/storefront/cafe?lang=de']);
    expect(localStorage.getItem(langKey('cafe'))).toBe('de');
  });

  it('a kept language in capitals is asked lower-cased and kept while the store offers it (L2, L5)', async () => {
    const twoLanguages = { languages: ['en', 'de'] };
    const { fetcher, asked } = fakeApi({
      '/v1/storefront/cafe?lang=de': catalog([card('soup', 'Suppe', 'Suppen', '1', false)], {
        ...twoLanguages,
        lang: 'de',
      }),
    });
    localStorage.setItem(langKey('cafe'), 'DE');
    const box = await render('/s/cafe', fetcher);
    await settle(() => text(box).includes('Suppe'));
    expect(asked).toEqual(['/v1/storefront/cafe?lang=de']);
    expect(localStorage.getItem(langKey('cafe'))).toBe('DE');
  });

  it('a store listing a language in capitals still offers the kept one (L4)', async () => {
    const capitals = { languages: ['en', 'DE'] };
    const { fetcher } = fakeApi({
      '/v1/storefront/cafe?lang=de': catalog([card('soup', 'Suppe', 'Suppen', '1', false)], {
        ...capitals,
        lang: 'de',
      }),
    });
    localStorage.setItem(langKey('cafe'), 'de');
    const box = await render('/s/cafe', fetcher);
    await settle(() => text(box).includes('Suppe'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(localStorage.getItem(langKey('cafe'))).toBe('de');
  });

  it('a malformed ?lang= is not sent: the kept language is asked instead', async () => {
    const twoLanguages = { languages: ['en', 'de'] };
    const { fetcher, asked } = fakeApi({
      '/v1/storefront/cafe?lang=de': catalog([card('soup', 'Suppe', 'Suppen', '1', false)], {
        ...twoLanguages,
        lang: 'de',
      }),
    });
    localStorage.setItem(langKey('cafe'), 'de');
    const box = await render(`/s/cafe?lang=${encodeURIComponent('de"><')}`, fetcher);
    await settle(() => text(box).includes('Suppe'));
    expect(asked).toEqual(['/v1/storefront/cafe?lang=de']);
  });

  it('the loading line speaks the asked language before the store answers', async () => {
    const late = deferred();
    const { fetcher } = fakeApi({
      '/v1/storefront/cafe?lang=de': async () => {
        await late.wait;
        return catalog([card('soup', 'Suppe', 'Suppen', '1', false)], { lang: 'de' })();
      },
    });
    const box = await render('/s/cafe?lang=de', fetcher);
    const loading = storefrontStrings('de').loading;
    expect(loading).not.toBe(EN.loading);
    expect(text(box)).toContain(loading);
    expect(document.documentElement.lang).toBe('de');
    await act(async () => {
      late.release();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  });

  it('a product read that fails says so, not that the product does not exist (F4)', async () => {
    const { fetcher } = fakeApi({
      '/v1/storefront/cafe': catalog([card('soup', 'Soup', 'Soups', '1', false)]),
      '/v1/storefront/cafe/p/latte': () => respond(500, {}),
    });
    const box = await render('/s/cafe/p/latte', fetcher);
    await settle(() => text(box).includes(EN.error));
    expect(text(box)).not.toContain(EN.productMissing);
  });

  it('a late answer for a language the visitor left changes nothing', async () => {
    const languages = { languages: ['en', 'de'] };
    const late = deferred();
    const { fetcher } = fakeApi({
      '/v1/storefront/cafe': catalog([card('soup', 'Soup', 'Soups', '1', false)], languages),
      '/v1/storefront/cafe?lang=en': catalog(
        [card('soup', 'Soup', 'Soups', '1', false)],
        languages,
      ),
      '/v1/storefront/cafe?lang=de': async () => {
        await late.wait;
        return catalog([card('soup', 'Suppe', 'Suppen', '1', false)], {
          ...languages,
          lang: 'de',
        })();
      },
    });
    const box = await render('/s/cafe', fetcher);
    await settle(() => text(box).includes('Soup'));
    const select = box.querySelector('select[aria-label="Language"]');
    await choose(select, 'de');
    await choose(select, 'en');
    await act(async () => {
      late.release();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(text(box)).toContain('Soup');
    expect(text(box)).not.toContain('Suppe');
  });

  it('follows a moved slug in place of the old address, keeping the product and query (F6)', async () => {
    const moved = fakeApi({
      '/v1/storefront/old': () => respond(200, { moved: 'new' }),
      '/v1/storefront/old/p/latte': () => respond(200, { moved: 'new' }),
      '/v1/storefront/new': catalog([]),
      '/v1/storefront/new/p/latte': () => respond(200, { store: STORE, product: product() }),
    });
    const before = history.length;
    const box = await render('/s/old/p/latte?askr_src=abcdefgh', moved.fetcher);
    await settle(() => location.pathname === '/s/new/p/latte');
    expect(location.search).toBe('?askr_src=abcdefgh');
    expect(history.length).toBe(before);
    await settle(() => box.querySelector('article h1')?.textContent === 'Latte');
  });

  it('says why a store is down or missing', async () => {
    const down = fakeApi({
      '/v1/storefront/gone': () => respond(410, { unavailable: true, reason: 'taken_down' }),
      '/v1/storefront/off': () => respond(410, { unavailable: true, reason: 'disabled' }),
      '/v1/storefront/shut': () => respond(410, { unavailable: true, reason: 'other' }),
      '/v1/storefront/broken': () => respond(500, {}),
    });
    let box = await render('/s/gone', down.fetcher);
    await settle(() => text(box).includes(EN.takenDown));
    box = await render('/s/off', down.fetcher);
    await settle(() => text(box).includes(EN.disabled));
    box = await render('/s/shut', down.fetcher);
    await settle(() => text(box).includes(EN.inactive));
    box = await render('/s/broken', down.fetcher);
    await settle(() => text(box).includes(EN.error));
    box = await render('/s/nobody', fakeApi({}).fetcher);
    await settle(() => text(box).includes(EN.missing));
    box = await render('/nowhere', fakeApi({}).fetcher);
    await settle(() => text(box).includes(EN.missing));
  });

  it('a product address shows the product, loading or missing, never the catalog (F16)', async () => {
    const late = deferred();
    const later = deferred();
    const { fetcher } = fakeApi({
      '/v1/storefront/cafe': catalog([card('soup', 'Soup', 'Soups', '1', false)]),
      '/v1/storefront/cafe/p/latte': async () => {
        await late.wait;
        return respond(200, { store: STORE, product: product() });
      },
      '/v1/storefront/cafe/p/gone': async () => {
        await later.wait;
        return respond(404, {});
      },
    });
    const box = await render('/s/cafe/p/latte', fetcher);
    await settle(() => text(box).includes(EN.loading) && text(box).includes(EN.ask));
    expect(text(box)).not.toContain('Soup');
    await act(async () => {
      late.release();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await settle(() => box.querySelector('article h1')?.textContent === 'Latte');
    // Straight to another product: never the last one while it loads, and missing when it fails.
    await act(async () => {
      history.pushState(null, '', '/s/cafe/p/gone');
      dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(box.querySelector('article')).toBeNull();
    expect(text(box)).toContain(EN.loading);
    await act(async () => {
      later.release();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await settle(() => text(box).includes(EN.productMissing));
    expect(box.querySelector('article')).toBeNull();
    expect(text(box)).not.toContain('Soup');
    await click(button(box, 'Back'));
    await settle(() => text(box).includes('Soup'));
    expect(location.pathname).toBe('/s/cafe');
  });

  it('adds a product with its picked variant from its page', async () => {
    const { fetcher } = fakeApi({
      '/v1/storefront/cafe': catalog([]),
      '/v1/storefront/cafe/p/latte': () =>
        respond(200, {
          store: STORE,
          product: product({
            options: [{ name: 'Size', values: ['S', 'L'] }],
            variants: [
              { id: '1', price: '4.5', available: true, values: ['S'] },
              { id: '2', price: '5', available: true, values: ['L'] },
            ],
            price: { amount: '4.5', currency: 'EUR', from: true },
          }),
        }),
    });
    const box = await render('/s/cafe/p/latte', fetcher);
    await settle(() => box.querySelector('article') !== null);
    await choose(box.querySelector('article select'), 'L');
    await click(button(box, 'Add to my list'));
    expect(storedLines()).toEqual([
      { d: 'latte', title: 'Latte', variant: ['L'], amount: '5', currency: 'EUR', quantity: 1 },
    ]);
  });

  it('reports a page with a reason only, and says when it could not', async () => {
    const reported: unknown[] = [];
    let fail = true;
    const { fetcher } = fakeApi({
      '/v1/storefront/cafe': catalog([], { branding: false }),
    });
    const withReport = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        if (fail) {
          return respond(500, {});
        }
        reported.push(JSON.parse(String(init.body)));
        return respond(200, { ok: true });
      }
      return fetcher(input, init);
    }) as typeof fetch;
    const box = await render('/s/cafe', withReport);
    await settle(() => text(box).includes('Report this page'));
    expect(text(box)).not.toContain('Powered by Askr');
    await click(button(box, 'Report this page'));
    await choose(box.querySelector('select[aria-label="Why"]'), 'impersonation');
    expect(text(box)).toContain('Pretends to be someone else');
    await click(button(box, 'Send'));
    await settle(() => text(box).includes(EN.sendFailed));
    fail = false;
    await click(button(box, 'Send'));
    await settle(() => reported.length > 0);
    expect(reported).toEqual([{ reason: 'impersonation' }]);
    await settle(() => text(box).includes(EN.thanks));
  });
});
