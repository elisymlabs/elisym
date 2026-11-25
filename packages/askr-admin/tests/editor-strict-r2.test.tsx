// @vitest-environment happy-dom
import {
  type CatalogAttr,
  type CatalogItemInput,
  type FieldDefinition,
  buildCatalogItemEvent,
  parseCatalogItem,
} from '@elisym/askr';
import { finalizeEvent } from 'nostr-tools/pure';
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { ProductEditor } from '../src/components/ProductEditor';
import {
  NOT_SPECIFIED,
  choiceOf,
  strictListFields,
  valuesOfChoice,
} from '../src/components/StrictFieldsEditor';
import { changesOf } from '../src/lib/catalog';
import { attrsPastShown, inputOfListing } from '../src/lib/store-data';
import { NOW, SERVER_KEY_SECRET } from './fakes';
import { type Mounted, buttonNamed, byId, click, mount, settle, typeInto } from './mount';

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

const SIZES: FieldDefinition = {
  name: 'sizes',
  label: 'Sizes',
  type: 'multi-enum',
  values: [
    { id: 's', label: 'S', aliases: [] },
    { id: 'm', label: 'M', aliases: [] },
    { id: 'l', label: 'L', aliases: [] },
  ],
  retired: [],
  facet: false,
  onCard: false,
  strict: false,
};

const DIET: FieldDefinition = {
  name: 'diet',
  label: 'Diet',
  type: 'enum',
  values: [
    { id: 'vegan', label: 'Vegan', aliases: [] },
    { id: 'vegetarian', label: 'Vegetarian', aliases: [] },
  ],
  retired: [],
  facet: false,
  onCard: false,
  strict: true,
};

const HALAL: FieldDefinition = {
  name: 'halal',
  label: 'Halal',
  type: 'bool',
  values: [],
  retired: [],
  facet: false,
  onCard: false,
  strict: true,
};

function parsedListing(attrs: CatalogAttr[], fieldNames: string[] = ['allergens', 'sizes']) {
  const item = parseCatalogItem(
    finalizeEvent(
      buildCatalogItemEvent({
        d: 'latte',
        title: 'Latte',
        price: { amount: '4', currency: 'USD' },
        attrs,
        fieldNames,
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

function free(count: number): CatalogAttr[] {
  return Array.from({ length: count }, (_unused, index) => ({ name: `x${index}`, value: 'v' }));
}

async function editor(
  initial: CatalogItemInput,
  schemaFields?: FieldDefinition[],
  uploadImage?: (bytes: Uint8Array) => Promise<string>,
) {
  const saved: CatalogItemInput[] = [];
  mounted = await mount(
    <ProductEditor
      initial={initial}
      currency="USD"
      takenIds={[]}
      {...(schemaFields === undefined ? {} : { schemaFields })}
      {...(uploadImage === undefined ? {} : { uploadImage })}
      onSave={(item) => {
        saved.push(item);
      }}
      onCancel={() => undefined}
    />,
  );
  return { container: mounted.container, saved };
}

async function save(container: HTMLElement, saved: readonly CatalogItemInput[]) {
  await click(buttonNamed(container, 'Save'));
  await settle(() => saved.length > 0);
  const [item] = saved;
  if (item === undefined) {
    throw new Error('nothing saved');
  }
  return item;
}

/** Every value of `name` the item writes, tags past the 30th last, in order. */
function written(item: CatalogItemInput, name: string): string[] {
  return [...(item.attrs ?? []), ...(item.preservedAttrs ?? [])]
    .filter((attr) => attr.name === name)
    .map((attr) => attr.value);
}

function box(container: HTMLElement, text: string): HTMLInputElement {
  const found = [...container.querySelectorAll('label')]
    .find((label) => label.textContent?.startsWith(text) === true)
    ?.querySelector('input');
  if (!(found instanceof HTMLInputElement)) {
    throw new Error(`no box ${text}`);
  }
  return found;
}

function hasBox(container: HTMLElement, text: string): boolean {
  return [...container.querySelectorAll('label')].some(
    (label) => label.textContent?.startsWith(text) === true,
  );
}

function labelled(container: HTMLElement, label: string): HTMLInputElement {
  const found = container.querySelector(`[aria-label="${label}"]`);
  if (!(found instanceof HTMLInputElement)) {
    throw new Error(`no field "${label}"`);
  }
  return found;
}

function withoutFieldNames(item: CatalogItemInput): CatalogItemInput {
  const { fieldNames: _fieldNames, ...rest } = item;
  return rest;
}

describe('attrs past the 30th (R2)', () => {
  it('keeps a pair past the 30th that is also shown before it', () => {
    const item = parsedListing(
      [...free(29), { name: 'dup', value: 'v' }, { name: 'dup', value: 'v' }],
      ['dup'],
    );
    expect(item.attrs.filter((attr) => attr.name === 'dup')).toHaveLength(1);
    expect(attrsPastShown(item)).toEqual([{ name: 'dup', value: 'v' }]);
  });

  it('without a schema, a price-only save keeps a strict name straddling the cut whole (F1)', async () => {
    const item = parsedListing([
      ...free(28),
      { name: 'allergens', value: 'milk' },
      { name: 'allergens', value: 'all-listed' },
      { name: 'allergens', value: 'nuts' },
    ]);
    const { container, saved } = await editor(inputOfListing(item));
    await typeInto(byId(container, 'product-price'), '5');
    const sent = await save(container, saved);
    expect(sent.price.amount).toBe('5');
    expect(written(sent, 'allergens')).toEqual(['milk', 'all-listed', 'nuts']);
    expect(sent.preservedAttrs).toEqual([{ name: 'allergens', value: 'nuts' }]);
    expect(sent.preservedSource).toEqual(item.rawAttrs);
  });

  it('with the schema and the field untouched, the same values are written back', async () => {
    const item = parsedListing([
      ...free(28),
      { name: 'allergens', value: 'milk' },
      { name: 'allergens', value: 'all-listed' },
      { name: 'allergens', value: 'nuts' },
    ]);
    const { container, saved } = await editor(inputOfListing(item), [ALLERGENS]);
    await typeInto(byId(container, 'product-price'), '5');
    const sent = await save(container, saved);
    expect(written(sent, 'allergens')).toEqual(['milk', 'all-listed', 'nuts']);
    expect(sent.preservedAttrs).toEqual([{ name: 'allergens', value: 'nuts' }]);
  });

  it('a non-strict list straddling the cut keeps its rest until the merchant changes it (F4)', async () => {
    const listing = () =>
      inputOfListing(
        parsedListing([
          ...free(28),
          { name: 'sizes', value: 's' },
          { name: 'sizes', value: 'm' },
          { name: 'sizes', value: 'l' },
        ]),
      );
    const kept = await editor(listing(), [SIZES]);
    const unchanged = await save(kept.container, kept.saved);
    expect(written(unchanged, 'sizes')).toEqual(['s', 'm', 'l']);
    await mounted?.unmount();
    mounted = undefined;

    const edited = await editor(listing(), [SIZES]);
    // Rows 29 and 30 are sizes s and m; l is past the 30th tag.
    expect(labelled(edited.container, 'Attribute 30 value').value).toBe('m');
    await typeInto(labelled(edited.container, 'Attribute 30 value'), 'xl');
    const changed = await save(edited.container, edited.saved);
    expect(written(changed, 'sizes')).toEqual(['s', 'xl']);
    expect(changed.preservedAttrs).toBeUndefined();
    expect(changed.preservedSource).toBeUndefined();
  });

  it('touching a strict field and putting it back keeps its tags past the 30th', async () => {
    const item = parsedListing([...free(30), { name: 'allergens', value: 'milk' }]);
    const { container, saved } = await editor(inputOfListing(item), [ALLERGENS]);
    expect(box(container, 'Milk').checked).toBe(true);
    await click(box(container, 'Nuts'));
    await click(box(container, 'Nuts'));
    const sent = await save(container, saved);
    expect(sent.preservedAttrs).toEqual([{ name: 'allergens', value: 'milk' }]);
    expect((sent.attrs ?? []).filter((attr) => attr.name === 'allergens')).toEqual([]);
  });
});

describe('a strict field put back in another order (R2)', () => {
  it('is no change: its tags past the 30th are kept', async () => {
    const item = parsedListing([
      ...free(29),
      { name: 'allergens', value: 'milk' },
      { name: 'allergens', value: 'nuts' },
    ]);
    const { container, saved } = await editor(inputOfListing(item), [ALLERGENS]);
    expect(box(container, 'Milk').checked).toBe(true);
    expect(box(container, 'Nuts').checked).toBe(true);
    // Untick and tick Milk again: the choice now reads nuts, milk.
    await click(box(container, 'Milk'));
    await click(box(container, 'Milk'));
    const sent = await save(container, saved);
    expect(sent.preservedAttrs).toEqual([{ name: 'allergens', value: 'nuts' }]);
    expect((sent.attrs ?? []).filter((attr) => attr.name === 'allergens')).toEqual([
      { name: 'allergens', value: 'milk' },
    ]);
  });
});

describe('contradicting strict values (F2)', () => {
  it.each([[['none', 'milk']], [['none', 'all-listed']]])(
    '%j shows as unclear and is written back verbatim on an unrelated save',
    async (values) => {
      const item = parsedListing(values.map((value) => ({ name: 'allergens', value })));
      const { container, saved } = await editor(inputOfListing(item), [ALLERGENS]);
      expect(container.textContent).toContain(`Unclear: the product says ${values.join(', ')}`);
      expect(box(container, 'Milk').checked).toBe(false);
      expect(box(container, 'None').checked).toBe(false);
      await typeInto(byId(container, 'product-price'), '5');
      const sent = await save(container, saved);
      expect(written(sent, 'allergens')).toEqual(values);
    },
  );

  it('ticking a value replaces the contradiction with the merchant choice', async () => {
    const item = parsedListing([
      { name: 'allergens', value: 'none' },
      { name: 'allergens', value: 'milk' },
    ]);
    const { container, saved } = await editor(inputOfListing(item), [ALLERGENS]);
    await click(box(container, 'Milk'));
    expect(container.textContent).not.toContain('Unclear');
    const sent = await save(container, saved);
    expect(written(sent, 'allergens')).toEqual(['milk']);
  });

  it('reads a listing the way the server does', () => {
    expect(choiceOf(ALLERGENS, [])).toEqual(NOT_SPECIFIED);
    expect(choiceOf(ALLERGENS, ['none', 'milk']).unreadable).toEqual(['none', 'milk']);
    expect(choiceOf(ALLERGENS, ['all-listed']).unreadable).toEqual(['all-listed']);
    expect(choiceOf(ALLERGENS, ['soy']).unreadable).toEqual(['soy']);
    expect(choiceOf(DIET, ['vegan', 'vegetarian']).unreadable).toEqual(['vegan', 'vegetarian']);
    expect(choiceOf(DIET, ['vegan'])).toEqual({ values: ['vegan'], none: false, complete: false });
    expect(choiceOf(ALLERGENS, ['none'])).toEqual({ values: [], none: true, complete: false });
    expect(choiceOf(ALLERGENS, ['milk', 'all-listed'])).toEqual({
      values: ['milk'],
      none: false,
      complete: true,
    });
  });

  it('writes none alone, never with values, and an untouched unreadable choice verbatim', () => {
    expect(valuesOfChoice({ values: ['milk'], none: true, complete: true })).toEqual(['none']);
    expect(valuesOfChoice({ values: ['milk'], none: false, complete: true })).toEqual([
      'milk',
      'all-listed',
    ]);
    expect(valuesOfChoice({ values: [], none: false, complete: true })).toEqual([]);
    expect(valuesOfChoice({ ...NOT_SPECIFIED, unreadable: ['none', 'milk'] })).toEqual([
      'none',
      'milk',
    ]);
  });
});

describe('strict controls in the editor (4.3)', () => {
  it('only strict list fields get controls', () => {
    expect(strictListFields([ALLERGENS, SIZES, DIET, HALAL])).toEqual([ALLERGENS, DIET]);
  });

  it('shows no control for a plain list or a strict scalar', async () => {
    const { container } = await editor(inputOfListing(parsedListing([], [])), [
      ALLERGENS,
      SIZES,
      HALAL,
    ]);
    const legends = [...container.querySelectorAll('legend')].map((legend) => legend.textContent);
    expect(legends).toContain('Allergens (safety data)');
    expect(legends).not.toContain('Sizes (safety data)');
    expect(legends).not.toContain('Halal (safety data)');
  });

  it('the complete box needs values and goes with none; none stands alone', async () => {
    const { container, saved } = await editor(inputOfListing(parsedListing([], [])), [ALLERGENS]);
    expect(hasBox(container, 'This list is complete')).toBe(false);
    await click(box(container, 'Milk'));
    expect(hasBox(container, 'This list is complete')).toBe(true);
    await click(box(container, 'None'));
    expect(hasBox(container, 'This list is complete')).toBe(false);
    expect(box(container, 'Milk').disabled).toBe(true);
    expect(box(container, 'Milk').checked).toBe(false);
    const sent = await save(container, saved);
    expect(written(sent, 'allergens')).toEqual(['none']);
  });

  it('an enum takes one value: a second replaces the first, with no complete box', async () => {
    const { container, saved } = await editor(inputOfListing(parsedListing([], [])), [DIET]);
    await click(box(container, 'Vegan'));
    await click(box(container, 'Vegetarian'));
    expect(box(container, 'Vegan').checked).toBe(false);
    expect(hasBox(container, 'This list is complete')).toBe(false);
    const sent = await save(container, saved);
    expect(written(sent, 'diet')).toEqual(['vegetarian']);
  });
});

describe('a free attribute named like a strict field', () => {
  it('is refused, pointing at the safety data boxes, and nothing is saved', async () => {
    const { container, saved } = await editor(
      inputOfListing(parsedListing([{ name: 'color', value: 'red' }], [])),
      [ALLERGENS],
    );
    await click(buttonNamed(container, 'Add an attribute'));
    await typeInto(labelled(container, 'Attribute 2 name'), 'allergens');
    await typeInto(labelled(container, 'Attribute 2 value'), 'nuts');
    await click(buttonNamed(container, 'Save'));
    expect(container.textContent).toContain(
      'Attribute 2: set allergens with its safety data boxes above.',
    );
    expect(saved).toEqual([]);
  });
});

describe('an unchanged save (F18)', () => {
  it('is no change once the schema field names are set aside, attrs in their places', async () => {
    const initial = inputOfListing(
      parsedListing([
        { name: 'color', value: 'red' },
        { name: 'allergens', value: 'milk' },
        { name: 'size', value: 'big' },
      ]),
    );
    const { container, saved } = await editor(initial, [ALLERGENS]);
    const sent = await save(container, saved);
    expect(sent.attrs).toEqual([
      { name: 'color', value: 'red' },
      { name: 'allergens', value: 'milk' },
      { name: 'size', value: 'big' },
    ]);
    expect(sent.fieldNames).toEqual(['allergens']);
    expect(changesOf([withoutFieldNames(initial)], [withoutFieldNames(sent)]).items).toEqual([]);
  });
});

describe('photo uploads in the editor (5.6)', () => {
  it('adds the uploaded URL on a line of its own and saves it', async () => {
    const initial = {
      ...inputOfListing(parsedListing([], [])),
      images: ['https://shop.test/a.jpg'],
    };
    const { container, saved } = await editor(initial, undefined, async (bytes) => {
      return `https://media.askr.test/abcdefghijkl/${bytes.length}.webp`;
    });
    const input = container.querySelector('input[type="file"]');
    if (!(input instanceof HTMLInputElement)) {
      throw new Error('no file input');
    }
    Object.defineProperty(input, 'files', {
      value: [new File([new Uint8Array([1, 2])], 'a.jpg', { type: 'image/jpeg' })],
      configurable: true,
    });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const images = byId(container, 'product-images');
    await settle(() => (images as HTMLTextAreaElement).value.includes('media.askr.test'));
    expect((images as HTMLTextAreaElement).value).toBe(
      'https://shop.test/a.jpg\nhttps://media.askr.test/abcdefghijkl/2.webp',
    );
    const sent = await save(container, saved);
    expect(sent.images).toEqual([
      'https://shop.test/a.jpg',
      'https://media.askr.test/abcdefghijkl/2.webp',
    ]);
  });
});

describe('a listing whose reader cut tags of a field (R2)', () => {
  it('does not carry the part that was read, so it is never republished as a whole list', async () => {
    const { inputOfListing } = await import('../src/lib/store-data');
    const { parseCatalogItem, buildCatalogItemEvent } = await import('@elisym/askr');
    const { finalizeEvent, generateSecretKey } = await import('nostr-tools/pure');
    const free = Array.from({ length: 28 }, (_unused, index) => ({
      name: `f${index}`,
      value: 'x',
    }));
    const template = buildCatalogItemEvent({
      d: 'cake',
      title: 'Cake',
      price: { amount: '5', currency: 'USD' },
      attrs: [
        ...free,
        { name: 'allergens', value: 'milk' },
        { name: 'allergens', value: 'all-listed' },
      ],
      fieldNames: ['allergens'],
    });
    // 60 more tags, then a 91st, as another writer may have left them: the reader keeps 90.
    for (let index = 0; index < 60; index += 1) {
      template.tags.push(['attr', `g${index}`, 'x']);
    }
    template.tags.push(['attr', 'allergens', 'nuts']);
    const listing = parseCatalogItem(finalizeEvent(template, generateSecretKey()));
    if (listing === undefined) {
      throw new Error('not read');
    }
    expect(listing.droppedAttrNames).toContain('allergens');
    const input = inputOfListing(listing);
    const carried = [...(input.attrs ?? []), ...(input.preservedAttrs ?? [])];
    expect(carried.some((attr) => attr.name === 'allergens')).toBe(false);
  });
  it('carries no tag of a cut name from past the 30th either', () => {
    const template = buildCatalogItemEvent({
      d: 'cake',
      title: 'Cake',
      price: { amount: '5', currency: 'USD' },
      attrs: [...free(30)],
      fieldNames: ['allergens'],
    });
    // Tag 31 is allergens (kept by the reader, past the shown 30), then filler to 90, then
    // a 91st allergens the reader cuts.
    template.tags.push(['attr', 'allergens', 'milk']);
    for (let index = 0; index < 59; index += 1) {
      template.tags.push(['attr', `g${index}`, 'x']);
    }
    template.tags.push(['attr', 'allergens', 'nuts']);
    const listing = parseCatalogItem(finalizeEvent(template, SERVER_KEY_SECRET), { now: NOW });
    if (listing === undefined) {
      throw new Error('not read');
    }
    expect(listing.droppedAttrNames).toContain('allergens');
    expect(attrsPastShown(listing)).toContainEqual({ name: 'allergens', value: 'milk' });
    const input = inputOfListing(listing);
    expect((input.preservedAttrs ?? []).some((attr) => attr.name === 'allergens')).toBe(false);
    expect(input.preservedAttrs).toHaveLength(59);
  });
});
