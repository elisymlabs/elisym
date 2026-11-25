// @vitest-environment happy-dom
import {
  type CatalogItemInput,
  type FieldDefinition,
  buildCatalogItemEvent,
  parseCatalogItem,
} from '@elisym/askr';
import { finalizeEvent } from 'nostr-tools/pure';
import { afterEach, describe, expect, it } from 'vitest';
import { ImageUpload } from '../src/components/ImageUpload';
import { ProductEditor } from '../src/components/ProductEditor';
import { ProductList } from '../src/components/ProductList';
import { attrsPastShown, inputOfListing } from '../src/lib/store-data';
import { NOW, SERVER_KEY_SECRET } from './fakes';
import { type Mounted, buttonNamed, click, mount, settle } from './mount';

let mounted: Mounted | undefined;
afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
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

function parsedListing(attrs: { name: string; value: string }[]) {
  const item = parseCatalogItem(
    finalizeEvent(
      buildCatalogItemEvent({
        d: 'latte',
        title: 'Latte',
        price: { amount: '4', currency: 'USD' },
        attrs,
        fieldNames: ['allergens'],
        createdAt: NOW - 10,
      }),
      SERVER_KEY_SECRET,
    ),
    { now: NOW },
  );
  if (item === undefined) {
    throw new Error('no listing');
  }
  return item;
}

const filler = Array.from({ length: 30 }, (_unused, index) => ({ name: `x${index}`, value: 'v' }));

describe('re-sent listings keep their attrs past the 30th (R2)', () => {
  it('inputOfListing carries them verbatim, checked against the listing', () => {
    const item = parsedListing([...filler, { name: 'allergens', value: 'milk' }]);
    expect(attrsPastShown(item)).toEqual([{ name: 'allergens', value: 'milk' }]);
    const input = inputOfListing(item);
    expect(input.preservedAttrs).toEqual([{ name: 'allergens', value: 'milk' }]);
    expect(input.preservedSource).toEqual(item.rawAttrs);
    const again = parseCatalogItem(finalizeEvent(buildCatalogItemEvent(input), SERVER_KEY_SECRET), {
      now: NOW,
    });
    expect(again?.rawAttrs.at(-1)).toEqual({ name: 'allergens', value: 'milk' });
  });

  it('a listing within 30 attrs sends no preserved ones', () => {
    expect(
      inputOfListing(parsedListing([{ name: 'a', value: 'b' }])).preservedAttrs,
    ).toBeUndefined();
  });
});

describe('strict fields in the product editor (4.3, S1)', () => {
  async function editor(initial: CatalogItemInput) {
    const saved: CatalogItemInput[] = [];
    mounted = await mount(
      <ProductEditor
        initial={initial}
        currency="USD"
        takenIds={[]}
        schemaFields={[ALLERGENS]}
        onSave={(item) => {
          saved.push(item);
        }}
        onCancel={() => undefined}
      />,
    );
    return saved;
  }
  const box = (container: HTMLElement, text: string) => {
    const found = [...container.querySelectorAll('label')]
      .find((label) => label.textContent?.startsWith(text) === true)
      ?.querySelector('input');
    if (!(found instanceof HTMLInputElement)) {
      throw new Error(`no box ${text}`);
    }
    return found;
  };

  it('reads the strict values, past the 30th too; a change drops the complete mark until ticked again', async () => {
    const item = parsedListing([
      ...filler,
      { name: 'allergens', value: 'milk' },
      { name: 'allergens', value: 'all-listed' },
    ]);
    const saved = await editor(inputOfListing(item));
    const { container } = mounted as Mounted;
    expect(box(container, 'Milk').checked).toBe(true);
    expect(box(container, 'This list is complete').checked).toBe(true);
    await click(box(container, 'Nuts'));
    expect(box(container, 'This list is complete').checked).toBe(false);
    await click(buttonNamed(container, 'Save'));
    await settle(() => saved.length > 0);
    const [sent] = saved;
    const allergens = [...(sent?.attrs ?? []), ...(sent?.preservedAttrs ?? [])]
      .filter((attr) => attr.name === 'allergens')
      .map((attr) => attr.value)
      .sort();
    expect(allergens).toEqual(['milk', 'nuts']);
    expect(sent?.fieldNames).toEqual(['allergens']);
    // The 30 free attrs are still there.
    expect((sent?.attrs ?? []).filter((attr) => attr.name.startsWith('x'))).toHaveLength(30);
  });

  it('none stands alone; nothing ticked is not specified', async () => {
    const saved = await editor(
      inputOfListing(parsedListing([{ name: 'allergens', value: 'nuts' }])),
    );
    const { container } = mounted as Mounted;
    await click(box(container, 'None'));
    expect(box(container, 'Nuts').disabled).toBe(true);
    await click(buttonNamed(container, 'Save'));
    await settle(() => saved.length > 0);
    expect(saved[0]?.attrs).toEqual([{ name: 'allergens', value: 'none' }]);
  });
});

describe('the availability switch (8) and photo uploads (5.6)', () => {
  it('a row sets on sale, sold out or hidden in one step', async () => {
    const changes: string[] = [];
    mounted = await mount(
      <ProductList
        items={[
          {
            d: 'latte',
            title: 'Latte',
            price: { amount: '4', currency: 'USD' },
          } as CatalogItemInput,
        ]}
        onEdit={() => undefined}
        onRemove={() => undefined}
        onAvailability={(d, visibility) => changes.push(`${d} ${visibility}`)}
      />,
    );
    const select = mounted.container.querySelector('select[aria-label="Availability of Latte"]');
    if (!(select instanceof HTMLSelectElement)) {
      throw new Error('no switch');
    }
    const { act } = await import('react');
    await act(async () => {
      select.value = 'sold-out';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(changes).toEqual(['latte sold-out']);
  });

  it('uploads a photo and hands back its URL; a refusal is shown', async () => {
    const urls: string[] = [];
    let fail = false;
    mounted = await mount(
      <ImageUpload
        upload={async (bytes) => {
          if (fail) {
            throw new Error('media_full');
          }
          return `https://media.askr.test/abcdefghijkl/${bytes.length}.webp`;
        }}
        onUploaded={(url) => urls.push(url)}
      />,
    );
    const input = mounted.container.querySelector('input[type="file"]');
    if (!(input instanceof HTMLInputElement)) {
      throw new Error('no file input');
    }
    const pick = async (file: File) => {
      Object.defineProperty(input, 'files', { value: [file], configurable: true });
      const { act } = await import('react');
      await act(async () => {
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
    };
    await pick(new File([new Uint8Array([1, 2, 3])], 'a.jpg', { type: 'image/jpeg' }));
    await settle(() => urls.length > 0);
    expect(urls).toEqual(['https://media.askr.test/abcdefghijkl/3.webp']);
    fail = true;
    await pick(new File([new Uint8Array([1])], 'b.jpg', { type: 'image/jpeg' }));
    await settle(() => (mounted?.container.textContent ?? '').length > 'Upload a photo'.length);
    expect(mounted.container.querySelector('.text-error')).not.toBeNull();
  });
});
