// @vitest-environment happy-dom
import {
  type CatalogItem,
  type EffectiveFieldSchema,
  FieldSchemaInputSchema,
  buildCatalogItemEvent,
  buildConfigEvent,
  effectiveFieldSchema,
  parseCatalogItem,
  parseConfig,
} from '@elisym/askr';
import { afterEach, describe, expect, it } from 'vitest';
import { ChatClient } from '../src/client';
import { httpGateway } from '../src/gateway';
import { LIST_EVENT, MAX_LIST_LINES, VisitorList, listKey } from '../src/list';
import { renderCard } from '../src/ui/card-view';
import { defineAskrElement } from '../src/ui/element';
import {
  FakeGateway,
  FakeRelay,
  MemoryStorage,
  localSecs,
  makeStore,
  publishStore,
  settle,
  sign,
  testKey,
} from './fixtures';

const SCHEMA: EffectiveFieldSchema = effectiveFieldSchema(
  FieldSchemaInputSchema.parse({
    fields: [
      {
        name: 'allergens',
        label: 'Allergens',
        type: 'multi-enum',
        strict: true,
        values: [
          { id: 'milk', label: 'Milk' },
          { id: 'nuts', label: 'Nuts' },
        ],
      },
      { name: 'weight', label: 'Weight', type: 'number', unit: 'g', onCard: true },
      { name: 'origin', label: 'Origin', type: 'text' },
    ],
  }),
  ['halal'],
);
const HASH = 'a'.repeat(64);

function item(
  attrs: { name: string; value: string }[],
  extra: Record<string, unknown> = {},
): CatalogItem {
  const parsed = parseCatalogItem(
    sign(
      buildCatalogItemEvent({
        d: 'google:h1',
        title: 'Latte',
        price: { amount: '4.5', currency: 'EUR' },
        attrs,
        fieldNames: ['allergens', 'weight', 'origin', 'halal'],
        createdAt: localSecs() - 10,
        ...extra,
      }),
      testKey(),
    ),
  );
  if (!parsed) {
    throw new Error('item did not parse');
  }
  return parsed;
}

function config(storefront?: Record<string, unknown>) {
  const store = makeStore(storefront === undefined ? {} : { storefront });
  const parsed = parseConfig(
    sign(buildConfigEvent(store.configInput, store.owner.secretKey), store.owner),
  );
  if (!parsed) {
    throw new Error('config did not parse');
  }
  return parsed;
}

afterEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  document.body.replaceChildren();
});

describe('the visitor list (6)', () => {
  it('adds, counts a line again, keeps variants apart, sets and clears, telling the page', () => {
    const list = new VisitorList('o'.repeat(64), new MemoryStorage());
    const events: unknown[] = [];
    const listen = (event: Event) => events.push((event as CustomEvent).detail);
    window.addEventListener(LIST_EVENT, listen);
    const latte = item([]);
    list.add(latte);
    list.add(latte);
    list.add(latte, { values: ['Large'], price: '5' });
    expect(list.lines()).toEqual([
      { d: 'google:h1', title: 'Latte', amount: '4.5', currency: 'EUR', quantity: 2 },
      {
        d: 'google:h1',
        title: 'Latte',
        variant: ['Large'],
        amount: '5',
        currency: 'EUR',
        quantity: 1,
      },
    ]);
    list.set('google:h1', undefined, 0);
    expect(list.lines()).toHaveLength(1);
    list.clear();
    expect(list.lines()).toEqual([]);
    expect(events).toHaveLength(5);
    window.removeEventListener(LIST_EVENT, listen);
  });

  it('reads nothing from a spoiled entry, and stops at its line cap', () => {
    const storage = new MemoryStorage();
    const owner = 'o'.repeat(64);
    storage.setItem(listKey(owner), '{nope');
    const list = new VisitorList(owner, storage);
    expect(list.lines()).toEqual([]);
    storage.setItem(
      listKey(owner),
      JSON.stringify(
        Array.from({ length: MAX_LIST_LINES }, (_unused, index) => ({
          d: `d${index}`,
          title: 't',
          amount: '1',
          currency: 'EUR',
          quantity: 1,
        })),
      ),
    );
    expect(list.add(item([]))).toBe(false);
  });
});

describe('the gateway: src, schema hash, storefront base (3, 4.1, 2.3)', () => {
  function fakeFetch(answer: (url: string, init?: RequestInit) => Response) {
    const calls: { url: string; body?: string }[] = [];
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, ...(init?.body === undefined ? {} : { body: String(init.body) }) });
      return answer(url, init);
    }) as typeof globalThis.fetch;
    return { calls, fetch };
  }

  it('sends the QR code and reads the hash and base, only a storefront base on our origin', async () => {
    const store = makeStore();
    const ticket = sign(
      { kind: 27495, created_at: localSecs(), tags: [], content: '' },
      store.gatewayKey,
    );
    const grant = (base: string) =>
      new Response(
        JSON.stringify({
          ticket,
          assistant: store.assistant.pubkey,
          schemaHash: HASH,
          storefrontBase: base,
        }),
      );
    const good = fakeFetch(() => grant('https://askr.elisym.network/s/cafe'));
    const result = await httpGateway('https://api.test', good.fetch).openSession(
      'a'.repeat(64),
      'b'.repeat(64),
      'abcdefgh',
    );
    expect(JSON.parse(good.calls[0]?.body ?? '{}')).toMatchObject({ src: 'abcdefgh' });
    expect(result).toMatchObject({
      kind: 'granted',
      grant: { schemaHash: HASH, storefrontBase: 'https://askr.elisym.network/s/cafe' },
    });
    const evil = fakeFetch(() => grant('https://evil.example/s/cafe'));
    const refused = await httpGateway('https://api.test', evil.fetch).openSession(
      'a'.repeat(64),
      'b'.repeat(64),
    );
    expect(refused.kind === 'granted' && refused.grant.storefrontBase).toBe(undefined);
    expect(JSON.parse(evil.calls[0]?.body ?? '{}')).not.toHaveProperty('src');
  });

  it('reads a schema by hash through the event parser; 404 is missing', async () => {
    const found = fakeFetch(
      () =>
        new Response(
          JSON.stringify({
            hash: HASH,
            schema: {
              fields: [
                ...SCHEMA.fields,
                { name: 'bad name with spaces way too long to be a name', label: '' },
              ],
              undefinedStrict: ['halal'],
            },
          }),
        ),
    );
    const result = await httpGateway('https://api.test', found.fetch).fetchSchema(
      'a'.repeat(64),
      HASH,
    );
    expect(found.calls[0]?.url).toBe(`https://api.test/v1/schema/${'a'.repeat(64)}/${HASH}`);
    expect(result.kind === 'found' && result.schema.fields.map((field) => field.name)).toEqual([
      'allergens',
      'weight',
      'origin',
      'halal',
    ]);
    expect(result.kind === 'found' && result.schema.undefinedStrict).toEqual(['halal']);
    const missing = fakeFetch(() => new Response('{}', { status: 404 }));
    expect(
      await httpGateway('https://api.test', missing.fetch).fetchSchema('a'.repeat(64), HASH),
    ).toEqual({
      kind: 'missing',
    });
    const broken = fakeFetch(() => new Response('nope'));
    expect(
      await httpGateway('https://api.test', broken.fetch).fetchSchema('a'.repeat(64), HASH),
    ).toEqual({
      kind: 'error',
    });
  });
});

describe('the client and the schema (4.1, N25)', () => {
  function client(
    gateway: FakeGateway,
    relay: FakeRelay,
    store: ReturnType<typeof makeStore>,
    local: MemoryStorage,
    src?: string,
  ) {
    return new ChatClient({
      owner: store.owner.pubkey,
      connect: relay.connect,
      gateway,
      localStorage: local,
      sessionStorage: new MemoryStorage(),
      random: () => 0.5,
      ...(src === undefined ? {} : { src: () => src }),
    });
  }

  it('loads the schema of the grant once, then from this browser; sends the QR code; keeps the base', async () => {
    const store = makeStore();
    const relay = new FakeRelay();
    publishStore(relay, store);
    const gateway = new FakeGateway(store.gatewayKey, store.assistant.pubkey);
    gateway.schemaHash = HASH;
    gateway.schemas.set(HASH, SCHEMA);
    gateway.storefrontBase = 'https://askr.elisym.network/s/cafe';
    const local = new MemoryStorage();
    const first = client(gateway, relay, store, local, 'abcdefgh');
    first.start();
    await settle();
    expect(first.snapshot().schema?.fields.map((field) => field.name)).toContain('allergens');
    expect(first.snapshot().storefrontBase).toBe('https://askr.elisym.network/s/cafe');
    expect(gateway.sessions.at(-1)?.src).toBe('abcdefgh');
    first.stop();
    const second = client(gateway, relay, store, local);
    second.start();
    await settle();
    expect(second.snapshot().schema?.undefinedStrict).toEqual(['halal']);
    expect(gateway.schemaReads).toEqual([HASH]);
    second.stop();
  });

  it('a hash gone stale asks for a new session once; a second miss shows no fields', async () => {
    const store = makeStore();
    const relay = new FakeRelay();
    publishStore(relay, store);
    const gateway = new FakeGateway(store.gatewayKey, store.assistant.pubkey);
    gateway.schemaHash = HASH;
    const chat = client(gateway, relay, store, new MemoryStorage());
    chat.start();
    await settle();
    expect(gateway.schemaReads).toEqual([HASH, HASH]);
    expect(chat.snapshot().schema).toBeUndefined();
    expect(chat.snapshot().phase).toBe('ready');
    chat.stop();
  });
});

describe('cards with fields, the storefront link and the list (4.3, 2.3, 6)', () => {
  function card(target: CatalogItem, options: Record<string, unknown> = {}) {
    return renderCard(
      {
        document,
        config: config(),
        reportClick: () => undefined,
        pageOrigin: 'https://shop.example',
        schema: SCHEMA,
        ...options,
      },
      target,
    );
  }
  const fields = (element: HTMLElement) =>
    [...element.querySelectorAll('.field')].map((row) => row.textContent);

  it('every strict field, unknown written out, onCard ones with data, and the note', () => {
    const shown = card(
      item([
        { name: 'allergens', value: 'milk' },
        { name: 'weight', value: '250' },
        { name: 'origin', value: 'Italy' },
        { name: 'halal', value: 'yes' },
      ]),
    );
    expect(fields(shown)).toEqual([
      'AllergensMilk; others not specified',
      'Weight250 g',
      'halalNot specified',
    ]);
    expect(shown.querySelector('.strict-note')?.textContent).toBe('Please confirm with staff');
    const none = card(item([{ name: 'allergens', value: 'none' }]));
    expect(fields(none)[0]).toBe('AllergensNone');
    const complete = card(
      item([
        { name: 'allergens', value: 'nuts' },
        { name: 'allergens', value: 'all-listed' },
      ]),
    );
    expect(fields(complete)[0]).toBe('AllergensNuts');
    expect(card(item([]), { schema: undefined }).querySelector('.card-fields')).toBeNull();
  });

  it('a product with no page of its own links to the storefront', () => {
    const shown = card(item([], { url: undefined }), {
      storefrontBase: 'https://askr.elisym.network/s/cafe',
    });
    expect(shown.querySelector('a.card-title')?.getAttribute('href')).toBe(
      'https://askr.elisym.network/s/cafe/p/google%3Ah1',
    );
  });

  it('in list mode the button adds to the visitor list', () => {
    const list = new VisitorList('o'.repeat(64), new MemoryStorage());
    const shown = card(item([]), { list });
    const button = shown.querySelector<HTMLButtonElement>('.list-add');
    expect(button?.textContent).toBe('Add to my list');
    button?.click();
    expect(button?.textContent).toBe('In my list');
    expect(list.lines()).toHaveLength(1);
  });
});

describe('the element on the storefront and from a QR code (2.2, 3)', () => {
  const store = makeStore();
  const relay = new FakeRelay();
  publishStore(relay, store);
  const made: { owner: string; src?: string }[] = [];
  defineAskrElement(window, (owner, options) => {
    made.push({ owner, ...(options?.src === undefined ? {} : { src: options.src }) });
    return new ChatClient({
      owner,
      connect: relay.connect,
      gateway: new FakeGateway(store.gatewayKey, store.assistant.pubkey),
      localStorage: new MemoryStorage(),
      sessionStorage: new MemoryStorage(),
    });
  });
  const owner = store.owner.pubkey;

  it('a storefront page keeps its QR code and opens the chat on its own call', async () => {
    const widget = document.createElement('askr-chat') as HTMLElement & { openChat: () => void };
    widget.setAttribute('store', owner);
    widget.setAttribute('mode', 'page');
    widget.setAttribute('src', 'abcdefgh');
    document.body.append(widget);
    expect(sessionStorage.getItem(`askr:sf:${owner}:src`)).toBe('abcdefgh');
    expect(widget.hasAttribute('open')).toBe(false);
    widget.openChat();
    await settle();
    expect(widget.hasAttribute('open')).toBe(true);
    expect(made.at(-1)).toEqual({ owner, src: 'abcdefgh' });
  });

  it('on a merchant site ?askr=open opens the chat and ?src= is kept for the tab', async () => {
    history.replaceState(null, '', '/menu?askr=open&src=zyxwvuts');
    const widget = document.createElement('askr-chat');
    widget.setAttribute('store', owner);
    document.body.append(widget);
    await settle();
    expect(widget.hasAttribute('open')).toBe(true);
    expect(sessionStorage.getItem(`askr:src:${owner}`)).toBe('zyxwvuts');
    expect(made.at(-1)).toEqual({ owner, src: 'zyxwvuts' });
    history.replaceState(null, '', '/');
  });
});
