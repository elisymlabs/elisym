// @vitest-environment happy-dom
import type { CatalogItemInput, FieldDefinition, StoreConfig } from '@elisym/askr';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ImageUpload } from '../src/components/ImageUpload';
import { ProductList } from '../src/components/ProductList';
import { ProductsSection } from '../src/components/ProductsSection';
import { ApiError } from '../src/lib/api';
import { CatalogQueue } from '../src/lib/catalog-writer';
import type { AdminClient } from '../src/lib/deps';
import { errorMessage } from '../src/lib/errors';
import { readCatalog } from '../src/lib/store-data';
import type { ImportView, SchemaView, StorefrontApi } from '../src/lib/storefront';
import {
  NOW,
  OWNER,
  SERVER_KEY,
  adminConfig,
  fakeApi,
  fakeReader,
  listing,
  sessionDeps,
  storeView,
} from './fakes';
import { type Mounted, buttonNamed, chooseOption, click, mount, settle } from './mount';

let mounted: Mounted | undefined;
const queues: CatalogQueue[] = [];
afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
  for (const queue of queues.splice(0)) {
    queue.dispose();
  }
  sessionStorage.clear();
});

const ALLERGENS: FieldDefinition = {
  name: 'allergens',
  label: 'Allergens',
  type: 'multi-enum',
  values: [
    { id: 'milk', label: 'Milk', aliases: [] },
    { id: 'nuts', label: 'Nuts', aliases: [] },
  ],
  retired: [],
  facet: false,
  onCard: true,
  strict: true,
};

const SCHEMA: SchemaView = {
  schema: { fields: [ALLERGENS] },
  hash: 'h1',
  stickyStrictNames: ['allergens'],
  undefinedStrict: [],
};

/** Strict values first, then a free one: an editor rebuilding attrs in its own order reorders them. */
const MUG: CatalogItemInput = {
  d: 'mug',
  title: 'Mug',
  price: { amount: '12', currency: 'USD' },
  attrs: [
    { name: 'allergens', value: 'milk' },
    { name: 'material', value: 'clay' },
  ],
  fieldNames: ['allergens'],
};

const FILLER = Array.from({ length: 30 }, (_unused, index) => ({ name: `x${index}`, value: 'v' }));

/** 30 free attrs, then a strict value at tag 31: read back as a preserved attr (R2). */
const BIG: CatalogItemInput = {
  d: 'big',
  title: 'Big',
  price: { amount: '5', currency: 'USD' },
  attrs: [...FILLER, { name: 'allergens', value: 'nuts' }],
  fieldNames: ['allergens'],
};

/** A schema read the test answers by hand, one call at a time. */
function controlledSchema() {
  const pending: { resolve: (view: SchemaView) => void; reject: (error: unknown) => void }[] = [];
  const schema = vi.fn(
    () =>
      new Promise<SchemaView>((resolve, reject) => {
        pending.push({ resolve, reject });
      }),
  );
  const answer = async (index: number, outcome: SchemaView | Error) => {
    const call = pending[index];
    if (call === undefined) {
      throw new Error(`no schema call ${index}`);
    }
    await act(async () => {
      if (outcome instanceof Error) {
        call.reject(outcome);
      } else {
        call.resolve(outcome);
      }
    });
  };
  return { schema, answer };
}

function storefrontOf(overrides: Partial<Record<keyof StorefrontApi, unknown>>): StorefrontApi {
  return { ...overrides } as unknown as StorefrontApi;
}

interface Setup {
  storefront: StorefrontApi;
  api?: AdminClient;
  items?: CatalogItemInput[];
  config?: StoreConfig;
}

async function mountProducts({
  storefront,
  api = fakeApi(),
  items = [MUG],
  config = adminConfig(),
}: Setup) {
  const reader = fakeReader(items.map((item) => listing(item)));
  const queue = new CatalogQueue({
    api,
    reload: vi.fn(async () => undefined),
    readProducts: () => readCatalog(reader, SERVER_KEY, NOW),
    pollMs: 1,
  });
  queues.push(queue);
  const deps = { ...sessionDeps(api, reader), storefront };
  mounted = await mount(
    <ProductsSection deps={deps} view={storeView()} config={config} queue={queue} />,
  );
  return { container: mounted.container, api };
}

function text(container: HTMLElement): string {
  return container.textContent ?? '';
}

function labelled(container: HTMLElement, label: string): HTMLElement {
  const found = container.querySelector(`[aria-label="${label}"]`);
  if (!(found instanceof HTMLElement)) {
    throw new Error(`no ${label}`);
  }
  return found;
}

function editButton(container: HTMLElement, title: string): HTMLButtonElement {
  const found = labelled(container, `Edit ${title}`);
  if (!(found instanceof HTMLButtonElement)) {
    throw new Error(`Edit ${title} is not a button`);
  }
  return found;
}

/** Every real write waits until the test lets it go. */
function holdWrites(api: AdminClient) {
  const real = vi.mocked(api.catalog).getMockImplementation();
  let letGo: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  vi.mocked(api.catalog).mockImplementation(async (change, dryRun) => {
    await gate;
    if (real === undefined) {
      throw new Error('no catalog');
    }
    return real(change, dryRun);
  });
  return async () => {
    await act(async () => {
      letGo();
    });
  };
}

describe('editing waits for the store fields (F1, R2)', () => {
  it('a failed schema read locks Add and Edit, says so with Retry; once read, the editor has strict controls', async () => {
    const { schema, answer } = controlledSchema();
    const { container } = await mountProducts({ storefront: storefrontOf({ schema }) });
    await settle(() => text(container).includes('Mug') && schema.mock.calls.length === 1);
    await answer(0, new Error('offline'));
    await settle(() => text(container).includes('could not be read, so products cannot be edited'));
    expect(buttonNamed(container, 'Add a product').disabled).toBe(true);
    expect(editButton(container, 'Mug').disabled).toBe(true);
    await click(buttonNamed(container, 'Retry'));
    await settle(() => schema.mock.calls.length === 2);
    await answer(1, SCHEMA);
    await settle(() => !editButton(container, 'Mug').disabled);
    expect(buttonNamed(container, 'Add a product').disabled).toBe(false);
    expect(text(container)).not.toContain('could not be read, so products cannot be edited');
    await click(editButton(container, 'Mug'));
    expect(text(container)).toContain('Allergens (safety data)');
    // The strict value is a control, not a free attribute row.
    const milk = [...container.querySelectorAll('label')]
      .find((label) => label.textContent === 'Milk')
      ?.querySelector('input');
    expect(milk?.checked).toBe(true);
  });

  it('while the schema is still on its way, no editor opens and the import panel waits', async () => {
    const { schema, answer } = controlledSchema();
    const importRead = vi.fn(
      async (id: string): Promise<ImportView> => ({
        id,
        status: 'applied',
        error: null,
        cost: '0',
        expiresAt: 0,
        ahead: 0,
        lastApply: null,
        draft: null,
        plan: [],
      }),
    );
    sessionStorage.setItem(`askr-admin:import:${OWNER}`, 'k'.repeat(24));
    const { container } = await mountProducts({
      storefront: storefrontOf({ schema, import: importRead }),
    });
    await settle(() => text(container).includes('Mug') && schema.mock.calls.length === 1);
    expect(editButton(container, 'Mug').disabled).toBe(true);
    expect(buttonNamed(container, 'Add a product').disabled).toBe(true);
    await click(editButton(container, 'Mug'));
    expect(container.querySelector('#product-title')).toBeNull();
    expect(text(container)).not.toContain('This import was applied already.');
    expect(importRead).not.toHaveBeenCalled();
    expect(text(container)).toContain("Reading your store's fields");
    await answer(0, SCHEMA);
    // The panel shows now, and comes back to the import this tab kept for this very store.
    await settle(() => text(container).includes('This import was applied already.'));
    expect(importRead).toHaveBeenCalledWith('k'.repeat(24));
    expect(buttonNamed(container, 'Start over')).toBeDefined();
    expect(text(container)).not.toContain("Reading your store's fields");
  });

  it('a store whose products do not come from the admin reads no schema and shows no import', async () => {
    const schema = vi.fn(async () => SCHEMA);
    const { container } = await mountProducts({
      storefront: storefrontOf({ schema }),
      config: adminConfig({ source: { kind: 'catalog' } }),
    });
    await settle(() => text(container).includes('Your products come from'));
    expect(schema).not.toHaveBeenCalled();
    expect(text(container)).not.toContain('Read these');
  });
});

describe('an unchanged save with a schema (F18)', () => {
  it('says nothing changed and sends nothing, whatever the order of the strict attrs', async () => {
    const api = fakeApi();
    const { container } = await mountProducts({
      storefront: storefrontOf({ schema: vi.fn(async () => SCHEMA) }),
      api,
    });
    await settle(() => !editButton(container, 'Mug').disabled);
    await click(editButton(container, 'Mug'));
    await click(buttonNamed(container, 'Save'));
    await settle(() => text(container).includes('Nothing changed in Mug.'));
    expect(api.catalog).not.toHaveBeenCalled();
  });
});

describe('the availability switch (8)', () => {
  it('sends the product as it is with only its visibility changed, past-the-30th attrs kept (R2)', async () => {
    const api = fakeApi();
    const release = holdWrites(api);
    const { container } = await mountProducts({
      storefront: storefrontOf({ schema: vi.fn(async () => SCHEMA) }),
      api,
      items: [BIG, MUG],
    });
    await settle(() => !editButton(container, 'Big').disabled);
    const big = labelled(container, 'Availability of Big');
    await chooseOption(big, 'sold-out');
    await settle(() => vi.mocked(api.catalog).mock.calls.length === 1);
    // The row is locked while its write is on its way; another row is not.
    expect((labelled(container, 'Availability of Big') as HTMLSelectElement).disabled).toBe(true);
    expect((labelled(container, 'Availability of Mug') as HTMLSelectElement).disabled).toBe(false);
    await release();
    const [change] = vi.mocked(api.catalog).mock.calls[0] ?? [];
    const [sent] = change?.items ?? [];
    expect(sent?.d).toBe('big');
    expect(sent?.visibility).toBe('sold-out');
    expect(sent?.preservedAttrs).toEqual([{ name: 'allergens', value: 'nuts' }]);
    expect(sent?.preservedSource).toHaveLength(31);
    expect(sent?.attrs).toEqual(FILLER);
  });

  it('a row offers on sale, sold out and hidden, never re-sends the value it has, and none for pre-order', async () => {
    const changes: string[] = [];
    mounted = await mount(
      <ProductList
        items={[
          { ...MUG, visibility: 'hidden' },
          { d: 'kettle', title: 'Kettle', price: { amount: '9', currency: 'USD' } },
          {
            d: 'pot',
            title: 'Pot',
            price: { amount: '3', currency: 'USD' },
            visibility: 'pre-order',
          },
        ]}
        onEdit={() => undefined}
        onRemove={() => undefined}
        onAvailability={(d, visibility) => changes.push(`${d} ${visibility}`)}
      />,
    );
    const { container } = mounted;
    const mug = labelled(container, 'Availability of Mug') as HTMLSelectElement;
    expect(mug.value).toBe('hidden');
    expect([...mug.options].map((option) => option.value)).toEqual([
      'on-sale',
      'sold-out',
      'hidden',
    ]);
    expect((labelled(container, 'Availability of Kettle') as HTMLSelectElement).value).toBe(
      'on-sale',
    );
    await chooseOption(mug, 'hidden');
    expect(changes).toEqual([]);
    await chooseOption(mug, 'on-sale');
    expect(changes).toEqual(['mug on-sale']);
    // Pre-order is not one of the three: its row keeps it and offers no switch.
    expect(container.querySelector('[aria-label="Availability of Pot"]')).toBeNull();
    expect(text(container)).toContain('pre order');
  });

  it('no switch where the source is not the admin', async () => {
    mounted = await mount(
      <ProductList items={[MUG]} onEdit={() => undefined} onRemove={() => undefined} />,
    );
    expect(mounted.container.querySelector('select')).toBeNull();
  });
});

describe('photo upload (5.6)', () => {
  async function pick(input: HTMLInputElement, file: File) {
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }

  it('sends the file bytes, clears the picker, stays off while busy, and shows the refusal in words', async () => {
    const sent: number[][] = [];
    const urls: string[] = [];
    let finishUpload: (url: string) => void = () => undefined;
    let refuse = false;
    mounted = await mount(
      <ImageUpload
        upload={(bytes) => {
          sent.push([...bytes]);
          if (refuse) {
            return Promise.reject(new ApiError(409, 'media_full'));
          }
          return new Promise<string>((resolve) => {
            finishUpload = resolve;
          });
        }}
        onUploaded={(url) => urls.push(url)}
      />,
    );
    const { container } = mounted;
    const input = container.querySelector('input[type="file"]');
    if (!(input instanceof HTMLInputElement)) {
      throw new Error('no file input');
    }
    const cleared: string[] = [];
    Object.defineProperty(input, 'value', {
      configurable: true,
      get: () => '',
      set: (value: string) => {
        cleared.push(value);
      },
    });
    await pick(input, new File([new Uint8Array([7, 8, 9])], 'a.jpg', { type: 'image/jpeg' }));
    await settle(() => sent.length === 1);
    expect(sent[0]).toEqual([7, 8, 9]);
    expect(cleared).toContain('');
    expect(input.disabled).toBe(true);
    expect(text(container)).toContain('Uploading...');
    await act(async () => {
      finishUpload('https://media.askr.test/x.webp');
    });
    await settle(() => urls.length === 1);
    expect(urls).toEqual(['https://media.askr.test/x.webp']);
    expect(input.disabled).toBe(false);
    refuse = true;
    await pick(input, new File([new Uint8Array([1])], 'b.jpg', { type: 'image/jpeg' }));
    const refusal = errorMessage(new ApiError(409, 'media_full'));
    await settle(() => text(container).includes(refusal));
    expect(refusal).toContain('no room for more images');
    expect(input.disabled).toBe(false);
  });
});

describe('the CSV import waits for the store fields (F2)', () => {
  async function chooseCsv(container: HTMLElement, contents: string) {
    const input = [...container.querySelectorAll('input[type="file"]')].find(
      (candidate) => candidate.getAttribute('aria-label') !== 'Files to import',
    );
    if (!(input instanceof HTMLInputElement)) {
      throw new Error('no CSV input');
    }
    Object.defineProperty(input, 'files', {
      value: [new File([contents], 'products.csv', { type: 'text/csv' })],
      configurable: true,
    });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }

  it('shows no CSV import until the schema is read, then splits its multi-value fields', async () => {
    const { schema, answer } = controlledSchema();
    const api = fakeApi();
    const { container } = await mountProducts({ storefront: storefrontOf({ schema }), api });
    await settle(() => text(container).includes('Mug') && schema.mock.calls.length === 1);
    expect(text(container)).not.toContain('Import from a CSV file');
    await answer(0, SCHEMA);
    await settle(() => text(container).includes('Import from a CSV file'));
    await chooseCsv(container, 'd,title,price,attr:allergens\ncup,Cup,5,milk|nuts\n');
    await settle(() => text(container).includes('1 product read'));
    await click(buttonNamed(container, 'Import 1 product'));
    await settle(() => vi.mocked(api.catalog).mock.calls.length > 0);
    const [change] = vi.mocked(api.catalog).mock.calls[0] ?? [];
    const [sent] = change?.items ?? [];
    expect(sent?.attrs).toEqual([
      { name: 'allergens', value: 'milk' },
      { name: 'allergens', value: 'nuts' },
    ]);
    expect(sent?.fieldNames).toEqual(['allergens']);
  });

  it('Retry swaps the schema error for the loading line (F8)', async () => {
    const { schema, answer } = controlledSchema();
    const { container } = await mountProducts({ storefront: storefrontOf({ schema }) });
    await settle(() => text(container).includes('Mug') && schema.mock.calls.length === 1);
    await answer(0, new Error('offline'));
    await settle(() => text(container).includes('could not be read, so products cannot be edited'));
    expect(text(container)).not.toContain("Reading your store's fields");
    await click(buttonNamed(container, 'Retry'));
    await settle(() => schema.mock.calls.length === 2);
    expect(text(container)).not.toContain('could not be read, so products cannot be edited');
    expect(text(container)).toContain("Reading your store's fields");
  });
});
