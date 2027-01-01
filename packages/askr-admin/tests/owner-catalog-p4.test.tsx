import {
  type CatalogItemInput,
  KIND_CATALOG_AUTH,
  buildCatalogAuth,
  buildCatalogItemEvent,
  buildCatalogRevocation,
  buildConfigEvent,
  buildPolicyEvent,
  parseConfig,
} from '@elisym/askr';
import { buildStoreAuthEvent, buildStoreProfileEvent } from '@elisym/commerce';
import type { NostrEvent } from 'nostr-tools';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CatalogKeys } from '../src/components/CatalogKeys';
import { PayCoreSource } from '../src/components/PayCoreSource';
import { ProductsSection } from '../src/components/ProductsSection';
import { RotateCatalogKey } from '../src/components/RotateCatalogKey';
import type { CatalogRotationRequest } from '../src/lib/api';
import { changesOf } from '../src/lib/catalog';
import { CatalogQueue } from '../src/lib/catalog-writer';
import { keptWriters } from '../src/lib/inventory';
import { npubOf, secretKeySigner } from '../src/lib/signer';
import { readOwnerCatalogEvents, readOwnerProducts } from '../src/lib/store-data';
import { EMPTY_FORM, type SignOptions, signStoreEvents } from '../src/lib/store-form';
import {
  catalogAuthExpiry,
  takeOverEntries,
  takeOverItems,
  writerInventory,
} from '../src/lib/take-over';
import type { CatalogRotationView, StoreView } from '../src/lib/types';
import {
  ASSISTANT,
  NOW,
  OWNER,
  OWNER_KEY,
  SERVER_AUTH,
  SERVER_KEY,
  SERVER_KEY_SECRET,
  adminConfig,
  failedSyncOf,
  fakeApi,
  fakeReader,
  listing,
  sessionDeps,
  storeView,
} from './fakes';
import { type Mounted, buttonNamed, byId, click, mount, settle, typeInto } from './mount';

let mounted: Mounted | undefined;
afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
  globalThis.localStorage?.clear();
});

const STORE_SECRET = generateSecretKey();
const STORE = getPublicKey(STORE_SECRET);
const MERCHANT_SECRET = generateSecretKey();
const MERCHANT = getPublicKey(MERCHANT_SECRET);
const SKEW = 15 * 60;

function owned(template: Parameters<typeof finalizeEvent>[0]): NostrEvent {
  return finalizeEvent(template, OWNER_KEY);
}

const STORE_AUTH = owned(
  buildStoreAuthEvent({ storePubkey: STORE, mode: 'self-host', createdAt: NOW - 1000 }),
);
const MERCHANT_AUTH = owned(
  buildCatalogAuth({ key: MERCHANT, mode: 'self-host', createdAt: NOW - 1000 }),
);

function product(d: string, title: string, amount: string): CatalogItemInput {
  return { d, title, price: { amount, currency: 'USD' } };
}

function signedBy(secret: Uint8Array, input: CatalogItemInput, createdAt: number): NostrEvent {
  return finalizeEvent(buildCatalogItemEvent({ ...input, createdAt }), secret);
}

function deletionBy(secret: Uint8Array, d: string, createdAt: number): NostrEvent {
  return finalizeEvent(
    {
      kind: 5,
      created_at: createdAt,
      tags: [['a', `30402:${getPublicKey(secret)}:${d}`]],
      content: '',
    },
    secret,
  );
}

const text = (container: HTMLElement) => container.textContent ?? '';

function eventOf(request: CatalogRotationRequest | undefined): NostrEvent {
  if (request !== undefined && 'event' in request && request.event !== undefined) {
    return request.event;
  }
  throw new Error('no event in the request');
}

function migrateOf(request: CatalogRotationRequest | undefined) {
  if (request?.action !== 'migrate') {
    throw new Error('not a migrate request');
  }
  return request;
}

describe('signing settings needs the authorizations read (D10)', () => {
  const options: SignOptions = {
    form: { ...EMPTY_FORM, name: 'Tea', origins: 'https://tea.example' },
    keys: { assistant: ASSISTANT, serverKey: SERVER_KEY },
    signer: secretKeySigner(OWNER_KEY),
    now: NOW,
    authorityEvents: [],
  };

  it('signs nothing when the authorizations are missing (never fails open)', async () => {
    // A caller from plain JS, or one that lost its read, passes none.
    const missing = { ...options, authorityEvents: undefined } as unknown as SignOptions;
    await expect(signStoreEvents(missing)).rejects.toThrow(/not read yet/u);
  });

  it('refuses a key the owner revoked, and signs once the read shows it never was', async () => {
    const revocation = owned(buildCatalogRevocation(SERVER_KEY, NOW - 5));
    await expect(signStoreEvents({ ...options, authorityEvents: [revocation] })).rejects.toThrow(
      /never authorized again/u,
    );
    const events = await signStoreEvents(options);
    expect(events.map((event) => event.kind)).toEqual([30496, KIND_CATALOG_AUTH]);
  });
});

describe('the owner catalog as the products tab reads it', () => {
  it('shows every writer`s products, marks foreign ones, keeps K`s IDs and pending versions apart', async () => {
    const events = [
      SERVER_AUTH,
      STORE_AUTH,
      listing(product('mug', 'Mug', '12')),
      listing(product('book', 'Book draft', '9'), NOW - 500),
      signedBy(STORE_SECRET, product('book', 'Book', '10'), NOW - 100),
      signedBy(STORE_SECRET, product('mug', 'Mug from PayCore', '13'), NOW + 2 * SKEW),
    ];
    const products = await readOwnerProducts(fakeReader(events), OWNER, SERVER_KEY, NOW);
    expect(products.listings.map((item) => [item.d, item.title]).sort()).toEqual([
      ['book', 'Book'],
      ['mug', 'Mug'],
    ]);
    expect(products.foreign).toEqual(['book']);
    expect(products.authors.get('book')).toBe(STORE);
    // K's own `book` lost to PayCore's: never removed by K's ID, and the connector leaves it.
    expect(products.ids).toEqual(['mug']);
    expect(products.overridden).toEqual(['book']);
    expect(products.pending.get('mug')?.map((entry) => entry.key)).toEqual([STORE]);
  });

  it('a replace never removes a product another writer shows', () => {
    const change = changesOf(
      [product('mug', 'Mug', '1'), product('book', 'Book', '2')],
      [product('cup', 'Cup', '3')],
      ['mug'],
      ['book'],
    );
    expect(change.hide).toEqual(['mug']);
  });
});

async function mountProducts(events: NostrEvent[], api = fakeApi()) {
  const reader = fakeReader(events);
  const queue = new CatalogQueue({
    api,
    reload: async () => undefined,
    readProducts: () => readOwnerProducts(reader, OWNER, SERVER_KEY, NOW),
    pollMs: 1,
  });
  mounted = await mount(
    <ProductsSection
      deps={sessionDeps(api, reader)}
      view={storeView()}
      config={adminConfig()}
      queue={queue}
    />,
  );
  await settle(() => text(mounted?.container ?? document.body).includes('Mug'));
  return { api, container: mounted.container, queue };
}

function rowOf(container: HTMLElement, title: string): HTMLElement | undefined {
  return [...container.querySelectorAll('tbody tr')]
    .filter((row): row is HTMLElement => row instanceof HTMLElement)
    .find((row) => (row.textContent ?? '').includes(title));
}

describe('the products tab on the owner catalog (P4)', () => {
  const events = [
    SERVER_AUTH,
    STORE_AUTH,
    listing(product('mug', 'Mug', '12')),
    signedBy(STORE_SECRET, product('book', 'Book', '10'), NOW - 100),
    signedBy(STORE_SECRET, product('mug', 'Mug from PayCore', '13'), NOW + 2 * SKEW),
  ];

  it('badges a product edited in PayCore, offers no Remove for it, and saves an edit as Askr', async () => {
    const { api, container } = await mountProducts(events);
    const book = rowOf(container, 'Book');
    expect(book?.textContent).toContain('Edited in PayCore');
    expect(book?.querySelector('button[aria-label="Remove Book"]')).toBeNull();
    expect(
      rowOf(container, 'Mug')?.querySelector('button[aria-label="Remove Mug"]'),
    ).not.toBeNull();
    const edit = book?.querySelector('button[aria-label="Edit Book"]');
    if (!(edit instanceof HTMLButtonElement)) {
      throw new Error('no edit');
    }
    await click(edit);
    expect(text(container)).toContain('Saving publishes your edit as Askr');
    await typeInto(byId(container, 'product-title'), 'Book, signed');
    await click(buttonNamed(container, 'Save'));
    await settle(() => vi.mocked(api.catalog).mock.calls.length === 1);
    expect(vi.mocked(api.catalog).mock.calls[0]?.[0].items.map((item) => item.d)).toEqual(['book']);
    await settle(() => text(container).includes('Saved.'));
  });

  it('warns in the editor of a pending foreign version that will replace the edit', async () => {
    const { container } = await mountProducts(events);
    const edit = rowOf(container, 'Mug')?.querySelector('button[aria-label="Edit Mug"]');
    if (!(edit instanceof HTMLButtonElement)) {
      throw new Error('no edit');
    }
    await click(edit);
    expect(text(container)).toContain(`A pending version by ${npubOf(STORE)}`);
    expect(text(container)).toContain('will replace this.');
  });
});

describe('a connector source', () => {
  it('names the products edited in PayCore that the connector no longer updates (D6)', async () => {
    const reader = fakeReader([
      SERVER_AUTH,
      STORE_AUTH,
      listing(product('kettle', 'Kettle', '20'), NOW - 500),
      signedBy(STORE_SECRET, product('kettle', 'Kettle (PayCore)', '25'), NOW - 100),
      listing(product('pot', 'Pot', '5')),
    ]);
    mounted = await mount(
      <ProductsSection
        deps={sessionDeps(fakeApi(), reader)}
        view={storeView()}
        config={adminConfig({ source: { kind: 'connector', platform: 'shopify' } })}
      />,
    );
    const { container } = mounted;
    await settle(() => text(container).includes('the connector no longer updates it'));
    expect(text(container)).toContain('Kettle (PayCore)');
    expect(text(container)).not.toContain('Pot.');
  });
});

describe('take-over before a revoke (D5)', () => {
  const tea = product('tea', 'Tea', '4');
  const oolong = product('oolong', 'Oolong', '8');
  const matcha = product('matcha', 'Matcha', '15');
  const sencha = product('sencha', 'Sencha', '6');
  const events = [
    SERVER_AUTH,
    STORE_AUTH,
    MERCHANT_AUTH,
    // Only the merchant key has tea.
    signedBy(MERCHANT_SECRET, tea, NOW - 50),
    // Oolong: PayCore's, then the merchant's newer version.
    signedBy(STORE_SECRET, oolong, NOW - 200),
    signedBy(MERCHANT_SECRET, { ...oolong, price: { amount: '99', currency: 'USD' } }, NOW - 40),
    // Matcha: hidden by the merchant key.
    signedBy(MERCHANT_SECRET, { ...matcha, visibility: 'hidden' }, NOW - 30),
    // Sencha: PayCore's, removed by the merchant key's tombstone over its own earlier version.
    signedBy(STORE_SECRET, sencha, NOW - 300),
    signedBy(MERCHANT_SECRET, sencha, NOW - 250),
    deletionBy(MERCHANT_SECRET, 'sencha', NOW - 20),
  ];
  const writers = new Set([SERVER_KEY, STORE, MERCHANT]);

  it('lists every product whose word is the departing key`s, with what it falls back to', () => {
    const entries = takeOverEntries(events, writers, MERCHANT, NOW);
    expect(entries.map((entry) => entry.d)).toEqual(['matcha', 'oolong', 'sencha', 'tea']);
    const byD = new Map(entries.map((entry) => [entry.d, entry]));
    expect(byD.get('oolong')?.departing.price.amount).toBe('99');
    expect(byD.get('oolong')?.fallback).toMatchObject({ author: STORE, price: { amount: '8' } });
    expect(byD.get('tea')?.fallback).toBeUndefined();
    expect(byD.get('sencha')?.departing.visibility).toBe('deleted');
    expect(byD.get('matcha')?.departing.visibility).toBe('hidden');
  });

  it('Retire re-signs each as it stands; Compromised signs nothing unless the owner picks', () => {
    const entries = takeOverEntries(events, writers, MERCHANT, NOW);
    const retired = takeOverItems(entries, new Map(), 'retire');
    expect(
      retired.map((item) => [item.d, item.visibility ?? 'on-sale', item.price.amount]),
    ).toEqual([
      ['matcha', 'hidden', '15'],
      ['oolong', 'on-sale', '99'],
      ['sencha', 'hidden', '6'],
      ['tea', 'on-sale', '4'],
    ]);
    expect(takeOverItems(entries, new Map(), 'compromised')).toEqual([]);
    const picked = takeOverItems(
      entries,
      new Map([
        ['tea', 'keep'],
        ['oolong', 'drop'],
        // Nothing to drop to: tea's fallback is no version at all.
        ['matcha', 'drop'],
      ] as const),
      'compromised',
    );
    expect(picked.map((item) => [item.d, item.visibility ?? 'on-sale'])).toEqual([
      ['oolong', 'hidden'],
      ['tea', 'on-sale'],
    ]);
  });

  async function mountKeys(api = fakeApi(), extra: NostrEvent[] = []) {
    mounted = await mount(
      <CatalogKeys
        deps={sessionDeps(api, fakeReader([...events, ...extra]))}
        view={storeView()}
        config={adminConfig()}
      />,
    );
    const { container } = mounted;
    await settle(() => text(container).includes(npubOf(MERCHANT)));
    return container;
  }

  it('Retire: the products go out as Askr first, the revocation only after they reached the relay', async () => {
    const api = fakeApi();
    const container = await mountKeys(api);
    await click(buttonNamed(container, 'Revoke'));
    expect(text(container)).toContain('Oolong');
    await click(buttonNamed(container, 'Take over and revoke'));
    await settle(() => vi.mocked(api.storeEvents).mock.calls.length === 1);
    const [change] = vi.mocked(api.catalog).mock.calls[0] ?? [];
    expect(change?.items.map((item) => item.d).sort()).toEqual([
      'matcha',
      'oolong',
      'sencha',
      'tea',
    ]);
    const catalogOrder = vi.mocked(api.catalog).mock.invocationCallOrder[0] ?? 0;
    const storeOrder = vi.mocked(api.storeEvents).mock.invocationCallOrder[0] ?? 0;
    expect(catalogOrder).toBeLessThan(storeOrder);
    const [revocation] = vi.mocked(api.storeEvents).mock.calls[0]?.[0] ?? [];
    expect(revocation?.tags).toContainEqual(['d', MERCHANT]);
    expect(revocation?.tags).toContainEqual(['mode', 'revoked']);
  });

  it('a take-over that did not finish revokes nothing', async () => {
    const api = fakeApi({
      catalog: vi.fn(async () => ({
        diff: { created: [], updated: [], hidden: [], unchanged: [] },
        started: true,
        syncId: 'sync-broken',
      })),
      store: vi.fn(async () =>
        storeView({ catalogSync: failedSyncOf('relay refused', 'sync-broken') }),
      ),
    });
    const container = await mountKeys(api);
    await click(buttonNamed(container, 'Revoke'));
    await click(buttonNamed(container, 'Take over and revoke'));
    await settle(() => text(container).includes('Nothing was revoked'));
    expect(api.storeEvents).not.toHaveBeenCalled();
  });

  it('Compromised: nothing signed for the products by default, the revocation at once', async () => {
    const api = fakeApi();
    const container = await mountKeys(api);
    await click(buttonNamed(container, 'Revoke'));
    await click(buttonNamed(container, 'Compromised'));
    await click(buttonNamed(container, 'Revoke this key'));
    await settle(() => vi.mocked(api.storeEvents).mock.calls.length === 1);
    expect(api.catalog).not.toHaveBeenCalled();
  });

  it('the rollout inventory asks to keep or revoke each key with products, and remembers a keep', async () => {
    const container = await mountKeys();
    // PayCore's store and the merchant key both have products; the server key is Askr's own.
    expect(text(container)).toContain('2 keys write your catalog and are not reviewed yet');
    const keeps = [...container.querySelectorAll('button')].filter(
      (button) => button.textContent === 'Keep',
    );
    expect(keeps).toHaveLength(2);
    for (const keep of keeps) {
      await click(keep);
    }
    expect(text(container)).not.toContain('not reviewed yet');
    expect(keptWriters(OWNER)).toEqual(new Set([STORE, MERCHANT]));
    const read = await readOwnerCatalogEvents(fakeReader(events), OWNER, NOW);
    if (!read.ok) {
      throw new Error('too many writers');
    }
    const inventory = writerInventory(read.events, OWNER, read.writers, NOW);
    expect(inventory.find((entry) => entry.key === MERCHANT)).toMatchObject({
      catalogKey: true,
      storeKey: false,
      listed: 2,
      versions: 4,
    });
    expect(inventory.find((entry) => entry.key === STORE)).toMatchObject({
      storeKey: true,
      listed: 0,
      versions: 2,
    });
  });

  it('says the D2 price authority and warns before a catalog key expires', async () => {
    const expiring = owned(
      buildCatalogAuth({
        key: MERCHANT,
        mode: 'self-host',
        createdAt: NOW - 10,
        expiresAt: NOW + 3 * 24 * 60 * 60,
      }),
    );
    const container = await mountKeys(fakeApi(), [expiring]);
    expect(text(container)).toContain('Every key here sets the prices PayCore charges');
    expect(text(container)).toContain('Its authorization expires on');
    expect(catalogAuthExpiry([expiring], OWNER, MERCHANT)).toBe(NOW + 3 * 24 * 60 * 60);
  });
});

describe('the catalog key rotation in the admin (D5)', () => {
  const NEXT_SECRET = generateSecretKey();
  const NEXT = getPublicKey(NEXT_SECRET);
  const configEvent = owned(
    buildConfigEvent(
      {
        assistant: ASSISTANT,
        origins: ['https://tea.example'],
        name: 'Tea',
        language: 'en',
        currency: 'USD',
        source: { kind: 'admin' },
        catalogKey: SERVER_KEY,
        private: { voice: '', instructions: 'Be kind.', notes: '' },
        createdAt: NOW - 100,
      },
      OWNER_KEY,
    ),
  );
  const config = parseConfig(configEvent);
  const policy = listingPolicy();

  function listingPolicy(): NostrEvent {
    return finalizeEvent(
      buildPolicyEvent({
        slug: 'returns',
        title: 'Returns',
        body: '30 days.',
        createdAt: NOW - 60,
      }),
      // The server key's policy.
      SERVER_KEY_SECRET,
    );
  }

  function rotationView(rotation: CatalogRotationView): StoreView {
    return storeView({ catalogRotation: rotation });
  }

  async function mountRotate(rotation: CatalogRotationView, events: NostrEvent[], api = fakeApi()) {
    const deps = sessionDeps(api, fakeReader(events));
    mounted = await mount(
      <RotateCatalogKey
        deps={deps}
        view={rotationView(rotation)}
        config={config}
        onChanged={async () => undefined}
        pollMs={1}
      />,
    );
    return { container: mounted.container, api, deps };
  }

  const requests = (api: ReturnType<typeof fakeApi>) =>
    vi.mocked(api.rotateCatalogKey).mock.calls.map(([request]) => request);

  it('starts a rotation, or revokes the server key as compromised at once', async () => {
    const idle = { next: null, from: null, step: 0, compromised: false };
    const { container, api } = await mountRotate(idle, [SERVER_AUTH]);
    await click(buttonNamed(container, 'Rotate catalog key'));
    await settle(() => requests(api).length === 1);
    expect(requests(api)[0]).toEqual({ action: 'begin' });
    await click(buttonNamed(container, 'Revoke as compromised...'));
    await click(buttonNamed(container, 'Revoke as compromised'));
    await settle(() => requests(api).length === 2);
    const begun = requests(api)[1];
    const begunEvent = eventOf(begun);
    expect(begun?.action === 'begin' && begun.compromised).toBe(true);
    expect(begunEvent.tags).toContainEqual(['d', SERVER_KEY]);
    expect(begunEvent.tags).toContainEqual(['mode', 'revoked']);
  });

  it('runs each step: authorize K, re-sign after the review, settings, swap, revoke K', async () => {
    const events = [SERVER_AUTH, configEvent, listing(product('mug', 'Mug', '12')), policy];
    const api = fakeApi({
      store: vi.fn(async () =>
        rotationView({ next: NEXT, from: SERVER_KEY, step: 2, compromised: false }),
      ),
    });
    const step = (value: number) => ({
      next: NEXT,
      from: SERVER_KEY,
      step: value,
      compromised: false,
    });
    const { container } = await mountRotate(step(0), events, api);
    await click(buttonNamed(container, 'Continue'));
    await settle(() => requests(api).length === 1);
    const authorize = requests(api)[0];
    const authorizeEvent = eventOf(authorize);
    expect(authorize.action).toBe('authorize');
    expect(authorizeEvent.tags).toContainEqual(['d', NEXT]);
    expect(authorizeEvent.tags).toContainEqual(['mode', 'hosted']);
    expect(authorizeEvent.pubkey).toBe(OWNER);
    // Step 1 done: the review, with the policies ticked (not compromised).
    await mounted?.rerender(
      <RotateCatalogKey
        deps={sessionDeps(api, fakeReader(events))}
        view={rotationView(step(1))}
        config={config}
        onChanged={async () => undefined}
        pollMs={1}
      />,
    );
    // The review was read right after step 1.
    await settle(() => text(container).includes('Keep Returns'));
    await click(buttonNamed(container, 'Sign and continue'));
    await settle(() => requests(api).length === 2);
    const migrate = migrateOf(requests(api)[1]);
    expect(migrate.items.map((item) => item.d)).toEqual(['mug']);
    expect(migrate.policies.map((entry) => entry.slug)).toEqual(['returns']);
    for (const [index, next] of [
      [2, 'config'],
      [3, 'swap'],
      [4, 'revoke'],
    ] as const) {
      await mounted?.rerender(
        <RotateCatalogKey
          deps={sessionDeps(api, fakeReader(events))}
          view={rotationView(step(index))}
          config={config}
          onChanged={async () => undefined}
          pollMs={1}
        />,
      );
      await click(buttonNamed(container, 'Continue'));
      await settle(() => requests(api).length === index + 1);
      expect(requests(api)[index]?.action).toBe(next);
    }
    const signed = requests(api)[2];
    const signedEvent = eventOf(signed);
    const named = parseConfig(signedEvent);
    expect(named?.catalogKey).toBe(NEXT);
    expect(named?.policyKey).toBe(NEXT);
    const revoked = requests(api)[4];
    const revokedEvent = eventOf(revoked);
    expect(revokedEvent.tags).toContainEqual(['d', SERVER_KEY]);
  });

  it('signs a PayCore store`s settings with its policies moved to the new key (step 3)', async () => {
    const payCoreConfig = owned(
      buildConfigEvent(
        {
          assistant: ASSISTANT,
          origins: ['https://tea.example'],
          name: 'Tea',
          language: 'en',
          currency: 'USD',
          source: { kind: 'catalog' },
          catalogKey: STORE,
          policyKey: SERVER_KEY,
          private: { voice: '', instructions: '', notes: '' },
          createdAt: NOW - 100,
        },
        OWNER_KEY,
      ),
    );
    const api = fakeApi();
    mounted = await mount(
      <RotateCatalogKey
        deps={sessionDeps(api, fakeReader([SERVER_AUTH, STORE_AUTH, payCoreConfig]))}
        view={rotationView({ next: NEXT, from: SERVER_KEY, step: 2, compromised: false })}
        config={parseConfig(payCoreConfig)}
        onChanged={async () => undefined}
        pollMs={1}
      />,
    );
    await click(buttonNamed(mounted.container, 'Continue'));
    await settle(() => requests(api).length === 1);
    const named = parseConfig(eventOf(requests(api)[0]));
    // The products stay the PayCore store's (old pinned widgets filter on it, D9).
    expect(named?.catalogKey).toBe(STORE);
    expect(named?.policyKey).toBe(NEXT);
  });

  it('after a compromised revoke the review keeps nothing of the old key unless confirmed', async () => {
    const store = signedBy(STORE_SECRET, product('mug', 'Mug (PayCore)', '10'), NOW - 500);
    const events = [
      STORE_AUTH,
      owned(buildCatalogRevocation(SERVER_KEY, NOW - 5)),
      configEvent,
      listing(product('mug', 'Mug stolen price', '1')),
      store,
      policy,
    ];
    const api = fakeApi({
      store: vi.fn(async () =>
        rotationView({ next: NEXT, from: SERVER_KEY, step: 2, compromised: true }),
      ),
    });
    const { container } = await mountRotate(
      { next: NEXT, from: SERVER_KEY, step: 1, compromised: true },
      events,
      api,
    );
    expect(text(container)).toContain('no Askr writer');
    await click(buttonNamed(container, 'Continue'));
    await settle(() => text(container).includes('Keep Returns'));
    expect(text(container)).toContain('Mug stolen price');
    await click(buttonNamed(container, 'Sign and continue'));
    await settle(() => requests(api).length === 1);
    const migrate = migrateOf(requests(api)[0]);
    expect(migrate.items).toEqual([]);
    expect(migrate.policies).toEqual([]);
  });

  it('never authorizes a new key the owner already revoked (D10)', async () => {
    const { container, api } = await mountRotate(
      { next: NEXT, from: SERVER_KEY, step: 0, compromised: false },
      [SERVER_AUTH, owned(buildCatalogRevocation(NEXT, NOW - 5))],
    );
    await click(buttonNamed(container, 'Continue'));
    await settle(() => text(container).includes('never authorized again'));
    expect(api.rotateCatalogKey).not.toHaveBeenCalled();
  });

  it('stops a rotation before the swap by revoking the new key', async () => {
    const { container, api } = await mountRotate(
      { next: NEXT, from: SERVER_KEY, step: 1, compromised: false },
      [SERVER_AUTH],
    );
    await click(buttonNamed(container, 'Stop and revoke the new key'));
    await settle(() => requests(api).length === 1);
    const abort = requests(api)[0];
    const abortEvent = eventOf(abort);
    expect(abort.action).toBe('abort');
    expect(abortEvent.tags).toContainEqual(['d', NEXT]);
    expect(abortEvent.tags).toContainEqual(['mode', 'revoked']);
  });
});

describe('sell through PayCore', () => {
  it('names the selling store and whether it sells the whole catalog', async () => {
    const profile = finalizeEvent(
      buildStoreProfileEvent({
        name: 'Course Shop',
        ownerPubkey: OWNER,
        catalog: true,
        createdAt: NOW - 50,
      }),
      STORE_SECRET,
    );
    const form = {
      ...EMPTY_FORM,
      source: 'paycore' as const,
      payCore: { key: STORE, active: true, mode: 'self-host' as const },
    };
    const stores = [
      { key: STORE, active: true, mode: 'self-host' as const, newestAt: NOW - 1000, catalog: true },
    ];
    mounted = await mount(
      <PayCoreSource
        form={form}
        onChange={() => undefined}
        choices={{ state: 'read', stores, events: [STORE_AUTH, profile], owner: OWNER }}
        now={NOW}
      />,
    );
    expect(text(mounted.container)).toContain('Sell through PayCore');
    expect(text(mounted.container)).toContain('This store sells your whole catalog');
    await mounted.rerender(
      <PayCoreSource
        form={form}
        onChange={() => undefined}
        choices={{
          state: 'read',
          stores: [{ ...stores[0], key: STORE, catalog: false }],
          events: [STORE_AUTH],
          owner: OWNER,
        }}
        now={NOW}
      />,
    );
    expect(text(mounted.container)).toContain('does not sell your Askr catalog yet');
  });
});
