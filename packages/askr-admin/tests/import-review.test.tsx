// @vitest-environment happy-dom
import type { CatalogItemInput, FieldDefinition, ImportAction } from '@elisym/askr';
import { act, useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ImportReviewRow,
  type RowChoice,
  conflictsWith,
  currentValues,
} from '../src/components/ImportReviewRow';
import type { DraftRow, ImportPlanRow } from '../src/lib/storefront';
import { type Mounted, buttonNamed, click, mount } from './mount';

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
  onCard: false,
  strict: true,
};

function product(
  d: string,
  title: string,
  extra: Partial<CatalogItemInput> = {},
): CatalogItemInput {
  return {
    d,
    title,
    description: '',
    price: { amount: '4', currency: 'USD' },
    images: [],
    topics: [],
    attrs: [],
    options: [],
    variants: [],
    visibility: 'on-sale',
    ...extra,
  };
}

function draftRow(overrides: Partial<DraftRow['item']> = {}): DraftRow {
  return {
    item: {
      title: 'Latte',
      price: '4.5',
      topics: [],
      attrs: [{ name: 'allergens', values: ['milk', 'nuts'], evidence: 'contains milk, nuts' }],
      sourceRef: { kind: 'row', file: 0, row: 1 },
      ...overrides,
    },
    accepted: { allergens: ['milk'] },
  };
}

const CHOICE: RowChoice = {
  skip: false,
  match: undefined,
  strictValues: { allergens: ['milk'] },
  complete: [],
  conflicts: {},
};

const UPDATE_LATTE: ImportAction = { kind: 'update', d: 'latte' };

interface RowOptions {
  row?: DraftRow;
  plan?: ImportPlanRow;
  choice?: RowChoice;
  products?: CatalogItemInput[];
  index?: number;
}

/** One row mounted alone; every choice it hands back is recorded. */
async function row(options: RowOptions = {}) {
  const changes: RowChoice[] = [];
  mounted = await mount(
    <ul>
      <ImportReviewRow
        index={options.index ?? 0}
        row={options.row ?? draftRow()}
        plan={options.plan}
        choice={options.choice ?? CHOICE}
        products={options.products ?? []}
        strictFields={[ALLERGENS]}
        onChange={(next) => changes.push(next)}
      />
    </ul>,
  );
  return { container: mounted.container, changes };
}

/** One row whose choices are kept, as the panel keeps them. */
function StatefulRow({ initial }: { initial: RowChoice }) {
  const [choice, setChoice] = useState(initial);
  return (
    <ul>
      <ImportReviewRow
        index={0}
        row={{ ...draftRow(), accepted: {} }}
        plan={undefined}
        choice={choice}
        products={[]}
        strictFields={[ALLERGENS]}
        onChange={setChoice}
      />
    </ul>
  );
}

function labelled(container: HTMLElement, text: string): HTMLInputElement {
  const found = [...container.querySelectorAll('label')]
    .find((label) => label.textContent?.startsWith(text) === true)
    ?.querySelector('input');
  if (!(found instanceof HTMLInputElement)) {
    throw new Error(`no input ${text}`);
  }
  return found;
}

async function search(container: HTMLElement, text: string) {
  const field = container.querySelector('input[type="search"]');
  if (!(field instanceof HTMLInputElement)) {
    throw new Error('no search');
  }
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(field, text);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('strict conflicts as the server reads them (5.4, F3)', () => {
  it('counts none as a current value, leaves all-listed out, reads preserved tags too', () => {
    const latte = product('latte', 'Latte', {
      attrs: [
        { name: 'allergens', value: 'none' },
        { name: 'allergens', value: 'all-listed' },
        { name: 'other', value: 'x' },
      ],
      preservedAttrs: [{ name: 'allergens', value: 'soy' }],
    });
    expect(currentValues(latte, 'allergens')).toEqual(['none', 'soy']);
    expect(currentValues(undefined, 'allergens')).toEqual([]);
  });

  it('meets a conflict only when the draft writes something different', () => {
    expect(conflictsWith(['none'], ['milk'])).toBe(true);
    // Nothing chosen: the server writes nothing, so nothing conflicts.
    expect(conflictsWith(['milk'], [])).toBe(false);
    expect(conflictsWith([], ['milk'])).toBe(false);
    expect(conflictsWith(['milk'], ['milk', 'all-listed'])).toBe(false);
    expect(conflictsWith(['milk', 'nuts'], ['nuts', 'milk', 'milk'])).toBe(false);
    expect(conflictsWith(['milk'], ['milk', 'nuts'])).toBe(true);
    expect(conflictsWith(['milk', 'soy'], ['milk', 'nuts'])).toBe(true);
  });

  it('shows an existing none as None, with keep ticked by default', async () => {
    const latte = product('latte', 'Latte', { attrs: [{ name: 'allergens', value: 'none' }] });
    const { container, changes } = await row({ plan: UPDATE_LATTE, products: [latte] });
    expect(container.textContent).toContain('The product says None now.');
    expect(labelled(container, 'Keep it').checked).toBe(true);
    expect(labelled(container, 'Use the import').checked).toBe(false);
    await click(labelled(container, 'Use the import'));
    expect(changes.at(-1)?.conflicts).toEqual({ allergens: 'draft' });
  });

  it('sees a conflict in a value past the 30th tag', async () => {
    const latte = product('latte', 'Latte', {
      preservedAttrs: [{ name: 'allergens', value: 'nuts' }],
    });
    const { container } = await row({ plan: UPDATE_LATTE, products: [latte] });
    expect(container.textContent).toContain('The product says Nuts now.');
  });

  it('shows no conflict while nothing is ticked', async () => {
    const latte = product('latte', 'Latte', { attrs: [{ name: 'allergens', value: 'nuts' }] });
    const { container } = await row({
      plan: UPDATE_LATTE,
      products: [latte],
      choice: { ...CHOICE, strictValues: {} },
    });
    expect(container.textContent).not.toContain('The product says');
  });

  it('names the radios of each row apart, even for two rows of the same title (F15)', async () => {
    const latte = product('latte', 'Latte', { attrs: [{ name: 'allergens', value: 'nuts' }] });
    mounted = await mount(
      <ul>
        {[0, 1].map((index) => (
          <ImportReviewRow
            key={index}
            index={index}
            row={draftRow()}
            plan={UPDATE_LATTE}
            choice={CHOICE}
            products={[latte]}
            strictFields={[ALLERGENS]}
            onChange={() => undefined}
          />
        ))}
      </ul>,
    );
    const names = [...mounted.container.querySelectorAll('input[type="radio"]')].map((radio) =>
      radio.getAttribute('name'),
    );
    expect(names).toHaveLength(4);
    expect(new Set(names).size).toBe(2);
  });
});

describe('what a draft row becomes (5.4, F13)', () => {
  const many = Array.from({ length: 12 }, (_unused, index) =>
    product(`cake-${index}`, `Cake ${index}`),
  );

  it('makes a matched row new with null, never an empty id', async () => {
    const { container, changes } = await row({
      plan: UPDATE_LATTE,
      products: [product('latte', 'Latte')],
    });
    expect(container.textContent).toContain('Updates Latte');
    await click(buttonNamed(container, 'Make it new'));
    expect(changes.at(-1)?.match).toBeNull();
    expect(changes.some((choice) => choice.match === '')).toBe(false);
  });

  it('a new row offers no Make it new', async () => {
    const { container } = await row({ plan: { kind: 'new', d: 'imp-latte' } });
    expect(container.textContent).toContain('A new product');
    expect(container.textContent).not.toContain('Make it new');
  });

  it('a row the plan makes new, matched by hand, goes back to the plan when made new (round 8 F1)', async () => {
    const { container, changes } = await row({
      plan: { kind: 'new', d: 'imp-latte' },
      choice: { ...CHOICE, match: 'tea' },
      products: [product('tea', 'Tea')],
    });
    expect(container.textContent).toContain('Updates Tea');
    await click(buttonNamed(container, 'Make it new'));
    expect(changes.at(-1)?.match).toBeUndefined();
  });

  it('a row the plan makes new that an earlier Apply made new by hand is made new with null (round 8 F1)', async () => {
    const { container, changes } = await row({
      plan: { kind: 'new', d: 'imp-latte', manual: 'imp-m' },
      choice: { ...CHOICE, match: 'tea' },
      products: [product('tea', 'Tea'), product('imp-m', 'Latte')],
    });
    await click(buttonNamed(container, 'Make it new'));
    expect(changes.at(-1)?.match).toBeNull();
  });

  it('a row stating its own id is never made new by hand (round 8 F1)', async () => {
    const stated = draftRow({ d: 'x-1' });
    const planned: ImportAction = { kind: 'update', d: 'x-1' };
    const asPlanned = await row({
      row: stated,
      plan: planned,
      products: [product('x-1', 'Latte'), product('tea', 'Tea')],
    });
    expect(asPlanned.container.textContent).toContain('Updates Latte');
    expect(asPlanned.container.textContent).not.toContain('Make it new');
    await mounted?.unmount();
    // A null match changes nothing: the row still updates its stated id.
    const madeNew = await row({
      row: stated,
      plan: planned,
      choice: { ...CHOICE, match: null },
      products: [product('x-1', 'Latte')],
    });
    expect(madeNew.container.textContent).toContain('Updates Latte');
    await mounted?.unmount();
    // Matched by hand elsewhere, "Make it new" takes it back to the stated id.
    const matched = await row({
      row: stated,
      plan: planned,
      choice: { ...CHOICE, match: 'tea' },
      products: [product('x-1', 'Latte'), product('tea', 'Tea')],
    });
    await click(buttonNamed(matched.container, 'Make it new'));
    expect(matched.changes.at(-1)?.match).toBeUndefined();
  });

  it('a row stating its own id, its product not listed, still updates that id with a null match (round 10 F5)', async () => {
    const { container } = await row({
      row: draftRow({ d: 'x-1' }),
      plan: { kind: 'update', d: 'x-1' },
      choice: { ...CHOICE, match: null },
      products: [product('tea', 'Tea')],
    });
    expect(container.textContent).toContain('Updates x-1');
    expect(container.textContent).not.toContain('A new product');
    expect(container.textContent).not.toContain('Make it new');
  });

  it('finds products by title or id, at most 8, and matches the one picked', async () => {
    const { container, changes } = await row({
      products: [...many, product('tea-1', 'Green tea')],
    });
    // No search, no list: the review stays light with a big catalog.
    expect(container.querySelectorAll('li li')).toHaveLength(0);
    await search(container, 'cake');
    expect(container.querySelectorAll('li li')).toHaveLength(8);
    await search(container, 'TEA-1');
    await click(buttonNamed(container, 'Update Green tea (tea-1)'));
    expect(changes.at(-1)?.match).toBe('tea-1');
    // The search is cleared once one is picked.
    expect(container.querySelectorAll('li li')).toHaveLength(0);
    await search(container, '   ');
    expect(container.querySelectorAll('li li')).toHaveLength(0);
  });

  it('notes that a product with variants keeps its own price (F14)', async () => {
    const latte = product('latte', 'Latte', {
      variants: [{ id: '1', price: '4', available: true, values: [] }],
    });
    const { container } = await row({ plan: UPDATE_LATTE, products: [latte] });
    expect(container.textContent).toContain('has variants: its price comes from them and stays 4');
    await mounted?.unmount();
    mounted = undefined;
    const plain = await row({ plan: UPDATE_LATTE, products: [product('latte', 'Latte')] });
    expect(plain.container.textContent).not.toContain('has variants');
  });

  it('says nothing about the variant price when the import reads the same amount (F6)', async () => {
    const latte = product('latte', 'Latte', {
      variants: [{ id: '1', price: '4', available: true, values: [] }],
    });
    const { container } = await row({
      row: draftRow({ price: '4.00' }),
      plan: UPDATE_LATTE,
      products: [latte],
    });
    expect(container.textContent).not.toContain('has variants');
  });

  it('compares unreadable prices as written: the same text is no change, another one is (D12)', async () => {
    const withPrice = (amount: string) =>
      product('latte', 'Latte', {
        price: { amount, currency: 'USD' },
        variants: [{ id: '1', price: amount, available: true, values: [] }],
      });
    const same = await row({
      row: draftRow({ price: 'about 4' }),
      plan: UPDATE_LATTE,
      products: [withPrice('about 4')],
    });
    expect(same.container.textContent).not.toContain('has variants');
    await mounted?.unmount();
    mounted = undefined;
    const other = await row({
      row: draftRow({ price: 'about 5' }),
      plan: UPDATE_LATTE,
      products: [withPrice('about 4')],
    });
    expect(other.container.textContent).toContain('has variants');
  });

  it('flags a low-confidence read and shows the evidence (F14)', async () => {
    const { container } = await row({ row: draftRow({ confidence: 0.5 }) });
    expect(container.textContent).toContain('check this one');
    expect(container.textContent).toContain('Read from: “contains milk, nuts”');
    await mounted?.unmount();
    mounted = undefined;
    const sure = await row({ row: draftRow({ confidence: 0.6 }) });
    expect(sure.container.textContent).not.toContain('check this one');
  });

  it('the skip box skips the row and takes it back', async () => {
    const { container, changes } = await row();
    await click(labelled(container, 'Skip'));
    expect(changes.at(-1)?.skip).toBe(true);
    await mounted?.unmount();
    mounted = undefined;
    const skipped = await row({ choice: { ...CHOICE, skip: true } });
    await click(labelled(skipped.container, 'Skip'));
    expect(skipped.changes.at(-1)?.skip).toBe(false);
  });

  it('a value the model read is never ticked for the merchant: every one says (confirm) (5.5)', async () => {
    const { container } = await row({
      row: { ...draftRow(), accepted: {} },
      choice: { ...CHOICE, strictValues: {} },
    });
    expect(labelled(container, 'Milk (confirm)').checked).toBe(false);
    expect(labelled(container, 'Nuts (confirm)').checked).toBe(false);
    // Nothing ticked: no "This list is complete" to tick yet, and nothing to untick.
    expect(container.textContent).not.toContain('This list is complete');
    expect(container.textContent).not.toContain('Untick all');
  });

  it('"Tick all n found" ticks every value read only after "Yes, they are right" (5.5)', async () => {
    const { container, changes } = await row({
      row: { ...draftRow(), accepted: {} },
      choice: { ...CHOICE, strictValues: {}, complete: [] },
    });
    await click(buttonNamed(container, 'Tick all 2 found'));
    // The first click only asks.
    expect(changes).toEqual([]);
    expect(container.textContent).toContain('Tick Milk, Nuts for Allergens?');
    await click(buttonNamed(container, 'Cancel'));
    expect(changes).toEqual([]);
    await click(buttonNamed(container, 'Tick all 2 found'));
    await click(buttonNamed(container, 'Yes, they are right'));
    expect(changes).toEqual([
      expect.objectContaining({ strictValues: { allergens: ['milk', 'nuts'] }, complete: [] }),
    ]);
  });

  it('a value ticked or unticked by hand ends a pending "Tick all" question (5.5)', async () => {
    mounted = await mount(<StatefulRow initial={{ ...CHOICE, strictValues: {}, complete: [] }} />);
    const { container } = mounted;
    await click(buttonNamed(container, 'Tick all 2 found'));
    expect(container.textContent).toContain('Tick Milk, Nuts for Allergens?');
    await click(labelled(container, 'Milk (confirm)'));
    await click(labelled(container, 'Nuts (confirm)'));
    expect(labelled(container, 'Milk (confirm)').checked).toBe(true);
    expect(labelled(container, 'Nuts (confirm)').checked).toBe(true);
    await click(labelled(container, 'Nuts (confirm)'));
    expect(labelled(container, 'Nuts (confirm)').checked).toBe(false);
    // The question does not come back: the merchant has to ask for it again.
    expect(container.textContent).not.toContain('Tick Milk, Nuts for Allergens?');
    expect(container.textContent).toContain('Tick all 2 found');
  });

  it('"Tick all" keeps what is ticked, takes back the complete mark, and is gone once all are ticked', async () => {
    const { container, changes } = await row({ choice: { ...CHOICE, complete: ['allergens'] } });
    await click(buttonNamed(container, 'Tick all 2 found'));
    await click(buttonNamed(container, 'Yes, they are right'));
    expect(changes.at(-1)).toEqual(
      expect.objectContaining({ strictValues: { allergens: ['milk', 'nuts'] }, complete: [] }),
    );
    await mounted?.unmount();
    mounted = undefined;
    const all = await row({ choice: { ...CHOICE, strictValues: { allergens: ['milk', 'nuts'] } } });
    expect(all.container.textContent).not.toContain('Tick all');
    // Still never ticked for the merchant.
    expect(labelled(all.container, 'This list is complete').checked).toBe(false);
  });

  it('"Untick all" clears the field and its complete mark, with no question', async () => {
    const { container, changes } = await row({
      choice: { ...CHOICE, strictValues: { allergens: ['milk', 'nuts'] }, complete: ['allergens'] },
    });
    await click(buttonNamed(container, 'Untick all'));
    expect(changes).toEqual([
      expect.objectContaining({ strictValues: { allergens: [] }, complete: [] }),
    ]);
  });

  it('a ticked value for a field the product leaves unknown is no conflict (5.4)', async () => {
    const latte = product('latte', 'Latte', { attrs: [{ name: 'origin', value: 'Italy' }] });
    const { container } = await row({
      plan: UPDATE_LATTE,
      products: [latte],
      choice: { ...CHOICE, strictValues: { allergens: ['milk', 'nuts'] } },
    });
    expect(container.textContent).not.toContain('The product says');
    expect(container.textContent).not.toContain('Keep it');
  });

  it('ticking a value takes back the complete mark', async () => {
    const { container, changes } = await row({ choice: { ...CHOICE, complete: ['allergens'] } });
    await click(labelled(container, 'Nuts'));
    expect(changes.at(-1)).toEqual(
      expect.objectContaining({ strictValues: { allergens: ['milk', 'nuts'] }, complete: [] }),
    );
  });
});
