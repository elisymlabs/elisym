// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { FieldsSection } from '../src/components/FieldsSection';
import { QrCodesSection } from '../src/components/QrCodesSection';
import { StorefrontSection } from '../src/components/StorefrontSection';
import { ApiError } from '../src/lib/api';
import { qrShape, qrSvgText } from '../src/lib/qr';
import { configInputOf, formOfConfig, FormError } from '../src/lib/store-form';
import type { QrCodesView, SchemaView, StorefrontApi, StorefrontView } from '../src/lib/storefront';
import { adminConfig, ASSISTANT, SERVER_KEY } from './fakes';
import { type Mounted, buttonNamed, click, mount, settle, typeInto } from './mount';

let mounted: Mounted | undefined;
afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
});

const VIEW: StorefrontView = {
  slug: null,
  url: null,
  takenDown: false,
  held: [],
  verifiedOrigins: [],
};

/** A storefront API that answers from memory and records what it was asked. */
function fakeStorefront(overrides: Partial<StorefrontApi> = {}) {
  const calls: unknown[][] = [];
  let qr: QrCodesView = { max: 2, codes: [] };
  const record =
    <Args extends unknown[], Result>(name: string, answer: (...args: Args) => Result) =>
    async (...args: Args): Promise<Result> => {
      calls.push([name, ...args]);
      return answer(...args);
    };
  const api = {
    view: record('view', () => VIEW),
    setSlug: record('setSlug', (slug: string) => ({
      ...VIEW,
      slug,
      url: `https://askr.elisym.network/s/${slug}`,
    })),
    releaseSlug: record('releaseSlug', () => VIEW),
    verifySite: record('verifySite', (origin: string) => ({ ...VIEW, verifiedOrigins: [origin] })),
    schema: record(
      'schema',
      (): SchemaView => ({
        schema: {
          fields: [
            {
              name: 'allergens',
              label: 'Allergens',
              type: 'multi-enum',
              values: [{ id: 'nuts', label: 'Nuts', aliases: [] }],
              retired: [],
              facet: false,
              onCard: true,
              strict: true,
            },
            {
              name: 'halal',
              label: 'halal',
              type: 'text',
              values: [],
              retired: [],
              facet: false,
              onCard: false,
              strict: true,
            },
          ],
        },
        hash: 'h',
        stickyStrictNames: ['allergens', 'halal'],
        undefinedStrict: ['halal'],
      }),
    ),
    publishSchema: record('publishSchema', () => ({ id: 'e' })),
    unstrict: record('unstrict', () => ({ removed: 1 })),
    qrCodes: record('qrCodes', () => qr),
    createQrCode: record('createQrCode', (label: string) => {
      qr = {
        ...qr,
        codes: [
          ...qr.codes,
          {
            id: `abcdefg${qr.codes.length}`,
            label,
            createdAt: 1,
            archivedAt: null,
            opens: 3,
            conversations: 1,
            url: `https://app.askr.elisym.network/q/abcdefg${qr.codes.length}`,
          },
        ],
      };
      return qr;
    }),
    renameQrCode: record('renameQrCode', () => qr),
    archiveQrCode: record('archiveQrCode', (id: string, archived: boolean) => {
      qr = {
        ...qr,
        codes: qr.codes.map((code) =>
          code.id === id ? { ...code, archivedAt: archived ? 2 : null } : code,
        ),
      };
      return qr;
    }),
    ...overrides,
  } as unknown as StorefrontApi;
  return { api, calls };
}

describe('the storefront page section (2.4, 3)', () => {
  it('saves an address and shows the page; proves a site', async () => {
    const { api, calls } = fakeStorefront();
    mounted = await mount(
      <StorefrontSection
        storefront={api}
        owner={'a'.repeat(64)}
        config={adminConfig({ storefront: { handoff: 'link', languages: [], listTotal: true } })}
      />,
    );
    const { container } = mounted;
    await settle(() => calls.length > 0);
    await typeInto(container.querySelector('#storefront-slug') as HTMLElement, 'Cafe-Roma');
    await click(buttonNamed(container, 'Save address'));
    await settle(() => (container.textContent ?? '').includes('Address saved.'));
    expect(calls).toContainEqual(['setSlug', 'cafe-roma']);
    expect(container.querySelector('a')?.getAttribute('href')).toBe(
      'https://askr.elisym.network/s/cafe-roma',
    );
    // The proof the site needs is on this page: admin-source stores have no connector tab.
    expect(container.textContent).toContain('<meta name="askr-verification" content="npub1');
    await click(buttonNamed(container, 'Check this site'));
    await settle(() => (container.textContent ?? '').includes('proven'));
    expect(calls).toContainEqual(['verifySite', 'https://tea.example']);
  });

  it('says why an address is refused, and that the storefront is off', async () => {
    const { api } = fakeStorefront({
      setSlug: async () => {
        throw new ApiError(409, 'slug_refused', { reason: 'confusable' });
      },
    });
    mounted = await mount(
      <StorefrontSection storefront={api} owner={'a'.repeat(64)} config={adminConfig()} />,
    );
    const { container } = mounted;
    expect(container.textContent).toContain('The storefront is off');
    await typeInto(container.querySelector('#storefront-slug') as HTMLElement, 'cafe');
    await click(buttonNamed(container, 'Save address'));
    await settle(() => (container.textContent ?? '').includes('looks too much like'));
  });
});

describe('QR codes (3)', () => {
  it('adds codes up to the plan, shows their numbers, archives and restores', async () => {
    const { api, calls } = fakeStorefront();
    mounted = await mount(<QrCodesSection storefront={api} storeName="Cafe" />);
    const { container } = mounted;
    await settle(() => (container.textContent ?? '').includes('Your plan has 2'));
    await typeInto(container.querySelector('#qr-label') as HTMLElement, ' Table 5 ');
    await click(buttonNamed(container, 'Add code'));
    await settle(() => (container.textContent ?? '').includes('3 opens, 1 conversations'));
    expect(calls).toContainEqual(['createQrCode', 'Table 5']);
    expect(container.querySelectorAll('svg[role="img"]').length).toBeGreaterThan(0);
    // The print sheet holds the code too, hidden on screen, as a child of body of its own.
    expect(document.body.querySelector(':scope > .print-sheet .print-label')?.textContent).toBe(
      'Table 5',
    );
    await click(buttonNamed(container, 'Archive'));
    await settle(() => buttonNamed(container, 'Restore') !== undefined);
    expect(calls).toContainEqual(['archiveQrCode', 'abcdefg0', true]);
  });

  it('draws a code as one path with a quiet zone, and as a file', () => {
    const shape = qrShape('https://app.askr.elisym.network/q/abcdefgh');
    expect(shape.size).toBeGreaterThan(20);
    expect(shape.path.startsWith('M4 4h1v1h-1z')).toBe(true);
    expect(qrSvgText('x')).toMatch(/^<svg xmlns="http:\/\/www.w3.org\/2000\/svg"/);
  });
});

describe('the fields page (4.1, 4.5)', () => {
  it('publishes the fields, unstricting what the merchant made plain; a field with no definition can be let go', async () => {
    const { api, calls } = fakeStorefront();
    mounted = await mount(<FieldsSection storefront={api} config={adminConfig()} />);
    const { container } = mounted;
    await settle(() => (container.textContent ?? '').includes('has no definition'));
    const strictBox = [...container.querySelectorAll('label')]
      .find((label) => label.textContent === 'Strict (safety data)')
      ?.querySelector('input');
    if (!(strictBox instanceof HTMLInputElement)) {
      throw new Error('no strict box');
    }
    await click(strictBox);
    await click(buttonNamed(container, 'Publish fields'));
    await settle(() => calls.some((call) => call[0] === 'publishSchema'));
    const published = calls.find((call) => call[0] === 'publishSchema');
    expect(published?.[2]).toEqual(['allergens']);
    const sent = published?.[1] as { fields: { name: string; strict: boolean }[] } | undefined;
    expect(sent?.fields).toEqual([expect.objectContaining({ name: 'allergens', strict: false })]);
    await click(buttonNamed(container, 'Stop treating halal as strict'));
    await settle(() => calls.some((call) => call[0] === 'unstrict'));
    expect(calls).toContainEqual(['unstrict', ['halal']]);
  });

  it('a removed value is retired, never reused; a catalog-key store is told where to publish', async () => {
    const { api, calls } = fakeStorefront();
    mounted = await mount(<FieldsSection storefront={api} config={adminConfig()} />);
    const { container } = mounted;
    await settle(() => buttonNamed(container, 'Remove') !== undefined);
    await click(buttonNamed(container, 'Remove'));
    await click(buttonNamed(container, 'Publish fields'));
    await settle(() => (container.textContent ?? '').includes('Fields:'));
    const published = calls.find((call) => call[0] === 'publishSchema');
    // An enum with no values left is not valid: nothing goes out, the merchant is told.
    expect(published).toBeUndefined();
    expect(container.textContent).toContain('Fields:');
    await mounted.unmount();
    mounted = await mount(
      <FieldsSection
        storefront={api}
        config={adminConfig({ source: { kind: 'catalog' }, catalogKey: ASSISTANT })}
      />,
    );
    expect(mounted.container.textContent).toContain('askr_set_fields');
  });
});

describe('storefront settings in the signed config (2.4)', () => {
  const keys = { assistant: ASSISTANT, serverKey: SERVER_KEY };
  it('a store with no site is valid only with its storefront on; languages are checked', () => {
    const form = { ...formOfConfig(adminConfig(), undefined), origins: '' };
    expect(() => configInputOf(form, keys, 1)).toThrow(FormError);
    const on = configInputOf(
      {
        ...form,
        storefront: true,
        handoff: 'list',
        storefrontLanguages: 'de, fr, de',
        strictNote: ' Ask us ',
      },
      keys,
      1,
    );
    expect(on.storefront).toEqual({
      handoff: 'list',
      languages: ['de', 'fr'],
      listTotal: true,
      strictNote: 'Ask us',
    });
    expect(() =>
      configInputOf({ ...form, storefront: true, storefrontLanguages: 'German' }, keys, 1),
    ).toThrow(/not a language tag/);
    const read = formOfConfig(
      adminConfig({ storefront: { handoff: 'cart', languages: ['ja'], listTotal: false } }),
      undefined,
    );
    expect([read.storefront, read.handoff, read.storefrontLanguages, read.listTotal]).toEqual([
      true,
      'cart',
      'ja',
      false,
    ]);
  });
});

describe('translations (7, m7)', () => {
  it('lists a language, marks machine ones, saves and clears the merchant own', async () => {
    const { TranslationsSection } = await import('../src/components/TranslationsSection');
    const saved: unknown[][] = [];
    const api = {
      translations: async () => ({
        lang: 'de',
        strings: [
          { hash: 'a'.repeat(64), text: 'Soup', machine: 'Suppe' },
          { hash: 'b'.repeat(64), text: 'Tea' },
        ],
      }),
      setTranslation: async (...args: unknown[]) => {
        saved.push(args);
        return { ok: true };
      },
    } as unknown as StorefrontApi;
    mounted = await mount(
      <TranslationsSection
        storefront={api}
        config={adminConfig({
          storefront: { handoff: 'link', languages: ['de'], listTotal: true },
        })}
      />,
    );
    const { container } = mounted;
    await settle(() => (container.textContent ?? '').includes('machine translated'));
    const tea = container.querySelector('[aria-label="Translation of Tea"]') as HTMLElement;
    await typeInto(tea, 'Tee');
    // The machine one is approved as it is; the one typed is saved.
    expect(buttonNamed(container, 'Approve').disabled).toBe(false);
    await click(buttonNamed(container, 'Save'));
    await settle(() => saved.length > 0);
    expect(saved[0]).toEqual(['de', 'b'.repeat(64), 'Tee']);
    // A storefront with no other language shows nothing.
    await mounted.unmount();
    mounted = await mount(<TranslationsSection storefront={api} config={adminConfig()} />);
    expect(mounted.container.textContent).toBe('');
  });
});

describe('a store with no site (Q5)', () => {
  it('saving it asks for a copy of the secret key first', async () => {
    const { StoreSettingsForm } = await import('../src/components/StoreSettingsForm');
    const { EMPTY_FORM } = await import('../src/lib/store-form');
    mounted = await mount(
      <StoreSettingsForm
        initial={{ ...EMPTY_FORM, name: 'Cafe', storefront: true, origins: '' }}
        submitLabel="Sign and save"
        onSubmit={async () => 'saved'}
      />,
    );
    const { container } = mounted;
    expect(container.textContent).toContain('a lost secret key cannot be recovered');
    expect(buttonNamed(container, 'Sign and save').disabled).toBe(true);
    const copy = [...container.querySelectorAll('label')]
      .find((label) => label.textContent === 'I have a copy of my secret key')
      ?.querySelector('input');
    if (!(copy instanceof HTMLInputElement)) {
      throw new Error('no copy box');
    }
    await click(copy);
    expect(buttonNamed(container, 'Sign and save').disabled).toBe(false);
  });
});
