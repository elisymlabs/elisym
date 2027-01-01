import { getBase58Decoder } from '@solana/kit';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CSV_OVER_OTHER_KEYS } from '../../src/hosted/components/CsvImport';
import { OrdersTab } from '../../src/hosted/components/OrdersTab';
import { NO_DRAFT_NOTE } from '../../src/hosted/components/ProductItem';
import { CURRENT_UNREADABLE, ProductsTab } from '../../src/hosted/components/ProductsTab';
import { DISMISS_EXPLAINED, REFUNDED_TEXTS } from '../../src/hosted/components/RefundableItem';
import { REFUNDABLE_EXPLAINED } from '../../src/hosted/components/RefundableSection';
import { REVIEW_EXPLAINED } from '../../src/hosted/components/SuspendReview';
import { NO_REMOVAL_MODE, SuspendStore } from '../../src/hosted/components/SuspendStore';
import { alertMessage, requestFailureMessage } from '../../src/hosted/lib/errors';
import {
  EDITED_ELSEWHERE,
  KEPT_FIELDS,
  LOAD_CURRENT,
  PRICE_AUTHORITY,
  basedOnFor,
  catalogRows,
  pendingText,
  recordFromEffective,
  staleText,
} from '../../src/hosted/lib/owner-catalog';
import type { StoreApi } from '../../src/hosted/lib/store-session';
import type {
  CatalogEntry,
  CatalogView,
  HandInput,
  Meta,
  ProductInput,
  ProductRecord,
  RefundableView,
} from '../../src/hosted/lib/types';
import { type Mounted, buttonNamed, click, inputById, mount, settle } from '../mount';
import { storeView } from './fakes';
import { NOW, SOLANA_USDC, TEST_META, fakeSession, storeConfig } from './store-fakes';

let mounted: Mounted | undefined;
afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
  vi.restoreAllMocks();
});

const ASKR = 'a'.repeat(64);
const OWN_ID = '1'.repeat(64);
const OLD_ID = '2'.repeat(64);
const ASKR_ID = '3'.repeat(64);
const META_CATALOG: Meta = { ...TEST_META, catalog: true, storeRemovalModes: ['compromised'] };

function text(container: HTMLElement): string {
  return container.textContent ?? '';
}

async function type(element: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const TEA: ProductRecord = {
  d: 'tea',
  title: 'Green tea',
  description: 'Leaves',
  priceUsd: '49',
  onSale: true,
  basedOn: OLD_ID,
  updatedAt: NOW,
};
const MUG: ProductRecord = {
  d: 'mug',
  title: 'Mug',
  description: '',
  priceUsd: '12',
  onSale: true,
  updatedAt: NOW,
};

/** Askr's newer version of `tea`: images, topics and an attribute PayCore does not edit. */
const TEA_BY_ASKR: CatalogEntry = {
  d: 'tea',
  id: ASKR_ID,
  author: ASKR,
  createdAt: NOW - 10,
  own: false,
  status: 'listed',
  title: 'Green tea (Askr)',
  description: 'Leaves, from Askr',
  price: { amount: '55', currency: 'USD' },
  visibility: 'on-sale',
  payable: true,
  readOnly: {
    images: ['https://img.example/tea.png'],
    topics: ['tea'],
    links: [],
    attrs: [{ name: 'origin', value: 'Uji' }],
    options: 0,
    variants: 0,
    priceFrom: false,
  },
};
const MUG_OWN: CatalogEntry = {
  d: 'mug',
  id: OWN_ID,
  author: 'f'.repeat(64),
  createdAt: NOW - 100,
  own: true,
  status: 'listed',
  title: 'Mug',
  description: '',
  price: { amount: '12', currency: 'USD' },
  visibility: 'on-sale',
  payable: true,
};
const HAT_BY_ASKR: CatalogEntry = {
  ...TEA_BY_ASKR,
  d: 'hat',
  id: '4'.repeat(64),
  title: 'Hat',
  price: { amount: '9', currency: 'USD' },
};

function catalog(entries: CatalogEntry[], pending: CatalogView['pending'] = []): CatalogView {
  return { enabled: true, source: 'relays', entries, pending };
}

async function openProducts(
  products: ProductRecord[],
  view: CatalogView,
  overrides: Partial<StoreApi> = {},
) {
  const stored = new Map(products.map((product) => [product.d, product]));
  const puts: { d: string; input: ProductInput }[] = [];
  const fake = fakeSession({
    products: async () => ({ products: [...stored.values()], catalog: view }),
    product: async (d) => ({
      product: stored.get(d) ?? null,
      catalog: {
        enabled: true,
        source: 'relays',
        effective: view.entries.find((entry) => entry.d === d) ?? null,
        pending: (view.pending ?? []).filter((version) => version.d === d),
      },
    }),
    putProduct: async (d, input) => {
      puts.push({ d, input });
      const product = { ...input, d, onSale: input.onSale ?? true, updatedAt: NOW };
      stored.set(d, product);
      return { product, requestId: null };
    },
    ...overrides,
  });
  fake.session.meta = META_CATALOG;
  mounted = await mount(
    <ProductsTab
      session={fake.session}
      view={storeView({ status: 'active', maxProducts: 5, config: storeConfig() })}
      onChanged={vi.fn()}
    />,
  );
  await settle(() => !text(mounted?.container ?? document.body).includes('Loading'));
  return { container: mounted.container, puts };
}

function item(container: HTMLElement, d: string): HTMLElement {
  const found = [...container.querySelectorAll('#product-list li')].find((entry) =>
    entry.textContent?.includes(`${d} -`),
  );
  if (!(found instanceof HTMLElement)) {
    throw new Error(`no item ${d}`);
  }
  return found;
}

describe('the products tab over the owner catalog (P4)', () => {
  it("shows another key's product with its badge, the price authority notice, and the on-sale count of the catalog", async () => {
    const { container } = await openProducts([MUG], catalog([MUG_OWN, HAT_BY_ASKR]));
    expect(text(container)).toContain(PRICE_AUTHORITY);
    expect(text(container)).toContain('On sale: 2 of the 5 your plan allows.');
    const hat = item(container, 'hat');
    expect(hat.textContent).toContain(EDITED_ELSEWHERE);
    expect(hat.textContent).toContain('hat - $9 - on sale');
    expect(hat.textContent).toContain(NO_DRAFT_NOTE);
    expect(item(container, 'mug').textContent).not.toContain(EDITED_ELSEWHERE);
    // Another key's product has no PayCore copy to delete.
    expect([...hat.querySelectorAll('button')].map((button) => button.textContent)).toEqual([
      'Edit',
    ]);
  });

  it('says a copy older than another key is not published, loads the current version and saves from it', async () => {
    const { container, puts } = await openProducts([TEA], catalog([TEA_BY_ASKR]));
    const tea = item(container, 'tea');
    expect(tea.textContent).toContain(staleText('tea', ASKR));
    expect(tea.textContent).toContain('Green tea (Askr)');
    await click(buttonNamed(tea, LOAD_CURRENT));
    await settle(() => inputById(container, 'product-title').value === 'Green tea (Askr)');
    expect(inputById(container, 'product-price').value).toBe('55');
    // The fields PayCore does not edit are shown, and kept.
    expect(text(container)).toContain(KEPT_FIELDS);
    expect(container.querySelector('#product-read-only')?.textContent).toContain('origin');
    expect(container.querySelector('#product-read-only')?.textContent).toContain('1 image');
    await type(inputById(container, 'product-price'), '60');
    await click(buttonNamed(container, 'Save product'));
    await settle(() => puts.length === 1);
    expect(puts[0]).toEqual({
      d: 'tea',
      input: expect.objectContaining({ priceUsd: '60', basedOn: ASKR_ID }),
    });
  });

  it('keeps an old copy based on its own version when edited without loading, so setup keeps refusing it', async () => {
    const { container, puts } = await openProducts([TEA], catalog([TEA_BY_ASKR]));
    await click(buttonNamed(item(container, 'tea'), 'Edit'));
    expect(text(container)).toContain(staleText('tea', ASKR));
    await click(buttonNamed(container, 'Save product'));
    await settle(() => puts.length === 1);
    expect(puts[0]?.input.basedOn).toBe(OLD_ID);
  });

  it("edits another key's product from its version, and the store's own from its effective version", async () => {
    const { container, puts } = await openProducts([MUG], catalog([MUG_OWN, HAT_BY_ASKR]));
    await click(buttonNamed(item(container, 'hat'), 'Edit'));
    await settle(() => inputById(container, 'product-title').value === 'Hat');
    await click(buttonNamed(container, 'Save product'));
    await settle(() => puts.length === 1);
    expect(puts[0]).toMatchObject({ d: 'hat', input: { priceUsd: '9', basedOn: HAT_BY_ASKR.id } });
    await settle(() => container.querySelector('#product-title') === null);
    await click(buttonNamed(item(container, 'mug'), 'Edit'));
    await click(buttonNamed(container, 'Save product'));
    await settle(() => puts.length === 2);
    expect(puts[1]?.input.basedOn).toBe(OWN_ID);
  });

  it('warns of a version another key dated ahead, in the list and the editor', async () => {
    const pending = [{ d: 'mug', author: ASKR, createdAt: NOW + 7200 }];
    const { container } = await openProducts([MUG], catalog([MUG_OWN], pending));
    const warning = pendingText(pending[0] ?? { d: '', author: '', createdAt: 0 });
    expect(warning).toContain('will replace this');
    expect(item(container, 'mug').textContent).toContain(warning);
    await click(buttonNamed(item(container, 'mug'), 'Edit'));
    expect(container.querySelector('#product-title')?.closest('div')?.textContent).toContain(
      warning,
    );
  });

  it('sends each CSV line with its row base, and warns of lines over another key', async () => {
    const { container, puts } = await openProducts([TEA, MUG], catalog([TEA_BY_ASKR, MUG_OWN]));
    const csv = 'd,title,priceUsd\ntea,Tea,50\nmug,Mug,13\nhat,Hat,8\n';
    const input = inputById(container, 'csv-file');
    await act(async () => {
      Object.defineProperty(input, 'files', {
        value: [new File([csv], 'products.csv', { type: 'text/csv' })],
        configurable: true,
      });
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await settle(() => text(container).includes('ready'));
    expect(text(container)).toContain(CSV_OVER_OTHER_KEYS(1));
    await click(buttonNamed(container, 'Import products'));
    await settle(() => puts.length === 3);
    expect(puts.map((put) => [put.d, put.input.basedOn])).toEqual([
      ['tea', OLD_ID],
      ['mug', OWN_ID],
      ['hat', undefined],
    ]);
  });
});

describe('loading the current version from the watcher cache', () => {
  it('refuses to load a version whose fields the server could not read from the relays', async () => {
    const cached: CatalogEntry = {
      d: 'tea',
      id: ASKR_ID,
      author: ASKR,
      createdAt: NOW,
      own: false,
    };
    const { container } = await openProducts([TEA], {
      enabled: true,
      source: 'watcher',
      entries: [cached],
    });
    await click(buttonNamed(item(container, 'tea'), LOAD_CURRENT));
    await settle(() => text(container).includes(CURRENT_UNREADABLE));
    expect(container.querySelector('#product-title')).toBeNull();
  });
});

describe('the owner catalog rows', () => {
  it('bases an edit on the effective version unless the draft is older than another key', () => {
    const rows = catalogRows([TEA, MUG], catalog([TEA_BY_ASKR, MUG_OWN, HAT_BY_ASKR]));
    expect(rows.map((row) => [row.d, row.foreign, row.stale, basedOnFor(row)])).toEqual([
      ['tea', true, true, OLD_ID],
      ['mug', false, false, OWN_ID],
      ['hat', true, false, undefined],
    ]);
    // Adopted: the draft is based on the current version, so it is no longer stale.
    const adopted = catalogRows([{ ...TEA, basedOn: ASKR_ID }], catalog([TEA_BY_ASKR]));
    expect(adopted[0]?.stale).toBe(false);
    expect(basedOnFor(adopted[0])).toBe(ASKR_ID);
    // An older server: no catalog, the drafts as they are.
    expect(catalogRows([MUG], undefined)).toEqual([
      expect.objectContaining({ d: 'mug', foreign: false, stale: false, onSale: true }),
    ]);
  });

  it('loads a removed version off sale, with the draft texts, based on the removal', () => {
    const removed: CatalogEntry = {
      d: 'tea',
      id: ASKR_ID,
      author: ASKR,
      createdAt: NOW,
      own: false,
      status: 'removed',
      removal: 'deleted',
    };
    expect(recordFromEffective(removed, TEA)).toMatchObject({
      d: 'tea',
      title: 'Green tea',
      priceUsd: '49',
      onSale: false,
      basedOn: ASKR_ID,
    });
  });
});

const BUYER = 'b'.repeat(64);
const ORDER_ID = 'b3a7c2d4-0000-4000-8000-00000000c001';
const PAYMENT_TX = getBase58Decoder().decode(new Uint8Array(64).fill(7));
const REFUND_TX = getBase58Decoder().decode(new Uint8Array(64).fill(9));
const REFUNDABLE: RefundableView = {
  key: `${BUYER}:${ORDER_ID}`,
  buyerPubkey: BUYER,
  orderId: ORDER_ID,
  product: `30402:${'f'.repeat(64)}:tea`,
  reference: 'Ref123',
  createdAt: NOW - 600,
  payments: [{ tx: PAYMENT_TX, caip19: SOLANA_USDC, at: NOW - 300 }],
};

async function openOrders(answers: HandInput[], refundable: RefundableView[] = [REFUNDABLE]) {
  let listed = refundable;
  const fake = fakeSession({
    orders: async () => ({
      orders: [],
      answeredByHand: {},
      unresolvedPayments: [],
      refundable: listed,
    }),
    handAnswer: async (_key, input) => {
      answers.push(input);
      listed = [];
      return {
        request: {
          id: 'r1',
          kind: 'hand_answer',
          state: 'applied',
          result: { done: true },
          createdAt: NOW,
          appliedAt: NOW,
        },
      };
    },
  });
  mounted = await mount(
    <OrdersTab
      session={fake.session}
      view={storeView({ status: 'active', config: storeConfig() })}
      onChanged={vi.fn()}
    />,
  );
  await settle(() => !text(mounted?.container ?? document.body).includes('Reading'));
  return mounted.container;
}

describe('payments to refund (D11)', () => {
  it('lists each payment that matched no terms: order, product, reference and transaction', async () => {
    const container = await openOrders([]);
    expect(text(container)).toContain(REFUNDABLE_EXPLAINED);
    const listed = container.querySelector('#refundable-list')?.textContent ?? '';
    expect(listed).toContain(ORDER_ID);
    expect(listed).toContain('Ref123');
    expect(listed).toContain(REFUNDABLE.product);
    expect(container.querySelector(`[title="${PAYMENT_TX}"]`)).not.toBeNull();
  });

  it('records the refund sent, in subunits of the payment coin', async () => {
    const answers: HandInput[] = [];
    const container = await openOrders(answers);
    const id = `refundable-${REFUNDABLE.key.replace(/[^A-Za-z0-9_-]/g, '_')}`;
    await type(inputById(container, `${id}-tx`), REFUND_TX);
    await type(inputById(container, `${id}-amount`), '2.5');
    await click(buttonNamed(container, 'Record the refund'));
    await settle(() => answers.length === 1);
    expect(answers).toEqual([
      { kind: 'refunded', tx: REFUND_TX, amount: '2500000', asset: SOLANA_USDC },
    ]);
    expect(REFUNDED_TEXTS.done).toContain('Recorded');
    await settle(() => container.querySelector('#refundable-list') === null);
  });

  it('dismisses one only once confirmed', async () => {
    const answers: HandInput[] = [];
    const container = await openOrders(answers);
    await click(buttonNamed(container, 'Dismiss'));
    expect(text(container)).toContain(DISMISS_EXPLAINED);
    expect(answers).toEqual([]);
    await click(buttonNamed(container, 'Confirm dismiss'));
    await settle(() => answers.length === 1);
    expect(answers).toEqual([{ kind: 'dismiss' }]);
  });

  it('shows nothing when there is nothing to refund, or the server is older', async () => {
    const container = await openOrders([], []);
    expect(container.querySelector('#refundable-heading')).toBeNull();
    expect(requestFailureMessage({ code: 'no_unmatched' })).toContain('refunded or dismissed');
  });
});

describe('the D2 alert and the store removal (D5)', () => {
  it('says a foreign reprice where alerts show', () => {
    expect(alertMessage('foreign_reprice')).toContain('sets the prices buyers pay');
  });

  it('reviews each product before a suspension when the store sells the owner catalog', async () => {
    const fake = fakeSession({
      products: async () => ({ products: [MUG], catalog: catalog([MUG_OWN, HAT_BY_ASKR]) }),
    });
    fake.session.meta = META_CATALOG;
    mounted = await mount(
      <SuspendStore
        session={fake.session}
        view={storeView({ status: 'active', config: storeConfig() })}
        onChanged={vi.fn()}
      />,
    );
    const { container } = mounted;
    await settle(() => container.querySelector('#suspend-review-own') !== null);
    expect(text(container)).toContain(REVIEW_EXPLAINED);
    expect(container.querySelector('#suspend-review-own')?.textContent).toBe('mug');
    expect(container.querySelector('#suspend-review-others')?.textContent).toBe('hat');
    expect(buttonNamed(container, 'Suspend store')).toBeDefined();
  });

  it('offers no removal a server names no known mode for', async () => {
    const fake = fakeSession();
    fake.session.meta = { ...META_CATALOG, storeRemovalModes: ['retire'] };
    mounted = await mount(
      <SuspendStore
        session={fake.session}
        view={storeView({ status: 'active', config: storeConfig() })}
        onChanged={vi.fn()}
      />,
    );
    expect(text(mounted.container)).toContain(NO_REMOVAL_MODE);
    expect(mounted.container.querySelector('#suspend-confirm')).toBeNull();
  });
});
