import type { FieldDefinition } from '@elisym/askr';
import { act } from 'react';
import { type Root, createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { type Card, productPath, routeOf } from '../src/storefront/api';
import { byTopic, matches } from '../src/storefront/filters';
import { StorefrontApp } from '../src/storefront/StorefrontApp';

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
});

async function render(path: string, fetcher: typeof fetch): Promise<HTMLElement> {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  history.replaceState(null, '', path);
  const box = document.createElement('div');
  document.body.append(box);
  container = box;
  root = createRoot(box);
  await act(async () => root?.render(<StorefrontApp fetcher={fetcher} />));
  return box;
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

async function click(element: Element | undefined): Promise<void> {
  if (!(element instanceof HTMLElement)) {
    throw new Error('nothing to click');
  }
  await act(async () => element.click());
}

const button = (box: HTMLElement, text: string) =>
  [...box.querySelectorAll('button')].find((candidate) => candidate.textContent === text);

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

function card(d: string, title: string, topic: string, amount: string, vegan: boolean): Card {
  return {
    d,
    title,
    summary: '',
    price: { amount, currency: 'USD' },
    visibility: 'on-sale',
    topics: [topic],
    fields: vegan
      ? [
          {
            name: 'diet',
            label: 'Diet',
            type: 'multi-enum',
            strict: false,
            state: 'values',
            values: ['vegan'],
            labels: ['Vegan'],
            complete: false,
          },
        ]
      : [],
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

function fakeApi(pages: Record<string, () => Response>) {
  const asked: string[] = [];
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    asked.push(`${url.pathname}${url.search}`);
    const answer = pages[`${url.pathname}${url.search}`] ?? pages[url.pathname];
    return answer === undefined ? respond(404, {}) : answer();
  }) as typeof fetch;
  return { fetcher, asked };
}

describe('storefront routes (2.1, m2)', () => {
  it('reads a catalog and a product path, and nothing else', () => {
    expect(routeOf('/s/cafe')).toEqual({ kind: 'catalog', slug: 'cafe' });
    expect(routeOf('/s/cafe/')).toEqual({ kind: 'catalog', slug: 'cafe' });
    expect(routeOf(productPath('cafe', 'a/b c'))).toEqual({
      kind: 'product',
      slug: 'cafe',
      d: 'a/b c',
    });
    expect(routeOf('/s/Cafe')).toEqual({ kind: 'none' });
    expect(routeOf('/s/cafe/x/y')).toEqual({ kind: 'none' });
    expect(routeOf('/s/cafe/p/%E0')).toEqual({ kind: 'none' });
    expect(routeOf('/')).toEqual({ kind: 'none' });
  });
});

describe('storefront filters (2.2)', () => {
  const soup = card('soup', 'Tomato soup', 'Soups', '5', true);
  const steak = card('steak', 'Steak', 'Mains', '20', false);

  it('searches every word and keeps a facet to products that state it', () => {
    expect(matches(soup, 'tomato SOUP', {})).toBe(true);
    expect(matches(soup, 'tomato steak', {})).toBe(false);
    expect(matches(soup, '', { diet: ['vegan'] })).toBe(true);
    expect(matches(steak, '', { diet: ['vegan'] })).toBe(false);
    expect(matches(steak, '', { diet: [] })).toBe(true);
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

describe('the storefront page (2)', () => {
  it('loads every page, filters, adds to the list and totals it with decimals', async () => {
    const { fetcher, asked } = fakeApi({
      '/v1/storefront/cafe': () =>
        respond(200, {
          store: STORE,
          schema: { fields: [DIET] },
          total: 2,
          items: [card('soup', 'Soup', 'Soups', '0.1', true)],
          cursor: 'next',
        }),
      '/v1/storefront/cafe?cursor=next': () =>
        respond(200, {
          store: STORE,
          schema: { fields: [DIET] },
          total: 2,
          items: [card('tea', 'Tea', 'Drinks', '0.2', false)],
          cursor: null,
        }),
    });
    const box = await render('/s/cafe', fetcher);
    await settle(() => (box.textContent ?? '').includes('Tea'));
    expect(asked).toEqual(['/v1/storefront/cafe', '/v1/storefront/cafe?cursor=next']);
    // Merchant text is text, never markup.
    expect(box.querySelector('h1')?.textContent).toBe('Cafe <script>alert(1)</script>');
    expect(box.querySelector('script')).toBeNull();
    expect(box.textContent).toContain('Diet:Vegan');
    await click(button(box, 'Vegan'));
    expect(box.textContent).not.toContain('Tea');
    await click(button(box, 'Vegan'));
    for (const add of [...box.querySelectorAll('button')].filter(
      (entry) => entry.textContent === 'Add to my list',
    )) {
      await click(add);
    }
    await click(button(box, 'My list (2)'));
    // 0.1 + 0.2 is 0.30 here, not 0.30000000000000004.
    expect(box.textContent).toContain('Total: 0.30 USD');
    await click(box.querySelector('button[aria-label="One more Soup"]') ?? undefined);
    await settle(() => (box.textContent ?? '').includes('Total: 0.40 USD'));
    await click(button(box, 'Show to staff'));
    expect(box.querySelector('button[aria-label="One more Soup"]')).toBeNull();
    expect(box.textContent).toContain('Powered by Askr');
  });

  it('follows a moved slug and says why a store is down or missing', async () => {
    const moved = fakeApi({
      '/v1/storefront/old': () => respond(200, { moved: 'new' }),
      '/v1/storefront/new': () =>
        respond(200, { store: STORE, schema: { fields: [] }, total: 0, items: [], cursor: null }),
    });
    let box = await render('/s/old', moved.fetcher);
    await settle(() => location.pathname === '/s/new');
    await settle(() => (box.textContent ?? '').includes('Nothing matches'));
    await act(async () => root?.unmount());
    box.remove();

    const down = fakeApi({
      '/v1/storefront/gone': () => respond(410, { unavailable: true, reason: 'taken_down' }),
    });
    box = await render('/s/gone', down.fetcher);
    await settle(() => (box.textContent ?? '').includes('This page was taken down.'));
    await act(async () => root?.unmount());
    box.remove();

    box = await render('/s/nobody', fakeApi({}).fetcher);
    await settle(() => (box.textContent ?? '').includes('There is no store page here yet.'));
  });

  it('reports a page with a reason only', async () => {
    const reported: unknown[] = [];
    const { fetcher } = fakeApi({
      '/v1/storefront/cafe': () =>
        respond(200, {
          store: { ...STORE, branding: false },
          schema: { fields: [] },
          total: 0,
          items: [],
          cursor: null,
        }),
    });
    const withReport = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        reported.push(JSON.parse(String(init.body)));
        return respond(200, { ok: true });
      }
      return fetcher(input, init);
    }) as typeof fetch;
    const box = await render('/s/cafe', withReport);
    await settle(() => (box.textContent ?? '').includes('Report this page'));
    expect(box.textContent).not.toContain('Powered by Askr');
    await click(button(box, 'Report this page'));
    await click(button(box, 'Send'));
    await settle(() => reported.length > 0);
    expect(reported).toEqual([{ reason: 'scam' }]);
    await settle(() => (box.textContent ?? '').includes('Thank you'));
  });
});
