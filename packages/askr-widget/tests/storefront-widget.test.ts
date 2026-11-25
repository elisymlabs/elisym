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
import { type SchemaResult, httpGateway } from '../src/gateway';
import { LIST_EVENT, MAX_LINE_QUANTITY, MAX_LIST_LINES, VisitorList, listKey } from '../src/list';
import { renderCard } from '../src/ui/card-view';
import { WidgetView, defineAskrElement } from '../src/ui/element';
import { formatAmount } from '../src/ui/price';
import { LANGUAGES, STRINGS, applyLanguage } from '../src/ui/strings';
import {
  FakeGateway,
  FakeRelay,
  MAIN_RELAY,
  MemoryStorage,
  localSecs,
  makeStore,
  publishStore,
  settle,
  sign,
  testKey,
  wrapFrom,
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

const fields = (element: HTMLElement) =>
  [...element.querySelectorAll('.field')].map((row) => row.textContent);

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

  const OWNER = 'o'.repeat(64);
  const line = (extra: Record<string, unknown> = {}) => ({
    d: 'x',
    title: 'X',
    amount: '1',
    currency: 'EUR',
    quantity: 1,
    ...extra,
  });

  it('holds one line at its quantity cap', () => {
    const storage = new MemoryStorage();
    storage.setItem(listKey(OWNER), JSON.stringify([line({ quantity: MAX_LINE_QUANTITY })]));
    const list = new VisitorList(OWNER, storage);
    expect(list.addLine({ d: 'x', title: 'X', amount: '1', currency: 'EUR' })).toBe(true);
    expect(list.lines()[0]?.quantity).toBe(MAX_LINE_QUANTITY);
    // Stored at the cap, not only read back at it.
    expect(JSON.parse(storage.getItem(listKey(OWNER)) ?? '[]')[0]?.quantity).toBe(
      MAX_LINE_QUANTITY,
    );
  });

  it('reads back only sound lines: a bad amount, quantity, variant or frequency drops the line', () => {
    const storage = new MemoryStorage();
    storage.setItem(
      listKey(OWNER),
      JSON.stringify([
        line({ d: 'zero', quantity: 0 }),
        line({ d: 'negative', quantity: -1 }),
        line({ d: 'fraction', quantity: 1.5 }),
        line({ d: 'exponent', amount: '1e3' }),
        line({ d: 'words', amount: 'ten' }),
        line({ d: 'negative-amount', amount: '-1' }),
        line({ d: 'variant', variant: 'Large' }),
        line({ d: 'variant-numbers', variant: [1] }),
        line({ d: 'frequency', frequency: 1 }),
        line({ d: 'title', title: 7 }),
        line({ d: 'currency', currency: null }),
        null,
        'line',
        line({ d: 'one' }),
        line({ d: 'many', quantity: 5000, variant: ['L'], frequency: 'month', priceFrom: true }),
        line({ d: 'odd-from', priceFrom: 'yes' }),
      ]),
    );
    expect(new VisitorList(OWNER, storage).lines()).toEqual([
      line({ d: 'one' }),
      line({
        d: 'many',
        quantity: MAX_LINE_QUANTITY,
        variant: ['L'],
        frequency: 'month',
        priceFrom: true,
      }),
      line({ d: 'odd-from' }),
    ]);
  });

  it('reads at most MAX_LIST_LINES lines', () => {
    const storage = new MemoryStorage();
    storage.setItem(
      listKey(OWNER),
      JSON.stringify(
        Array.from({ length: MAX_LIST_LINES + 5 }, (_unused, index) => line({ d: `d${index}` })),
      ),
    );
    const lines = new VisitorList(OWNER, storage).lines();
    expect(lines).toHaveLength(MAX_LIST_LINES);
    expect(lines.at(-1)?.d).toBe(`d${MAX_LIST_LINES - 1}`);
  });

  it('set() holds the quantity to the cap and whole numbers; zero or less removes it', () => {
    const list = new VisitorList(OWNER, new MemoryStorage());
    list.addLine({ d: 'x', title: 'X', amount: '1', currency: 'EUR' });
    list.set('x', undefined, 150);
    expect(list.lines()[0]?.quantity).toBe(MAX_LINE_QUANTITY);
    list.set('x', undefined, 2.7);
    expect(list.lines()[0]?.quantity).toBe(2);
    list.set('x', undefined, -3);
    expect(list.lines()).toEqual([]);
  });

  it('keeps one list per store, under its own key', () => {
    const storage = new MemoryStorage();
    const first = new VisitorList('a'.repeat(64), storage);
    const second = new VisitorList('b'.repeat(64), storage);
    first.addLine({ d: 'x', title: 'X', amount: '1', currency: 'EUR' });
    expect(second.lines()).toEqual([]);
    expect(listKey('a'.repeat(64))).toBe(`askr:sf:${'a'.repeat(64)}:list`);
    expect([...storage.items.keys()]).toEqual([listKey('a'.repeat(64))]);
  });

  it('add() keeps the frequency, and "from" only while no variant is picked', () => {
    const list = new VisitorList(OWNER, new MemoryStorage());
    const monthly = item([], {
      price: { amount: '4.5', currency: 'EUR', frequency: 'month' },
      priceFrom: true,
    });
    list.add(monthly);
    list.add(monthly, { values: ['Large'], price: '5' });
    expect(list.lines()).toEqual([
      {
        d: 'google:h1',
        title: 'Latte',
        amount: '4.5',
        currency: 'EUR',
        frequency: 'month',
        priceFrom: true,
        quantity: 1,
      },
      {
        d: 'google:h1',
        title: 'Latte',
        variant: ['Large'],
        amount: '5',
        currency: 'EUR',
        frequency: 'month',
        quantity: 1,
      },
    ]);
  });
});

describe('amounts (F12)', () => {
  it('never prints an amount in exponent notation', () => {
    expect(formatAmount('0.0000001', 'EUR')).toBe('0.0000001 EUR');
    expect(formatAmount('123456789012345678901234', 'EUR')).toBe('123456789012345678901234.00 EUR');
    expect(formatAmount('4.5', 'EUR')).toBe('4.50 EUR');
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

  it('takes a schema hash only as 64 lowercase hex characters', async () => {
    const store = makeStore();
    const ticket = sign(
      { kind: 27495, created_at: localSecs(), tags: [], content: '' },
      store.gatewayKey,
    );
    for (const schemaHash of ['A'.repeat(64), 'a'.repeat(63), `${'a'.repeat(64)}0`, 7]) {
      const answer = fakeFetch(
        () =>
          new Response(JSON.stringify({ ticket, assistant: store.assistant.pubkey, schemaHash })),
      );
      const result = await httpGateway('https://api.test', answer.fetch).openSession(
        'a'.repeat(64),
        'b'.repeat(64),
      );
      expect(result.kind).toBe('granted');
      expect(result.kind === 'granted' && 'schemaHash' in result.grant).toBe(false);
    }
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

  const OTHER_HASH = 'b'.repeat(64);
  const cacheKey = (store: ReturnType<typeof makeStore>) => `askr:schema:${store.owner.pubkey}`;

  function setup() {
    const store = makeStore();
    const relay = new FakeRelay();
    publishStore(relay, store);
    const gateway = new FakeGateway(store.gatewayKey, store.assistant.pubkey);
    gateway.schemaHash = HASH;
    gateway.schemas.set(HASH, SCHEMA);
    return { store, relay, gateway, local: new MemoryStorage() };
  }

  /** Ask, then answer `expired`: the client renews its session (4.1). */
  async function renew(chat: ChatClient, relay: FakeRelay, store: ReturnType<typeof makeStore>) {
    chat.ask('hello');
    await settle(60);
    const askId = chat.snapshot().inFlightAskId ?? '';
    relay.accept(
      MAIN_RELAY,
      wrapFrom(store.assistant, chat.visitor.pubkey, {
        type: 'unavailable',
        ask_id: askId,
        reason: 'expired',
      }),
    );
    await settle(120);
  }

  it('a failed schema read is tried again on the next renewal (F3)', async () => {
    const { store, relay, gateway, local } = setup();
    gateway.schemaErrors = 1;
    const chat = client(gateway, relay, store, local);
    chat.start();
    await settle(60);
    expect(chat.snapshot().phase).toBe('ready');
    expect(chat.snapshot().schema).toBeUndefined();
    expect(local.getItem(cacheKey(store))).toBeNull();
    await renew(chat, relay, store);
    expect(gateway.sessions).toHaveLength(2);
    expect(gateway.schemaReads).toEqual([HASH, HASH]);
    expect(chat.snapshot().schema?.fields.map((field) => field.name)).toContain('allergens');
    chat.stop();
  });

  it("the new session a stale hash asks for decides the renewal's outcome (F4)", async () => {
    const { store, relay, local } = setup();
    class StaleGateway extends FakeGateway {
      override async fetchSchema(owner: string, hash: string): Promise<SchemaResult> {
        // The store went inactive between the session and the read.
        this.mode = 'unavailable';
        return super.fetchSchema(owner, hash);
      }
    }
    const gateway = new StaleGateway(store.gatewayKey, store.assistant.pubkey);
    gateway.schemaHash = HASH;
    const chat = client(gateway, relay, store, local);
    chat.start();
    await settle(60);
    expect(gateway.sessions).toHaveLength(2);
    expect(chat.snapshot().phase).toBe('unavailable');
    chat.stop();
  });

  it('a new session that fails fails the renewal: the chat is not ready on a stale ticket (F4)', async () => {
    const { store, relay, local } = setup();
    class FailingGateway extends FakeGateway {
      override async fetchSchema(owner: string, hash: string): Promise<SchemaResult> {
        this.mode = 'error';
        return super.fetchSchema(owner, hash);
      }
    }
    const gateway = new FailingGateway(store.gatewayKey, store.assistant.pubkey);
    gateway.schemaHash = HASH;
    const chat = client(gateway, relay, store, local);
    chat.start();
    await settle(60);
    expect(gateway.sessions).toHaveLength(2);
    expect(chat.snapshot().phase).not.toBe('ready');
    chat.stop();
  });

  it('a widget stopped while its schema is read keeps nothing of it', async () => {
    const { store, relay, local } = setup();
    let answer: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    class SlowGateway extends FakeGateway {
      override async fetchSchema(owner: string, hash: string): Promise<SchemaResult> {
        await held;
        return super.fetchSchema(owner, hash);
      }
    }
    const gateway = new SlowGateway(store.gatewayKey, store.assistant.pubkey);
    gateway.schemaHash = HASH;
    gateway.schemas.set(HASH, SCHEMA);
    const chat = client(gateway, relay, store, local);
    chat.start();
    await settle(60);
    expect(gateway.schemaReads).toEqual([]);
    chat.stop();
    answer();
    await settle(20);
    expect(gateway.schemaReads).toEqual([HASH]);
    expect(chat.snapshot().schema).toBeUndefined();
    expect(local.getItem(cacheKey(store))).toBeNull();
  });

  it('keeps one copy of the schema per store, replaced when the hash changes (F5)', async () => {
    const { store, relay, gateway, local } = setup();
    const chat = client(gateway, relay, store, local);
    chat.start();
    await settle(60);
    expect([...local.items.keys()].filter((key) => key.startsWith('askr:schema:'))).toEqual([
      cacheKey(store),
    ]);
    expect(JSON.parse(local.getItem(cacheKey(store)) ?? '{}').hash).toBe(HASH);
    const renamed = effectiveFieldSchema(
      FieldSchemaInputSchema.parse({ fields: [{ name: 'size', label: 'Size', type: 'text' }] }),
      [],
    );
    gateway.schemaHash = OTHER_HASH;
    gateway.schemas.set(OTHER_HASH, renamed);
    await renew(chat, relay, store);
    expect(chat.snapshot().schema?.fields.map((field) => field.name)).toEqual(['size']);
    expect([...local.items.keys()].filter((key) => key.startsWith('askr:schema:'))).toEqual([
      cacheKey(store),
    ]);
    expect(JSON.parse(local.getItem(cacheKey(store)) ?? '{}').hash).toBe(OTHER_HASH);
    chat.stop();
  });

  it('never uses a cached copy for another hash, or a damaged one', async () => {
    for (const cached of [
      '{nope',
      JSON.stringify({ hash: OTHER_HASH, schema: SCHEMA }),
      JSON.stringify({ schema: SCHEMA }),
      JSON.stringify({ hash: HASH, schema: { fields: 'nope', undefinedStrict: [] } }),
      JSON.stringify({ hash: HASH }),
      JSON.stringify(SCHEMA),
    ]) {
      const { store, relay, gateway, local } = setup();
      local.setItem(cacheKey(store), cached);
      const chat = client(gateway, relay, store, local);
      chat.start();
      await settle(60);
      expect(gateway.schemaReads).toEqual([HASH]);
      expect(chat.snapshot().schema?.undefinedStrict).toEqual(['halal']);
      chat.stop();
    }
  });

  it('reads a cached copy through the parser: only names count as sticky strict ones', async () => {
    for (const [undefinedStrict, expected] of [
      [['halal', 7, null], ['halal']],
      ['halal', []],
    ] as const) {
      const { store, relay, gateway, local } = setup();
      local.setItem(
        cacheKey(store),
        JSON.stringify({ hash: HASH, schema: { fields: SCHEMA.fields, undefinedStrict } }),
      );
      const chat = client(gateway, relay, store, local);
      chat.start();
      await settle(60);
      expect(gateway.schemaReads).toEqual([]);
      expect(chat.snapshot().schema?.undefinedStrict).toEqual(expected);
      chat.stop();
    }
  });

  it('shows no schema or storefront once the store moved away from this key (K21)', async () => {
    const { store, relay, gateway, local } = setup();
    gateway.storefrontBase = 'https://askr.elisym.network/s/cafe';
    const chat = client(gateway, relay, store, local);
    chat.start();
    await settle(60);
    expect(chat.snapshot().schema).toBeDefined();
    expect(chat.snapshot().storefrontBase).toBeDefined();
    gateway.movedTo = 'c'.repeat(64);
    await renew(chat, relay, store);
    expect(gateway.sessions.at(-1)?.store).toBe(store.owner.pubkey);
    expect(chat.snapshot().schema).toBeUndefined();
    expect(chat.snapshot().storefrontBase).toBeUndefined();
    expect(chat.snapshot().config).toBeUndefined();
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

  const SIZED = {
    options: [{ name: 'Size', values: ['S', 'L'] }],
    variants: [
      { id: '1', price: '4.5', available: true, values: ['S'] },
      { id: '2', price: '5', available: true, values: ['L'] },
    ],
    priceFrom: true,
  };

  it('in list mode the button waits for the pick, then adds the picked variant at its price', () => {
    const list = new VisitorList('o'.repeat(64), new MemoryStorage());
    const shown = card(item([], SIZED), { list });
    const waiting = shown.querySelector<HTMLButtonElement>('.list-add');
    expect(waiting?.classList.contains('needs-pick')).toBe(true);
    expect(shown.querySelector('.cart-hint')?.textContent).toBe('Choose Size');
    waiting?.click();
    expect(list.lines()).toEqual([]);
    [...shown.querySelectorAll<HTMLButtonElement>('.choice')]
      .find((choice) => choice.textContent === 'L')
      ?.click();
    const ready = shown.querySelector<HTMLButtonElement>('.list-add');
    expect(ready?.classList.contains('needs-pick')).toBe(false);
    expect(shown.querySelector('.price')?.textContent).toBe('5.00 EUR');
    ready?.click();
    expect(list.lines()).toEqual([
      { d: 'google:h1', title: 'Latte', variant: ['L'], amount: '5', currency: 'EUR', quantity: 1 },
    ]);
  });

  it('a sold-out product has no list button', () => {
    const list = new VisitorList('o'.repeat(64), new MemoryStorage());
    const shown = card(item([], { visibility: 'sold-out' }), { list });
    expect(shown.querySelector('.list-add')).toBeNull();
    expect(shown.querySelector('.sold-out')?.textContent).toBe('Sold out');
  });

  it("the fields carry the widget's language", () => {
    const shown = card(item([{ name: 'allergens', value: 'milk' }]), { language: 'ru' });
    expect(shown.querySelector<HTMLElement>('.card-fields')?.lang).toBe('ru');
    expect(
      card(item([{ name: 'allergens', value: 'milk' }])).querySelector<HTMLElement>('.card-fields')
        ?.lang,
    ).toBe('');
  });

  it("the note shows only under strict fields, in the store's words when it wrote some", () => {
    const loose = effectiveFieldSchema(
      FieldSchemaInputSchema.parse({
        fields: [{ name: 'weight', label: 'Weight', type: 'number', unit: 'g', onCard: true }],
      }),
      [],
    );
    const plain = card(item([{ name: 'weight', value: '250' }]), { schema: loose });
    expect(fields(plain)).toEqual(['Weight250 g']);
    expect(plain.querySelector('.strict-note')).toBeNull();
    // An onCard field the product does not state is left out; a strict one is written out.
    expect(fields(card(item([{ name: 'allergens', value: 'milk' }])))).toEqual([
      'AllergensMilk; others not specified',
      'halalNot specified',
    ]);
    const noted = card(item([{ name: 'allergens', value: 'milk' }]), {
      config: config({
        handoff: 'list',
        languages: [],
        listTotal: true,
        strictNote: 'Ask the barista',
      }),
    });
    expect(noted.querySelector('.strict-note')?.textContent).toBe('Ask the barista');
  });

  it('a product whose d is a dot segment links to no storefront page (F15)', () => {
    const base = { storefrontBase: 'https://askr.elisym.network/s/cafe' };
    for (const d of ['.', '..']) {
      const shown = card(item([], { d, url: undefined }), base);
      expect(shown.querySelector('a.card-title')).toBeNull();
      expect(shown.querySelector('.card-title')?.textContent).toBe('Latte');
    }
    expect(
      card(item([], { d: '...', url: undefined }), base)
        .querySelector('a.card-title')
        ?.getAttribute('href'),
    ).toBe('https://askr.elisym.network/s/cafe/p/...');
  });
});

describe('the widget view in page mode (2.2, 6)', () => {
  function answered(options: { list: boolean; handoff: 'list' | 'link'; schema: boolean }) {
    const latte = item([{ name: 'allergens', value: 'milk' }]);
    const fakeClient = {
      resolveCards: async () => new Map([[latte.address, latte]]),
      reportClick: () => undefined,
    };
    const view = new WidgetView(
      document,
      () => fakeClient as unknown as ChatClient,
      () => undefined,
    );
    if (options.list) {
      view.list = new VisitorList('o'.repeat(64), new MemoryStorage());
    }
    view.update({
      phase: 'ready',
      branding: true,
      config: config({ handoff: options.handoff, languages: [], listTotal: true }),
      ...(options.schema ? { schema: SCHEMA } : {}),
      turns: [
        {
          askId: 'ask',
          text: 'coffee?',
          askedAt: 1,
          answer: {
            type: 'answer',
            ask_id: 'ask',
            session_end: localSecs() + 600,
            text: 'Try this',
            components: [{ type: 'products', picks: [{ address: latte.address, reason: 'Hot' }] }],
            chips: [],
          },
        },
      ],
    });
    return view.panel;
  }

  async function cardOf(panel: HTMLElement): Promise<HTMLElement> {
    for (let round = 0; round < 50; round += 1) {
      const found = panel.querySelector<HTMLElement>('.card');
      if (found !== null) {
        return found;
      }
      await settle();
    }
    throw new Error('no card');
  }

  it('cards add to the list only with a list and a list handoff', async () => {
    const listed = await cardOf(answered({ list: true, handoff: 'list', schema: false }));
    expect(listed.querySelector('.list-add')).not.toBeNull();
    const linked = await cardOf(answered({ list: true, handoff: 'link', schema: false }));
    expect(linked.querySelector('.list-add')).toBeNull();
    const listless = await cardOf(answered({ list: false, handoff: 'list', schema: false }));
    expect(listless.querySelector('.list-add')).toBeNull();
  });

  it("cards show the snapshot's schema fields", async () => {
    const withSchema = await cardOf(answered({ list: false, handoff: 'link', schema: true }));
    expect(fields(withSchema)[0]).toBe('AllergensMilk; others not specified');
    const without = await cardOf(answered({ list: false, handoff: 'link', schema: false }));
    expect(without.querySelector('.card-fields')).toBeNull();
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

  it('on a merchant site ?askr=open opens the chat and ?askr_src= is kept for the tab', async () => {
    history.replaceState(null, '', '/menu?askr=open&askr_src=zyxwvuts');
    const widget = document.createElement('askr-chat');
    widget.setAttribute('store', owner);
    document.body.append(widget);
    await settle();
    expect(widget.hasAttribute('open')).toBe(true);
    expect(sessionStorage.getItem(`askr:src:${owner}`)).toBe('zyxwvuts');
    expect(made.at(-1)).toEqual({ owner, src: 'zyxwvuts' });
    history.replaceState(null, '', '/');
  });

  function place(attributes: Record<string, string>): HTMLElement & {
    openChat: () => void;
    closeChat: () => void;
  } {
    const widget = document.createElement('askr-chat') as HTMLElement & {
      openChat: () => void;
      closeChat: () => void;
    };
    widget.setAttribute('store', owner);
    for (const [name, value] of Object.entries(attributes)) {
      widget.setAttribute(name, value);
    }
    document.body.append(widget);
    return widget;
  }

  async function until(check: () => boolean): Promise<void> {
    for (let round = 0; round < 100 && !check(); round += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(check()).toBe(true);
  }

  it('on the storefront ?askr=open does not open the chat: the page decides', async () => {
    history.replaceState(null, '', '/s/cafe?askr=open');
    const widget = place({ mode: 'page' });
    await settle();
    expect(widget.hasAttribute('open')).toBe(false);
    history.replaceState(null, '', '/');
  });

  it('keeps only a well-formed QR code, the attribute over the page address, never ?src=', () => {
    history.replaceState(null, '', '/menu?src=abcdefgh');
    place({});
    expect(sessionStorage.getItem(`askr:src:${owner}`)).toBeNull();
    history.replaceState(null, '', '/menu?askr_src=ABCDEFGH');
    place({});
    expect(sessionStorage.getItem(`askr:src:${owner}`)).toBeNull();
    history.replaceState(null, '', '/menu?askr_src=abcdefg1');
    place({});
    expect(sessionStorage.getItem(`askr:src:${owner}`)).toBeNull();
    place({ src: 'abcdefghi' });
    expect(sessionStorage.getItem(`askr:src:${owner}`)).toBeNull();
    history.replaceState(null, '', '/menu?askr_src=zyxwvuts');
    place({ src: 'abcdefgh' });
    expect(sessionStorage.getItem(`askr:src:${owner}`)).toBe('abcdefgh');
    history.replaceState(null, '', '/');
  });

  it('keeps a visitor list in page mode only', () => {
    const listOf = (widget: HTMLElement) => Reflect.get(Reflect.get(widget, 'view'), 'list');
    expect(listOf(place({ mode: 'page' }))).toBeInstanceOf(VisitorList);
    expect(listOf(place({}))).toBeUndefined();
  });

  it('closeChat closes the chat, and focus goes back to the page button that opened it', async () => {
    const opener = document.createElement('button');
    opener.textContent = 'Ask the assistant';
    document.body.append(opener);
    opener.focus();
    const widget = place({ mode: 'page' });
    widget.openChat();
    await settle();
    expect(widget.hasAttribute('open')).toBe(true);
    widget.shadowRoot?.querySelector<HTMLButtonElement>('.close')?.focus();
    expect(document.activeElement).toBe(widget);
    widget.closeChat();
    await until(() => !widget.hasAttribute('open'));
    expect(document.activeElement).toBe(opener);
  });

  it('speaks the language the page sets on it, and follows a change', async () => {
    const widget = place({ mode: 'page', lang: 'ru' });
    const shadow = widget.shadowRoot;
    expect(shadow?.querySelector('.ai')?.textContent).toBe('ИИ-ассистент');
    widget.setAttribute('lang', 'de');
    expect(shadow?.querySelector('.ai')?.textContent).toBe(LANGUAGES.de?.aiLabel);
    expect(STRINGS.addToList).toBe(LANGUAGES.de?.addToList);
    widget.openChat();
    await settle(60);
    // A snapshot update keeps the new language for the whole page.
    expect(STRINGS.addToList).toBe(LANGUAGES.de?.addToList);
    expect(shadow?.querySelector('.ai')?.textContent).toBe(LANGUAGES.de?.aiLabel);
    applyLanguage('en');
  });
});
