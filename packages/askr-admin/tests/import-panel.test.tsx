// @vitest-environment happy-dom
import type { CatalogItemInput, FieldDefinition } from '@elisym/askr';
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { ImportPanel } from '../src/components/ImportPanel';
import { importBytes } from '../src/lib/import-files';
import type { ApplyRow, ImportView, StorefrontApi } from '../src/lib/storefront';
import { type Mounted, buttonNamed, click, mount, settle } from './mount';

let mounted: Mounted | undefined;
afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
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
  onCard: false,
  strict: true,
};

const PRODUCTS: CatalogItemInput[] = [
  {
    d: 'latte',
    title: 'Latte',
    description: '',
    price: { amount: '4', currency: 'USD' },
    images: [],
    topics: [],
    attrs: [{ name: 'allergens', value: 'milk' }],
    options: [],
    variants: [],
    visibility: 'on-sale',
  },
  {
    d: 'tea',
    title: 'Tea',
    description: '',
    price: { amount: '2', currency: 'USD' },
    images: [],
    topics: [],
    attrs: [],
    options: [],
    variants: [],
    visibility: 'on-sale',
  },
];

function fake(status: 'ready' | 'failed' = 'ready') {
  const uploads: Uint8Array[] = [];
  const applied: { rows: ApplyRow[]; replace: boolean }[] = [];
  let reads = 0;
  const ready: ImportView = {
    id: 'i'.repeat(24),
    status,
    error: status === 'failed' ? 'budget' : null,
    cost: '0.01',
    expiresAt: 0,
    ahead: 0,
    draft:
      status === 'failed'
        ? null
        : {
            rows: [
              {
                item: {
                  title: 'Latte',
                  price: '4.5',
                  topics: [],
                  attrs: [{ name: 'allergens', values: ['milk', 'nuts'] }],
                  sourceRef: { kind: 'row', file: 0, row: 1 },
                },
                accepted: { allergens: ['milk'] },
                source: 'Latte 4.50 allergens: milk; nuts?',
              },
            ],
            dropped: 0,
            files: [],
          },
    plan: [{ kind: 'update', d: 'latte' }],
  };
  const api = {
    uploadFile: async (bytes: Uint8Array) => {
      uploads.push(bytes);
      return { id: 'u'.repeat(32), size: bytes.length, type: 'text/plain' };
    },
    createImport: async () => ({ id: 'i'.repeat(24) }),
    import: async (): Promise<ImportView> => {
      reads += 1;
      return reads === 1 ? { ...ready, status: 'queued', draft: null, ahead: 2 } : ready;
    },
    applyImport: async (_id: string, rows: ApplyRow[], replace: boolean) => {
      applied.push({ rows, replace });
      return { started: true };
    },
    discardImport: async () => ({ status: 'discarded' }),
  } as unknown as StorefrontApi;
  return { api, uploads, applied };
}

async function startPasted(container: HTMLElement, text: string) {
  const area = container.querySelector('textarea');
  if (!(area instanceof HTMLTextAreaElement)) {
    throw new Error('no paste area');
  }
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    setter?.call(area, text);
    area.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click(buttonNamed(container, 'Read these'));
}

describe('the import panel (5)', () => {
  it('uploads pasted text, waits in the queue, then applies what the merchant confirmed', async () => {
    const { api, uploads, applied } = fake();
    let reloaded = 0;
    mounted = await mount(
      <ImportPanel
        storefront={api}
        products={PRODUCTS}
        schemaFields={[ALLERGENS]}
        pollMs={20}
        onApplied={() => {
          reloaded += 1;
        }}
      />,
    );
    const { container } = mounted;
    await startPasted(container, 'Latte 4.50');
    expect(new TextDecoder().decode(uploads[0])).toBe('Latte 4.50');
    await settle(() => (container.textContent ?? '').includes('2 imports ahead'));
    await settle(() => (container.textContent ?? '').includes('1 products read'), 400);
    const box = (text: string) =>
      [...container.querySelectorAll('label')]
        .find((label) => label.textContent?.startsWith(text) === true)
        ?.querySelector('input') as HTMLInputElement;
    // Accepted by the evidence rule: ticked. The rest waits for the merchant.
    expect(box('Milk').checked).toBe(true);
    expect(box('Nuts (confirm)').checked).toBe(false);
    expect(container.textContent).toContain('From: Latte 4.50 allergens: milk; nuts?');
    expect(container.textContent).toContain('hides 1 product');
    await click(box('Nuts (confirm)'));
    // The product says milk now, the import milk and nuts: the merchant picks.
    await click(box('Use the import'));
    await click(buttonNamed(container, 'Apply'));
    await settle(() => applied.length > 0);
    expect(applied[0]).toEqual({
      rows: [
        {
          index: 0,
          decisions: {
            strictValues: { allergens: ['milk', 'nuts'] },
            complete: [],
            conflicts: { allergens: 'draft' },
          },
        },
      ],
      replace: false,
    });
    expect(reloaded).toBe(1);
    expect(container.textContent).toContain('being published');
  });

  it('says why an import failed, and starts over', async () => {
    const { api } = fake('failed');
    mounted = await mount(
      <ImportPanel
        storefront={api}
        products={PRODUCTS}
        schemaFields={[]}
        onApplied={() => undefined}
        pollMs={20}
      />,
    );
    const { container } = mounted;
    await startPasted(container, 'Tea 2');
    await settle(() => (container.textContent ?? '').includes('import budget ran out'), 400);
    await click(buttonNamed(container, 'Start over'));
    expect(container.querySelector('textarea')).not.toBeNull();
  });

  it('a HEIC photo this browser cannot read asks for a JPEG; a big file is refused', async () => {
    const heic = await importBytes(new File([new Uint8Array([1, 2])], 'menu.HEIC'));
    expect(heic).toEqual({
      error: 'menu.HEIC: this browser cannot read HEIC photos. Save it as JPEG first.',
    });
    const big = await importBytes(new File([new Uint8Array(15 * 1024 * 1024 + 1)], 'big.pdf'));
    expect(big).toEqual({ error: 'big.pdf is over 15 MB.' });
  });
});
