// @vitest-environment happy-dom
import type { CatalogItemInput, FieldDefinition, ImportAction } from '@elisym/askr';
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { ImportPanel, productsWritten, rowsTwice } from '../src/components/ImportPanel';
import type { RowChoice } from '../src/components/ImportReviewRow';
import { ApiError } from '../src/lib/api';
import {
  MAX_FILE_BYTES,
  MAX_IMPORT_BYTES,
  MAX_IMPORT_FILES,
  importBytes,
} from '../src/lib/import-files';
import type {
  ApplyRow,
  DraftRow,
  ImportPlanRow,
  ImportView,
  StorefrontApi,
} from '../src/lib/storefront';
import {
  clearTabSignedIn,
  keepImportId,
  keptImportId,
  markTabSignedIn,
  tabSignedInStore,
} from '../src/lib/tab-session';
import type { CatalogSyncStatus } from '../src/lib/types';
import { type Mounted, buttonNamed, click, mount, settle } from './mount';

let mounted: Mounted | undefined;
afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
  sessionStorage.clear();
});

const STORE = 'a'.repeat(64);
const OTHER_STORE = 'b'.repeat(64);
const IMPORT_ID = 'i'.repeat(24);
const KEPT_KEY = `askr-admin:import:${STORE}`;
const SYNC_ID = 's'.repeat(16);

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

const PRODUCTS: CatalogItemInput[] = [
  product('latte', 'Latte', { attrs: [{ name: 'allergens', value: 'milk' }] }),
  product('tea', 'Tea'),
  product('gone', 'Gone', { visibility: 'hidden' }),
];

const LATTE_ROW: DraftRow = {
  item: {
    title: 'Latte',
    price: '4.5',
    topics: [],
    attrs: [{ name: 'allergens', values: ['milk', 'nuts'] }],
    sourceRef: { kind: 'row', file: 0, row: 1 },
  },
  // Read by the model: nothing comes ticked (5.5).
  accepted: {},
  source: 'Latte 4.50 allergens: milk; nuts?',
};

const SCONE_ROW: DraftRow = {
  item: {
    title: 'Scone',
    price: '3',
    topics: [],
    attrs: [],
    sourceRef: { kind: 'row', file: 0, row: 2 },
  },
  accepted: {},
};

function importView(overrides: Partial<ImportView> = {}): ImportView {
  return {
    id: IMPORT_ID,
    status: 'ready',
    error: null,
    cost: '0.01',
    expiresAt: 0,
    ahead: 0,
    lastApply: null,
    draft: { rows: [LATTE_ROW, SCONE_ROW], dropped: 0, files: [] },
    plan: [
      { kind: 'update', d: 'latte' },
      { kind: 'new', d: 'imp-scone' },
    ],
    ...overrides,
  };
}

const QUEUED = importView({ status: 'queued', draft: null, ahead: 2, plan: [] });

/** One answer of `import()`: a view, a failure, or a promise the test settles itself. */
type Answer = ImportView | Error | Promise<ImportView>;

/**
 * A storefront API whose `import()` answers from a script, one entry per read; the last entry
 * answers every read after it. Records every call.
 */
function fake(script: Answer[], overrides: Partial<StorefrontApi> = {}) {
  const uploads: Uint8Array[] = [];
  const applied: { rows: ApplyRow[]; replace: boolean }[] = [];
  const discarded: string[] = [];
  let reads = 0;
  /** Set by Apply: from then on the import reads applied, as the server closes it once synced. */
  let appliedNow = false;
  const api = {
    uploadFile: async (bytes: Uint8Array) => {
      uploads.push(bytes);
      return { id: 'u'.repeat(32), size: bytes.length, type: 'text/plain' };
    },
    createImport: async () => {
      appliedNow = false;
      return { id: IMPORT_ID };
    },
    import: async (): Promise<ImportView> => {
      if (appliedNow) {
        reads += 1;
        return importView({ status: 'applied', draft: null });
      }
      const answer = script[Math.min(reads, script.length - 1)];
      reads += 1;
      if (answer === undefined) {
        throw new Error('empty script');
      }
      if (answer instanceof Error) {
        throw answer;
      }
      return answer;
    },
    applyImport: async (_id: string, rows: ApplyRow[], replace: boolean) => {
      applied.push({ rows, replace });
      appliedNow = true;
      return { started: true, syncId: SYNC_ID };
    },
    discardImport: async (id: string) => {
      discarded.push(id);
      return { status: 'discarded' };
    },
    ...overrides,
  } as unknown as StorefrontApi;
  return { api, uploads, applied, discarded, reads: () => reads };
}

/** The store's catalog sync as `GET /store` reports it. */
function syncOf(
  state: CatalogSyncStatus['state'],
  syncId: string | null = SYNC_ID,
): CatalogSyncStatus {
  const diff = { created: [], updated: [], hidden: [], unchanged: [] };
  const base = { syncId, startedAt: 1, finishedAt: null };
  if (state === 'failed') {
    return { ...base, state, diff, error: 'relay refused' };
  }
  return { ...base, state, diff };
}

async function panel(
  api: StorefrontApi,
  options: {
    store?: string;
    reloaded?: () => void;
    readSync?: () => Promise<CatalogSyncStatus | null>;
  } = {},
) {
  mounted = await mount(
    <ImportPanel
      storefront={api}
      store={options.store ?? STORE}
      products={PRODUCTS}
      schemaFields={[ALLERGENS]}
      pollMs={1}
      onApplied={options.reloaded ?? (() => undefined)}
      readSync={options.readSync ?? (async () => syncOf('done'))}
    />,
  );
  return mounted.container;
}

const textOf = (container: HTMLElement) => container.textContent ?? '';

async function paste(container: HTMLElement, text: string) {
  const area = container.querySelector('textarea');
  if (!(area instanceof HTMLTextAreaElement)) {
    throw new Error('no paste area');
  }
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    setter?.call(area, text);
    area.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function pick(container: HTMLElement, files: File[]) {
  const input = container.querySelector('input[type="file"]');
  if (!(input instanceof HTMLInputElement)) {
    throw new Error('no file input');
  }
  Object.defineProperty(input, 'files', { value: files, configurable: true });
  await act(async () => {
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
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

/** A panel resumed on a kept import that reads ready at once. */
async function readyPanel(
  api: StorefrontApi,
  reloaded?: () => void,
  readSync?: () => Promise<CatalogSyncStatus | null>,
) {
  keepImportId(STORE, IMPORT_ID);
  const container = await panel(api, {
    ...(reloaded === undefined ? {} : { reloaded }),
    ...(readSync === undefined ? {} : { readSync }),
  });
  await settle(() => textOf(container).includes('2 products read'));
  return container;
}

describe('the import panel (5)', () => {
  it('uploads pasted text, waits in the queue, then applies what the merchant confirmed', async () => {
    let release: (view: ImportView) => void = () => undefined;
    const second = new Promise<ImportView>((resolve) => {
      release = resolve;
    });
    const { api, uploads, applied } = fake([QUEUED, second]);
    let reloaded = 0;
    const container = await panel(api, {
      reloaded: () => {
        reloaded += 1;
      },
    });
    await paste(container, 'Latte 4.50');
    await click(buttonNamed(container, 'Read these'));
    expect(new TextDecoder().decode(uploads[0])).toBe('Latte 4.50');
    expect(sessionStorage.getItem(KEPT_KEY)).toBe(IMPORT_ID);
    // The second read is held until the test lets it go: the queue is seen for sure.
    await settle(() => textOf(container).includes('2 imports ahead'));
    await act(async () => release(importView()));
    await settle(() => textOf(container).includes('2 products read'));
    // Nothing the model read is ticked: every value waits for the merchant (5.5).
    expect(box(container, 'Milk (confirm)').checked).toBe(false);
    expect(box(container, 'Nuts (confirm)').checked).toBe(false);
    expect(textOf(container)).toContain('From: Latte 4.50 allergens: milk; nuts?');
    // "Tick all" asks first; only "Yes, they are right" ticks them.
    await click(buttonNamed(container, 'Tick all 2 found'));
    expect(box(container, 'Milk (confirm)').checked).toBe(false);
    await click(buttonNamed(container, 'Yes, they are right'));
    expect(box(container, 'Milk (confirm)').checked).toBe(true);
    expect(box(container, 'Nuts (confirm)').checked).toBe(true);
    // "This list is complete" is never ticked for the merchant.
    expect(box(container, 'This list is complete').checked).toBe(false);
    // The product says milk now, the import milk and nuts: the merchant picks.
    await click(box(container, 'Use the import'));
    await click(box(container, 'This list is complete'));
    await click(buttonNamed(container, 'Apply'));
    await settle(() => applied.length > 0);
    expect(applied[0]).toEqual({
      rows: [
        {
          index: 0,
          decisions: {
            strictValues: { allergens: ['milk', 'nuts'] },
            complete: ['allergens'],
            conflicts: { allergens: 'draft' },
          },
        },
        { index: 1, decisions: { strictValues: {}, complete: [], conflicts: {} } },
      ],
      replace: false,
    });
    await settle(() => textOf(container).includes('The import is published.'));
    expect(reloaded).toBe(1);
    expect(sessionStorage.getItem(KEPT_KEY)).toBeNull();
  });

  it('keeps the import until it reads applied, while its sync runs (F1)', async () => {
    let sync = syncOf('running');
    let closed = false;
    const { api } = fake([importView()], {
      import: async () => (closed ? importView({ status: 'applied', draft: null }) : importView()),
      applyImport: async () => ({ started: true, syncId: SYNC_ID }),
    });
    let reloaded = 0;
    const container = await readyPanel(
      api,
      () => {
        reloaded += 1;
      },
      async () => sync,
    );
    await click(buttonNamed(container, 'Apply'));
    await settle(() => textOf(container).includes('Publishing the import'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Still publishing: the import is kept and its draft still shows.
    expect(sessionStorage.getItem(KEPT_KEY)).toBe(IMPORT_ID);
    expect(textOf(container)).toContain('2 products read');
    expect(buttonNamed(container, 'Publishing...').disabled).toBe(true);
    expect(reloaded).toBe(0);
    sync = syncOf('done');
    closed = true;
    await settle(() => textOf(container).includes('The import is published.'));
    expect(sessionStorage.getItem(KEPT_KEY)).toBeNull();
    expect(reloaded).toBe(1);
  });

  it.each([
    ['failed', () => syncOf('failed')],
    ['ended with the import still ready', () => syncOf('done')],
    ['replaced by another sync', () => syncOf('done', 'other-sync')],
  ])(
    'a sync that %s says publishing failed, the draft and choices kept (F1)',
    async (_how, readSync) => {
      const applied: ApplyRow[][] = [];
      const { api } = fake([importView()], {
        applyImport: async (_id: string, rows: ApplyRow[]) => {
          applied.push(rows);
          return { started: true, syncId: SYNC_ID };
        },
      });
      const container = await readyPanel(api, undefined, async () => readSync());
      await click(box(container, 'Nuts (confirm)'));
      await click(buttonNamed(container, 'Apply'));
      await settle(() => textOf(container).includes('Publishing failed: apply again.'));
      expect(sessionStorage.getItem(KEPT_KEY)).toBe(IMPORT_ID);
      expect(textOf(container)).toContain('2 products read');
      expect(textOf(container)).not.toContain('Publishing the import');
      expect(box(container, 'Nuts (confirm)').checked).toBe(true);
      // Apply again sends the very choices kept.
      await click(buttonNamed(container, 'Apply'));
      await settle(() => applied.length === 2);
      expect(applied[1]).toEqual(applied[0]);
    },
  );

  it('a sync seen ended once is looked at again before it counts as failed (F1)', async () => {
    let looks = 0;
    const { api } = fake([importView()], {
      // The server records the end a moment before it closes the import.
      import: async () => {
        looks += 1;
        return looks > 2 ? importView({ status: 'applied', draft: null }) : importView();
      },
      applyImport: async () => ({ started: true, syncId: SYNC_ID }),
    });
    keepImportId(STORE, IMPORT_ID);
    const container = await panel(api, { readSync: async () => syncOf('done') });
    await settle(() => textOf(container).includes('2 products read'));
    await click(buttonNamed(container, 'Apply'));
    await settle(() => textOf(container).includes('The import is published.'));
    expect(textOf(container)).not.toContain('Publishing failed');
  });

  it('counts only shown products the import does not update as hidden by a replace (F8)', async () => {
    const { api, applied } = fake([importView()]);
    const container = await readyPanel(api);
    // Latte is updated; Tea is hidden by a replace; Gone is hidden already and not counted.
    expect(textOf(container)).toContain('hides 1 product not in this import');
    // A skipped row updates nothing: Latte would be hidden too.
    await click(box(container, 'Skip'));
    expect(textOf(container)).toContain('hides 2 products not in this import');
    await click(box(container, 'Skip'));
    expect(textOf(container)).toContain('hides 1 product not in this import');
    // Made new, the row updates nothing either.
    await click(buttonNamed(container, 'Make it new'));
    expect(textOf(container)).not.toContain('Make it new');
    expect(textOf(container)).toContain('hides 2 products not in this import');
    await click(box(container, 'Replace the whole catalog'));
    await click(box(container, 'Skip'));
    await click(buttonNamed(container, 'Apply'));
    await settle(() => applied.length > 0);
    expect(applied[0]?.replace).toBe(true);
    expect(applied[0]?.rows[0]).toEqual(
      expect.objectContaining({ index: 0, skip: true, match: null }),
    );
    expect(applied[0]?.rows[1]).not.toHaveProperty('skip');
    expect(applied[0]?.rows[1]).not.toHaveProperty('match');
  });

  it('a row made new again counts the product it wrote on an earlier Apply as updated (round 7 F4)', async () => {
    // Tea stands for the product an earlier Apply of this import wrote for row 0 made new.
    const { api } = fake([
      importView({
        plan: [
          { kind: 'update', d: 'latte', manual: 'tea' },
          { kind: 'new', d: 'imp-scone' },
        ],
      }),
    ]);
    const container = await readyPanel(api);
    // Row 0 starts made new again (round 8 F2): it updates Tea, and a replace hides Latte alone.
    expect(textOf(container)).toContain('Updates Tea');
    expect(textOf(container)).not.toContain('Make it new');
    expect(textOf(container)).toContain('hides 1 product not in this import');
  });

  it('a new import after Apply starts with Replace off', async () => {
    const { api } = fake([importView()]);
    const container = await readyPanel(api);
    await click(box(container, 'Replace the whole catalog'));
    await click(buttonNamed(container, 'Apply'));
    await settle(() => textOf(container).includes('The import is published.'));
    await paste(container, 'More');
    await click(buttonNamed(container, 'Read these'));
    await settle(() => textOf(container).includes('2 products read'));
    expect(box(container, 'Replace the whole catalog').checked).toBe(false);
  });

  it('sends one Apply for two presses before it re-renders', async () => {
    const { api, applied } = fake([importView()]);
    const container = await readyPanel(api);
    const apply = buttonNamed(container, 'Apply');
    await act(async () => {
      apply.click();
      apply.click();
    });
    await settle(() => textOf(container).includes('The import is published.'));
    expect(applied).toHaveLength(1);
  });

  it('discards, forgets the import and offers a new one', async () => {
    const { api, discarded } = fake([importView()]);
    const container = await readyPanel(api);
    await click(buttonNamed(container, 'Discard'));
    await settle(() => textOf(container).includes('Import discarded.'));
    expect(discarded).toEqual([IMPORT_ID]);
    expect(sessionStorage.getItem(KEPT_KEY)).toBeNull();
    expect(container.querySelector('textarea')).not.toBeNull();
  });

  it('keeps a failed discard and says why', async () => {
    const { api } = fake([importView()], {
      discardImport: async () => {
        throw new ApiError(500, 'unexpected');
      },
    });
    const container = await readyPanel(api);
    await click(buttonNamed(container, 'Discard'));
    await settle(() => textOf(container).includes('unexpected answer'));
    expect(sessionStorage.getItem(KEPT_KEY)).toBe(IMPORT_ID);
    expect(textOf(container)).toContain('2 products read');
  });

  it('resumes the kept import of this store only', async () => {
    const { api, reads } = fake([importView()]);
    keepImportId(STORE, IMPORT_ID);
    const other = await panel(api, { store: OTHER_STORE });
    expect(other.querySelector('textarea')).not.toBeNull();
    expect(reads()).toBe(0);
    await mounted?.unmount();
    mounted = undefined;
    const container = await panel(api);
    await settle(() => textOf(container).includes('2 products read'));
    expect(reads()).toBeGreaterThan(0);
  });

  it('stops polling once unmounted', async () => {
    const { api, reads } = fake([QUEUED]);
    keepImportId(STORE, IMPORT_ID);
    const container = await panel(api);
    await settle(() => textOf(container).includes('imports ahead'));
    await mounted?.unmount();
    mounted = undefined;
    const atUnmount = reads();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(reads()).toBe(atUnmount);
  });

  it.each([
    ['a running import', () => Promise.resolve(QUEUED)],
    ['a gone import', () => Promise.reject(new ApiError(404, 'not_found'))],
    ['a read that did not get through', () => Promise.reject(new Error('offline'))],
  ])(
    'unmounted during its first read, %s changes nothing and reads no more (P9)',
    async (_name, answer) => {
      let settleRead: () => void = () => undefined;
      const pending = new Promise<ImportView>((resolve, reject) => {
        settleRead = () => {
          answer().then(resolve, reject);
        };
      });
      const { api, reads } = fake([pending, importView()]);
      keepImportId(STORE, IMPORT_ID);
      await panel(api);
      await settle(() => reads() === 1);
      await mounted?.unmount();
      mounted = undefined;
      settleRead();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(reads()).toBe(1);
      // A gone import would have been forgotten by the tab; unmounted, it stays kept.
      expect(sessionStorage.getItem(KEPT_KEY)).toBe(IMPORT_ID);
    },
  );

  it('keeps polling after a read that did not get through (F6)', async () => {
    const { api } = fake([new Error('offline'), importView()]);
    keepImportId(STORE, IMPORT_ID);
    const container = await panel(api);
    await settle(() => textOf(container).includes('2 products read'));
    // The error went with the read that worked.
    expect(textOf(container)).not.toContain('offline');
  });

  it('shows the error of a read that did not get through, with Start over', async () => {
    let fail = true;
    const { api } = fake([importView()], {
      import: async () => {
        if (fail) {
          throw new Error('offline');
        }
        return importView();
      },
    });
    keepImportId(STORE, IMPORT_ID);
    const container = await panel(api);
    await settle(() => textOf(container).includes('offline'));
    expect(buttonNamed(container, 'Start over')).toBeDefined();
    fail = false;
    await settle(() => textOf(container).includes('2 products read'));
  });

  it('a read of the last import that lands after a new one began shows nothing of it (round 5 F6)', async () => {
    const NEXT_ID = 'n'.repeat(24);
    let staleReads = 0;
    let settleStale: (view: ImportView) => void = () => undefined;
    const stale = new Promise<ImportView>((resolve) => {
      settleStale = resolve;
    });
    const appliedTo: { id: string; rows: ApplyRow[] }[] = [];
    const { api } = fake([importView()], {
      createImport: async () => ({ id: NEXT_ID }),
      import: async (id: string) => {
        if (id === NEXT_ID) {
          return importView({
            id: NEXT_ID,
            draft: { rows: [SCONE_ROW], dropped: 0, files: [] },
            plan: [{ kind: 'new', d: 'imp-scone' }],
          });
        }
        staleReads += 1;
        if (staleReads === 1) {
          throw new Error('offline');
        }
        return stale;
      },
      applyImport: async (id: string, rows: ApplyRow[]) => {
        appliedTo.push({ id, rows });
        return { started: true, syncId: SYNC_ID };
      },
    });
    keepImportId(STORE, IMPORT_ID);
    const container = await panel(api);
    await settle(() => staleReads === 2);
    // The retry of the last import is still on its way when the merchant starts over.
    await click(buttonNamed(container, 'Start over'));
    await paste(container, 'Scone 3');
    await click(buttonNamed(container, 'Read these'));
    await settle(() => textOf(container).includes('1 product read'));
    await act(async () => {
      settleStale(importView());
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(textOf(container)).toContain('1 product read');
    expect(textOf(container)).not.toContain('2 products read');
    await click(buttonNamed(container, 'Apply'));
    expect(appliedTo).toHaveLength(1);
    expect(appliedTo[0]?.id).toBe(NEXT_ID);
    expect(appliedTo[0]?.rows.map((row) => row.index)).toEqual([0]);
  });

  it('forgets an import the server no longer has', async () => {
    const { api } = fake([new ApiError(404, 'not_found')]);
    keepImportId(STORE, IMPORT_ID);
    const container = await panel(api);
    await settle(() => textOf(container).includes('That import is gone'));
    expect(sessionStorage.getItem(KEPT_KEY)).toBeNull();
    expect(container.querySelector('textarea')).not.toBeNull();
  });

  it.each([
    ['applied', importView({ status: 'applied', draft: null }), 'applied already'],
    ['discarded', importView({ status: 'discarded', draft: null }), 'was discarded'],
    ['expired', importView({ status: 'expired', draft: null }), 'expired before'],
    ['ready with no draft', importView({ draft: null }), 'draft could not be read'],
    ['failed', importView({ status: 'failed', error: 'budget', draft: null }), 'budget ran out'],
    [
      'failed at its own cap',
      importView({ status: 'failed', error: 'job_cap', draft: null }),
      'reached its own spending limit before it read anything',
    ],
    [
      'failed on a page too large',
      importView({ status: 'failed', error: 'too_large', draft: null }),
      'A page of this file is too large to read at once. Split the file into smaller parts.',
    ],
    [
      'failed on a photo above its cap',
      importView({ status: 'failed', error: 'image_too_large', draft: null }),
      'This import’s limit is too low to read a photo. Ask the Askr operator.',
    ],
    [
      'failed on a page still cut',
      importView({ status: 'failed', error: 'page_cut', draft: null }),
      'Some pages or photos hold more products than can be read at once: split them, or photograph half a page at a time.',
    ],
    [
      'failed on a cap too low for a full answer',
      importView({ status: 'failed', error: 'cap_too_low', draft: null }),
      'This import’s limit is too low to read this file. Ask the Askr operator.',
    ],
  ])('an import %s says so and starts over (F6)', async (_state, read, text) => {
    const { api } = fake([read]);
    keepImportId(STORE, IMPORT_ID);
    const container = await panel(api);
    await settle(() => textOf(container).includes(text));
    expect(container.querySelector('textarea')).toBeNull();
    await click(buttonNamed(container, 'Start over'));
    expect(container.querySelector('textarea')).not.toBeNull();
    expect(sessionStorage.getItem(KEPT_KEY)).toBeNull();
  });

  it('lists the files it could not read (F7)', async () => {
    const draft = {
      rows: [LATTE_ROW],
      dropped: 0,
      files: [
        { index: 0, units: 3, images: 0 },
        { index: 1, units: 0, images: 0, error: 'too_many_pages' },
        { index: 2, units: 0, images: 0, error: 'something_new' },
      ],
    };
    const { api } = fake([importView({ draft })]);
    keepImportId(STORE, IMPORT_ID);
    const container = await panel(api);
    await settle(() => textOf(container).includes('1 product read'));
    expect(textOf(container)).toContain('File 2 has more than 10 pages');
    expect(textOf(container)).toContain('File 3 could not be read.');
    expect(textOf(container)).not.toContain('File 1 ');
  });

  it('says which file an import that stopped part way read only in part, and which it did not read (5.8)', async () => {
    const draft = {
      rows: [LATTE_ROW],
      dropped: 0,
      files: [
        { index: 0, units: 3, images: 0, error: 'job_cap' },
        { index: 1, units: 0, images: 0, error: 'not_read' },
        { index: 2, units: 2, images: 0, error: 'budget' },
        { index: 3, units: 2, images: 0, error: 'page_too_large' },
        { index: 4, units: 0, images: 1, error: 'image_too_large' },
        { index: 5, units: 0, images: 1, error: 'cap_too_low' },
        { index: 6, units: 0, images: 1, error: 'page_cut' },
      ],
    };
    const { api } = fake([importView({ draft })]);
    keepImportId(STORE, IMPORT_ID);
    const container = await panel(api);
    await settle(() => textOf(container).includes('1 product read'));
    expect(textOf(container)).toContain(
      'File 1 was read only in part: this import reached its own spending limit. Apply what was read, or import the rest separately.',
    );
    expect(textOf(container)).toContain('File 2 was not read: the import stopped before it.');
    expect(textOf(container)).toContain('File 3 was read only in part: this month');
    expect(textOf(container)).toContain(
      'File 4 has a page too large to read at once, so some of its pages could not be read.',
    );
    expect(textOf(container)).toContain(
      'File 5 was read only in part: this import’s limit is too low to read a photo. Ask the Askr operator.',
    );
    expect(textOf(container)).toContain(
      'File 6 was read only in part: this import’s limit is too low to read this file. Ask the Askr operator.',
    );
    expect(textOf(container)).toContain(
      'File 7 was read only in part: some pages or photos hold more products than can be read at once. Split them, or photograph half a page at a time.',
    );
  });

  it.each([
    'page_too_large',
    'image_too_large',
    'cap_too_low',
    'page_cut',
    'job_cap',
    'budget',
    'not_read',
  ])('a draft with a file marked %s cannot replace the whole catalog (5.8)', async (error) => {
    const draft = {
      rows: [LATTE_ROW],
      dropped: 0,
      files: [{ index: 0, units: 3, images: 0, error }],
    };
    const { api, applied } = fake([importView({ draft })]);
    keepImportId(STORE, IMPORT_ID);
    const container = await panel(api);
    await settle(() => textOf(container).includes('1 product read'));
    const replace = box(container, 'Replace the whole catalog');
    expect(replace.disabled).toBe(true);
    expect(replace.checked).toBe(false);
    expect(textOf(container)).toContain(
      'This draft is partial: replacing the catalog would hide products it did not read.',
    );
    await click(buttonNamed(container, 'Apply'));
    await settle(() => applied.length > 0);
    expect(applied[0]?.replace).toBe(false);
  });

  it('a draft whose files were read whole, or not at all, can replace the catalog', async () => {
    const draft = {
      rows: [LATTE_ROW],
      dropped: 0,
      files: [
        { index: 0, units: 3, images: 0 },
        { index: 1, units: 0, images: 0, error: 'bad_type' },
      ],
    };
    const { api } = fake([importView({ draft })]);
    keepImportId(STORE, IMPORT_ID);
    const container = await panel(api);
    await settle(() => textOf(container).includes('1 product read'));
    expect(box(container, 'Replace the whole catalog').disabled).toBe(false);
    expect(textOf(container)).not.toContain('This draft is partial');
  });

  it('a Replace ticked on a whole draft is not carried to a partial draft read next in the same panel', async () => {
    const partialDraft = {
      rows: [LATTE_ROW],
      dropped: 0,
      files: [{ index: 0, units: 3, images: 0, error: 'page_cut' }],
    };
    const { api, applied, discarded } = fake([
      importView(),
      importView(),
      importView({ draft: partialDraft }),
    ]);
    const container = await readyPanel(api);
    const readAnother = async (read: string) => {
      await click(box(container, 'Replace the whole catalog'));
      expect(box(container, 'Replace the whole catalog').checked).toBe(true);
      const before = discarded.length;
      await click(buttonNamed(container, 'Discard'));
      await settle(() => discarded.length > before && container.querySelector('textarea') !== null);
      await paste(container, 'Latte 4');
      await click(buttonNamed(container, 'Read these'));
      await settle(() => textOf(container).includes(read));
    };
    // A whole draft read next starts with Replace unticked.
    await readAnother('2 products read');
    expect(box(container, 'Replace the whole catalog').checked).toBe(false);
    // So does a partial one, which cannot tick it at all.
    await readAnother('1 product read');
    const replace = box(container, 'Replace the whole catalog');
    expect(replace.checked).toBe(false);
    expect(replace.disabled).toBe(true);
    await click(buttonNamed(container, 'Apply'));
    await settle(() => applied.length > 0);
    expect(applied[0]?.replace).toBe(false);
  });

  it('says why the server refused to replace the catalog with a partial draft', async () => {
    const { api } = fake([importView()], {
      applyImport: async () => {
        throw new ApiError(400, 'partial_replace');
      },
    });
    const container = await readyPanel(api);
    await click(box(container, 'Replace the whole catalog'));
    await click(buttonNamed(container, 'Apply'));
    await settle(() => textOf(container).includes('This draft is partial'));
  });

  it('flags the rows Apply refused, by index (F7)', async () => {
    const { api } = fake([importView()], {
      applyImport: async () => {
        throw new ApiError(400, 'import_rows', { problems: [{ index: 1, error: 'no_price' }] });
      },
    });
    const container = await readyPanel(api);
    await click(buttonNamed(container, 'Apply'));
    await settle(() => container.querySelector('[role="alert"]') !== null);
    const flagged = [...container.querySelectorAll('li.card')];
    expect(flagged[0]?.querySelector('[role="alert"]')).toBeNull();
    expect(flagged[1]?.querySelector('[role="alert"]')?.textContent).toContain(
      'A new product needs a price',
    );
    expect(textOf(container)).toContain('Fix or skip the rows shown');
    expect(sessionStorage.getItem(KEPT_KEY)).toBe(IMPORT_ID);
  });

  it.each([
    ['no_such_product', 'The product it updates is not in your catalog any more'],
    ['same_product_twice', 'Another row updates the same product'],
    ['value_not_in_draft', 'A ticked value is not one the import read'],
    ['no_price', 'A new product needs a price'],
    ['d_taken', 'Its new ID is one a product you have already uses'],
    ['strict_lost', 'The product it updates lost part of a safety field'],
    ['something_new', 'This row cannot be applied.'],
  ])('says why Apply refused a row for %s', async (code, message) => {
    const { api } = fake([importView()], {
      applyImport: async () => {
        throw new ApiError(400, 'import_rows', { problems: [{ index: 0, error: code }] });
      },
    });
    const container = await readyPanel(api);
    await click(buttonNamed(container, 'Apply'));
    await settle(() => container.querySelector('li.card [role="alert"]') !== null);
    expect(container.querySelector('li.card [role="alert"]')?.textContent).toContain(message);
  });

  it('flags a row the plan has updating a product an earlier row updates (B10)', async () => {
    const twice = importView({
      draft: { rows: [LATTE_ROW, LATTE_ROW], dropped: 0, files: [] },
      plan: [
        { kind: 'update', d: 'latte' },
        { kind: 'update', d: 'latte', problem: 'same_product_twice' },
      ],
    });
    const { api } = fake([twice]);
    const container = await readyPanel(api);
    const rows = () => [...container.querySelectorAll('li.card')];
    expect(rows()[0]?.querySelector('[role="alert"]')).toBeNull();
    expect(rows()[1]?.querySelector('[role="alert"]')?.textContent).toContain(
      'Another row updates the same product',
    );
    // Made new, the row no longer follows the plan: nothing to flag.
    const second = rows()[1];
    if (!(second instanceof HTMLElement)) {
      throw new Error('no second row');
    }
    await click(buttonNamed(second, 'Make it new'));
    expect(rows()[1]?.querySelector('[role="alert"]')).toBeNull();
  });

  it('says an import closed meanwhile cannot be applied (F17)', async () => {
    let closed = false;
    const { api } = fake([importView()], {
      import: async () => {
        if (closed) {
          throw new Error('offline');
        }
        return importView();
      },
      applyImport: async () => {
        closed = true;
        throw new ApiError(409, 'not_ready');
      },
    });
    const container = await readyPanel(api);
    await click(buttonNamed(container, 'Apply'));
    await settle(() => textOf(container).includes('cannot be applied any more'));
    expect(textOf(container)).not.toContain('catalog is still loading');
  });

  it('reads an import closed meanwhile again after Apply is refused (F17)', async () => {
    let applied = false;
    const { api } = fake([importView()], {
      import: async () => (applied ? importView({ status: 'applied', draft: null }) : importView()),
      applyImport: async () => {
        applied = true;
        throw new ApiError(409, 'not_ready');
      },
    });
    const container = await readyPanel(api);
    await click(buttonNamed(container, 'Apply'));
    await settle(() => textOf(container).includes('applied already'));
    expect(buttonNamed(container, 'Start over')).toBeDefined();
    // The re-read that went through does not wipe why Apply was refused.
    expect(textOf(container)).toContain('cannot be applied any more');
  });

  it('a store still loading on the server is asked to apply again later', async () => {
    const { api } = fake([importView()], {
      applyImport: async () => {
        throw new ApiError(503, 'not_ready');
      },
    });
    const container = await readyPanel(api);
    await click(buttonNamed(container, 'Apply'));
    await settle(() => textOf(container).includes('Apply again in a minute'));
  });

  it('counts pasted text with the files against the cap of 10 (F16)', async () => {
    const { api, uploads } = fake([importView()]);
    const container = await panel(api);
    const files = Array.from(
      { length: MAX_IMPORT_FILES },
      (_unused, index) => new File(['x'], `menu-${index}.txt`, { type: 'text/plain' }),
    );
    await pick(container, files);
    expect(textOf(container)).not.toContain('at most 10 files');
    expect(buttonNamed(container, 'Read these').disabled).toBe(false);
    await paste(container, 'Tea 2');
    expect(textOf(container)).toContain('at most 10 files');
    expect(textOf(container)).toContain('you have 11');
    expect(buttonNamed(container, 'Read these').disabled).toBe(true);
    await paste(container, '');
    await pick(container, [...files, new File(['x'], 'eleven.txt')]);
    expect(textOf(container)).toContain('you have 11');
    expect(buttonNamed(container, 'Read these').disabled).toBe(true);
    expect(uploads).toHaveLength(0);
  });

  it('refuses over 40 MB in all before uploading anything', async () => {
    const { api, uploads } = fake([importView()]);
    const container = await panel(api);
    const chunk = 14 * 1024 * 1024;
    await pick(container, [
      new File([new Uint8Array(chunk)], 'a.pdf'),
      new File([new Uint8Array(chunk)], 'b.pdf'),
      new File([new Uint8Array(chunk)], 'c.pdf'),
    ]);
    await click(buttonNamed(container, 'Read these'));
    await settle(() => textOf(container).includes('Use at most 40 MB in all.'));
    expect(uploads).toHaveLength(0);
    expect(sessionStorage.getItem(KEPT_KEY)).toBeNull();
  });
});

const choice = (overrides: Partial<RowChoice> = {}): RowChoice => ({
  skip: false,
  match: undefined,
  strictValues: {},
  complete: [],
  conflicts: {},
  ...overrides,
});

describe('the import panel after a reload and around Apply (round 3)', () => {
  it('a reload mid-publish shows it publishing, Apply and Discard disabled, then applied (F2)', async () => {
    let closed = false;
    let syncId: string | null = null;
    const { api } = fake([importView()], {
      import: async () =>
        closed
          ? importView({ status: 'applied', draft: null })
          : importView({ lastApply: 'running' }),
    });
    keepImportId(STORE, IMPORT_ID);
    const container = await panel(api, {
      readSync: async () => (closed ? syncOf('done', syncId) : syncOf('running', syncId)),
    });
    await settle(() => textOf(container).includes('Publishing the import'));
    expect(buttonNamed(container, 'Publishing...').disabled).toBe(true);
    expect(buttonNamed(container, 'Discard').disabled).toBe(true);
    syncId = 'any-sync';
    closed = true;
    await settle(() => textOf(container).includes('The import is published.'));
  });

  it('a reload after a failed Apply says so, the draft kept to apply again (F2)', async () => {
    const { api } = fake([importView({ lastApply: 'failed' })]);
    const container = await readyPanel(api);
    await settle(() => textOf(container).includes('Publishing failed: apply again.'));
    expect(textOf(container)).not.toContain('Publishing the import');
    expect(buttonNamed(container, 'Apply').disabled).toBe(false);
  });

  it('a reload after a failed Apply shows a row it made new as made new, updating its earlier write (round 8 F2)', async () => {
    // Tea stands for the product the failed Apply wrote for row 0 made new; the plan now pairs
    // the row with Latte by title.
    const { api, applied } = fake([
      importView({
        lastApply: 'failed',
        plan: [
          { kind: 'update', d: 'latte', manual: 'tea' },
          { kind: 'new', d: 'imp-scone' },
        ],
      }),
    ]);
    const container = await readyPanel(api);
    await settle(() => textOf(container).includes('Publishing failed: apply again.'));
    expect(textOf(container)).toContain('Updates Tea');
    expect(textOf(container)).not.toContain('Updates Latte');
    expect(textOf(container)).not.toContain('Make it new');
    await click(buttonNamed(container, 'Apply'));
    await settle(() => applied.length > 0);
    expect(applied[0]?.rows[0]).toEqual(expect.objectContaining({ index: 0, match: null }));
    expect(applied[0]?.rows[1]).not.toHaveProperty('match');
  });

  it('a reload during publishing, then a failed sync: a row whose earlier write is listed updates it, not the plan product (round 9)', async () => {
    // Read during publishing, the plan names no earlier write yet: row 0's choice stays as
    // planned. The sync then fails having published row 0's product made new (Tea stands for
    // it): the plan read again names it, and pairs the row with Latte by title.
    let reads = 0;
    const { api, applied } = fake([importView()], {
      import: async () => {
        reads += 1;
        return reads === 1
          ? importView({ lastApply: 'running' })
          : importView({
              lastApply: 'failed',
              plan: [
                { kind: 'update', d: 'latte', manual: 'tea' },
                { kind: 'new', d: 'imp-scone' },
              ],
            });
      },
      applyImport: async (_id: string, rows: ApplyRow[], replace: boolean) => {
        applied.push({ rows, replace });
        return { started: true, syncId: SYNC_ID };
      },
    });
    keepImportId(STORE, IMPORT_ID);
    const container = await panel(api, { readSync: async () => syncOf('failed', 'any-sync') });
    await settle(() => textOf(container).includes('Publishing failed: apply again.'));
    expect(textOf(container)).toContain('Updates Tea');
    expect(textOf(container)).not.toContain('Updates Latte');
    expect(textOf(container)).not.toContain('Make it new');
    // Tea is written, Latte is not: a replace would hide Latte.
    expect(textOf(container)).toContain('hides 1 product not in this import');
    await click(buttonNamed(container, 'Apply'));
    await settle(() => applied.length > 0);
    // The default choice goes as it is: the server updates Tea for it (round 9).
    expect(applied[0]?.rows[0]).not.toHaveProperty('match');
  });

  it('a ready read with no Apply shows neither (F2)', async () => {
    const { api } = fake([importView()]);
    const container = await readyPanel(api);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(textOf(container)).not.toContain('Publishing');
  });

  it('a sync that reads failed at the first look fails at once, and the catalog is read again (D1, D4)', async () => {
    let looks = 0;
    let reloaded = 0;
    const { api } = fake([importView()], {
      import: async () => importView(),
      applyImport: async () => ({ started: true, syncId: SYNC_ID }),
    });
    const container = await readyPanel(
      api,
      () => {
        reloaded += 1;
      },
      async () => {
        looks += 1;
        return syncOf('failed');
      },
    );
    await click(buttonNamed(container, 'Apply'));
    await settle(() => textOf(container).includes('Publishing failed: apply again.'));
    expect(looks).toBe(1);
    expect(reloaded).toBe(1);
  });

  it('an Apply whose 202 named no sync takes any sync of the store as its own (D3)', async () => {
    let closed = false;
    const { api } = fake([importView()], {
      import: async () => (closed ? importView({ status: 'applied', draft: null }) : importView()),
      applyImport: async () => ({ started: true }),
    });
    const container = await readyPanel(api, undefined, async () => syncOf('running', 'other'));
    await click(buttonNamed(container, 'Apply'));
    await settle(() => textOf(container).includes('Publishing the import'));
    await new Promise((resolve) => setTimeout(resolve, 30));
    // Running under another id is still this Apply's sync: no failure.
    expect(textOf(container)).not.toContain('Publishing failed');
    expect(textOf(container)).toContain('Publishing the import');
    closed = true;
    await settle(() => textOf(container).includes('The import is published.'));
  });

  it('reads the plan again once publishing failed (F7)', async () => {
    let applied = false;
    const fresh = importView({
      plan: [
        { kind: 'update', d: 'latte' },
        { kind: 'update', d: 'tea' },
      ],
    });
    const { api } = fake([importView()], {
      import: async () => (applied ? fresh : importView()),
      applyImport: async () => {
        applied = true;
        return { started: true, syncId: SYNC_ID };
      },
    });
    const container = await readyPanel(api, undefined, async () => syncOf('failed'));
    expect(textOf(container)).toContain('hides 1 product not in this import');
    await click(buttonNamed(container, 'Apply'));
    await settle(() => textOf(container).includes('Publishing failed: apply again.'));
    // Scone now updates Tea: a replace hides nothing.
    expect(textOf(container)).toContain('hides 0 products not in this import');
  });

  it('a read that is no longer ready while publishing ends it and shows how the import ended (D7)', async () => {
    let applied = false;
    const { api } = fake([importView()], {
      import: async () =>
        applied ? importView({ status: 'discarded', draft: null }) : importView(),
      applyImport: async () => {
        applied = true;
        return { started: true, syncId: SYNC_ID };
      },
    });
    const container = await readyPanel(api, undefined, async () => syncOf('running'));
    await click(buttonNamed(container, 'Apply'));
    await settle(() => textOf(container).includes('This import was discarded.'));
    expect(textOf(container)).not.toContain('Publishing the import');
  });

  it('a good look while publishing clears the error of one that did not get through (D15)', async () => {
    let failing = false;
    const { api } = fake([importView()], {
      import: async () => {
        if (failing) {
          throw new ApiError(503, 'not_ready', {});
        }
        return importView();
      },
      applyImport: async () => {
        failing = true;
        return { started: true, syncId: SYNC_ID };
      },
    });
    const container = await readyPanel(api, undefined, async () => syncOf('running'));
    await click(buttonNamed(container, 'Apply'));
    await settle(() => textOf(container).includes('still loading on the server'));
    failing = false;
    await settle(() => !textOf(container).includes('still loading on the server'));
    expect(textOf(container)).toContain('Publishing the import');
  });

  it('Discard is disabled while publishing (D10)', async () => {
    const { api } = fake([importView()], {
      import: async () => importView(),
    });
    const container = await readyPanel(api, undefined, async () => syncOf('running'));
    await click(buttonNamed(container, 'Apply'));
    await settle(() => textOf(container).includes('Publishing the import'));
    expect(buttonNamed(container, 'Discard').disabled).toBe(true);
  });

  it('row problems of a refused Apply are cleared by one that goes through (D8)', async () => {
    let refuse = true;
    const { api } = fake([importView()], {
      import: async () => importView(),
      applyImport: async () => {
        if (refuse) {
          throw new ApiError(400, 'import_rows', { problems: [{ index: 1, error: 'no_price' }] });
        }
        return { started: true, syncId: SYNC_ID };
      },
    });
    const container = await readyPanel(api, undefined, async () => syncOf('running'));
    await click(buttonNamed(container, 'Apply'));
    await settle(() => textOf(container).includes('A new product needs a price'));
    refuse = false;
    await click(buttonNamed(container, 'Apply'));
    await settle(() => textOf(container).includes('Publishing the import'));
    expect(textOf(container)).not.toContain('A new product needs a price');
  });

  it('a skipped first row lifts the planned warning on the second (D6, F5)', async () => {
    const twice = importView({
      draft: { rows: [LATTE_ROW, LATTE_ROW], dropped: 0, files: [] },
      plan: [
        { kind: 'update', d: 'latte' },
        { kind: 'update', d: 'latte', problem: 'same_product_twice' },
      ],
    });
    const { api } = fake([twice]);
    const container = await readyPanel(api);
    const rows = () => [...container.querySelectorAll('li.card')];
    expect(rows()[1]?.querySelector('[role="alert"]')).not.toBeNull();
    const first = rows()[0];
    if (!(first instanceof HTMLElement)) {
      throw new Error('no first row');
    }
    await click(box(first, 'Skip'));
    expect(rows()[1]?.querySelector('[role="alert"]')).toBeNull();
    const second = rows()[1];
    if (!(second instanceof HTMLElement)) {
      throw new Error('no second row');
    }
    // The second row skipped too: neither is flagged.
    await click(box(first, 'Skip'));
    await click(box(second, 'Skip'));
    expect(rows()[0]?.querySelector('[role="alert"]')).toBeNull();
    expect(rows()[1]?.querySelector('[role="alert"]')).toBeNull();
  });
});

describe('rows Apply refuses as the same product twice (F5)', () => {
  /** Draft rows of these titles; a row named by `stated` states that id (an Askr CSV). */
  const rowsOf = (count: number, stated: Record<number, string> = {}): DraftRow[] =>
    Array.from({ length: count }, (_unused, index) => ({
      ...SCONE_ROW,
      item: {
        ...SCONE_ROW.item,
        ...(stated[index] === undefined ? {} : { d: stated[index] }),
      },
    }));
  const plan: ImportAction[] = [
    { kind: 'new', d: 'imp-a' },
    { kind: 'new', d: 'imp-a', problem: 'same_product_twice' },
  ];

  it('two rows of one stated id stay flagged when the second is made new', () => {
    expect([
      ...rowsTwice(
        [choice(), choice({ match: null })],
        plan,
        rowsOf(2, { 0: 'imp-a', 1: 'imp-a' }),
      ),
    ]).toEqual([1]);
  });

  it('a skipped row writes nothing; a later row then takes its product', () => {
    expect([
      ...rowsTwice([choice({ skip: true }), choice()], plan, rowsOf(2, { 0: 'imp-a', 1: 'imp-a' })),
    ]).toEqual([]);
  });

  it('a row matched by hand to a product an earlier row writes is flagged, in order', () => {
    const updates: ImportAction[] = [
      { kind: 'update', d: 'latte' },
      { kind: 'new', d: 'imp-scone' },
      { kind: 'update', d: 'tea' },
    ];
    expect([
      ...rowsTwice([choice(), choice({ match: 'latte' }), choice()], updates, rowsOf(3)),
    ]).toEqual([1]);
    expect([
      ...rowsTwice([choice({ match: 'tea' }), choice(), choice()], updates, rowsOf(3)),
    ]).toEqual([2]);
    // An update made new gets a fresh id of its own: nothing to flag.
    expect([
      ...rowsTwice(
        [choice(), choice({ match: null }), choice({ match: null })],
        [
          { kind: 'update', d: 'latte' },
          { kind: 'update', d: 'latte' },
          { kind: 'update', d: 'latte' },
        ],
        rowsOf(3),
      ),
    ]).toEqual([]);
  });

  it('an update made new does not clash with the next row the plan makes new (A, A)', () => {
    // [Scone, Latte, Latte] against a store listing one Latte: the second Latte is planned new.
    const planned: ImportAction[] = [
      { kind: 'new', d: 'imp-scone' },
      { kind: 'update', d: 'latte' },
      { kind: 'new', d: 'imp-latte-1' },
    ];
    expect([
      ...rowsTwice([choice(), choice({ match: null }), choice()], planned, rowsOf(3)),
    ]).toEqual([]);
    expect([
      ...rowsTwice(
        [choice(), choice({ match: null }), choice({ match: null })],
        planned,
        rowsOf(3),
      ),
    ]).toEqual([]);
  });

  it('a row made new again writes its earlier product: a row matched to it is flagged (round 7 F4)', () => {
    const planned: ImportPlanRow[] = [
      { kind: 'update', d: 'latte', manual: 'imp-m' },
      { kind: 'update', d: 'tea' },
    ];
    expect([
      ...rowsTwice([choice({ match: null }), choice({ match: 'imp-m' })], planned, rowsOf(2)),
    ]).toEqual([1]);
    const later: ImportPlanRow[] = [
      { kind: 'update', d: 'tea' },
      { kind: 'update', d: 'latte', manual: 'imp-m' },
    ];
    expect([
      ...rowsTwice([choice({ match: 'imp-m' }), choice({ match: null })], later, rowsOf(2)),
    ]).toEqual([1]);
    // With its choice lost (a reload during publishing), the row still writes its earlier
    // product, never the plan's: a clash (round 9).
    expect([...rowsTwice([choice(), choice({ match: 'imp-m' })], planned, rowsOf(2))]).toEqual([1]);
    expect([...rowsTwice([choice(), choice({ match: 'latte' })], planned, rowsOf(2))]).toEqual([]);
  });

  it('a row made new by hand never clashes with a row matched to the product it was paired with', () => {
    const planned: ImportAction[] = [
      { kind: 'update', d: 'latte' },
      { kind: 'update', d: 'tea' },
    ];
    expect([
      ...rowsTwice([choice({ match: null }), choice({ match: 'latte' })], planned, rowsOf(2)),
    ]).toEqual([]);
  });
});

describe('the products Apply writes, so a replace does not hide them (T-b)', () => {
  const rows: DraftRow[] = [LATTE_ROW, { ...SCONE_ROW, item: { ...SCONE_ROW.item, d: 'tea' } }];
  const plan: ImportPlanRow[] = [
    { kind: 'update', d: 'latte' },
    { kind: 'update', d: 'tea' },
  ];

  it('a row stating its own id writes it, made new by hand or not', () => {
    expect([...productsWritten([choice(), choice({ match: null })], plan, rows)]).toEqual([
      'latte',
      'tea',
    ]);
    // Made new by hand, a row stating no id writes a new product: no listed one.
    expect([...productsWritten([choice({ match: null }), choice()], plan, rows)]).toEqual(['tea']);
    expect([...productsWritten([choice({ skip: true }), choice()], plan, rows)]).toEqual(['tea']);
  });

  it('a row whose earlier write is listed writes it, its choice made new or lost (round 9)', () => {
    const manual: ImportPlanRow[] = [
      { kind: 'update', d: 'latte', manual: 'imp-m' },
      { kind: 'update', d: 'tea' },
    ];
    for (const lost of [choice(), choice({ match: null })]) {
      expect([...productsWritten([lost, choice()], manual, rows)]).toEqual(['imp-m', 'tea']);
    }
    expect([...productsWritten([choice({ match: 'latte' }), choice()], manual, rows)]).toEqual([
      'latte',
      'tea',
    ]);
  });
});

describe('rows made new by hand take their own id (round 8 F1)', () => {
  const rowsOf = (stated?: string): DraftRow[] => [
    LATTE_ROW,
    { ...SCONE_ROW, item: { ...SCONE_ROW.item, ...(stated === undefined ? {} : { d: stated }) } },
  ];

  it('a row the plan makes new, made new by hand, no longer writes the plan id', () => {
    const planned: ImportAction[] = [
      { kind: 'update', d: 'latte' },
      { kind: 'new', d: 'imp-scone' },
    ];
    // Row 0 matched by hand to the plan id of row 1: row 1 made new takes an id of its own.
    expect([
      ...rowsTwice([choice({ match: 'imp-scone' }), choice({ match: null })], planned, rowsOf()),
    ]).toEqual([]);
    // As planned, row 1 writes the plan id: a clash.
    expect([...rowsTwice([choice({ match: 'imp-scone' }), choice()], planned, rowsOf())]).toEqual([
      1,
    ]);
  });

  it('a row stating its own id keeps it when made new by hand', () => {
    const planned: ImportAction[] = [
      { kind: 'update', d: 'latte' },
      { kind: 'update', d: 'x-1' },
    ];
    expect([
      ...rowsTwice([choice({ match: 'x-1' }), choice({ match: null })], planned, rowsOf('x-1')),
    ]).toEqual([1]);
  });
});

describe('import files (5.1)', () => {
  it('caps a file at exactly 15 MB, 10 files and 40 MB in all', async () => {
    expect(MAX_FILE_BYTES).toBe(15 * 1024 * 1024);
    expect(MAX_IMPORT_FILES).toBe(10);
    expect(MAX_IMPORT_BYTES).toBe(40 * 1024 * 1024);
    const exact = await importBytes(new File([new Uint8Array(15 * 1024 * 1024)], 'ok.pdf'));
    expect('bytes' in exact && exact.bytes.length).toBe(15 * 1024 * 1024);
    const big = await importBytes(new File([new Uint8Array(15 * 1024 * 1024 + 1)], 'big.pdf'));
    expect(big).toEqual({ error: 'big.pdf is over 15 MB.' });
  });

  it('a HEIC photo this browser cannot read asks for a JPEG', async () => {
    const heic = await importBytes(new File([new Uint8Array([1, 2])], 'menu.HEIC'));
    expect(heic).toEqual({
      error: 'menu.HEIC: this browser cannot read HEIC photos. Save it as JPEG first.',
    });
  });
});

describe('the tab keeps the running import per store', () => {
  it('stores, reads and forgets the id of each store on its own', () => {
    expect(keptImportId(STORE)).toBeUndefined();
    keepImportId(STORE, IMPORT_ID);
    keepImportId(OTHER_STORE, 'j'.repeat(24));
    expect(keptImportId(STORE)).toBe(IMPORT_ID);
    expect(keptImportId(OTHER_STORE)).toBe('j'.repeat(24));
    expect(sessionStorage.getItem(KEPT_KEY)).toBe(IMPORT_ID);
    keepImportId(STORE, undefined);
    expect(keptImportId(STORE)).toBeUndefined();
    expect(keptImportId(OTHER_STORE)).toBe('j'.repeat(24));
  });

  it('sign out forgets every store kept import and the tab store, nothing else', () => {
    markTabSignedIn(STORE);
    keepImportId(STORE, IMPORT_ID);
    keepImportId(OTHER_STORE, 'j'.repeat(24));
    sessionStorage.setItem('unrelated', 'kept');
    expect(tabSignedInStore()).toBe(STORE);
    clearTabSignedIn();
    expect(tabSignedInStore()).toBeUndefined();
    expect(keptImportId(STORE)).toBeUndefined();
    expect(keptImportId(OTHER_STORE)).toBeUndefined();
    expect(sessionStorage.getItem('unrelated')).toBe('kept');
  });
});
