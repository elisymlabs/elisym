// @vitest-environment happy-dom
// cspell:ignore unstub
import qrcode from 'qrcode-generator';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkNip98 } from '../../askr-server/src/admin/nip98';
import { FieldsSection } from '../src/components/FieldsSection';
import { QrCodesSection } from '../src/components/QrCodesSection';
import { QrImage } from '../src/components/QrImage';
import { QrPrintSheet } from '../src/components/QrPrintSheet';
import { Shell } from '../src/components/Shell';
import { StorefrontSection } from '../src/components/StorefrontSection';
import { StoreSettingsForm } from '../src/components/StoreSettingsForm';
import { TranslationsSection } from '../src/components/TranslationsSection';
import { AdminApi, ApiError } from '../src/lib/api';
import { createSessionDeps } from '../src/lib/deps';
import { qrPngBlob, qrShape, qrSvgText } from '../src/lib/qr';
import { secretKeySigner } from '../src/lib/signer';
import { EMPTY_FORM, configInputOf, formOfConfig } from '../src/lib/store-form';
import {
  type QrCode,
  type QrCodesView,
  type SchemaView,
  type StorefrontApi,
  type StorefrontView,
  storefrontApi,
} from '../src/lib/storefront';
import {
  ASSISTANT,
  FREE_TIER,
  OWNER_KEY,
  SERVER_KEY,
  adminConfig,
  fakeApi,
  fakeReader,
  sessionDeps,
  storeView,
} from './fakes';
import { type Mounted, buttonNamed, click, mount, settle, typeInto } from './mount';

let mounted: Mounted | undefined;
afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const text = (container: HTMLElement) => container.textContent ?? '';

function labelBox(container: HTMLElement, label: string): HTMLInputElement {
  const found = [...container.querySelectorAll('label')]
    .find((candidate) => candidate.textContent === label)
    ?.querySelector('input');
  if (!(found instanceof HTMLInputElement)) {
    throw new Error(`no box ${label}`);
  }
  return found;
}

function byLabel(container: HTMLElement, label: string): HTMLElement {
  const found = container.querySelector(`[aria-label="${label}"]`);
  if (!(found instanceof HTMLElement)) {
    throw new Error(`no [aria-label="${label}"]`);
  }
  return found;
}

const VIEW: StorefrontView = {
  slug: null,
  url: null,
  takenDown: false,
  held: [],
  verifiedOrigins: [],
};

const ALLERGENS = {
  name: 'allergens',
  label: 'Allergens',
  type: 'multi-enum' as const,
  values: [
    { id: 'milk', label: 'Milk', aliases: [] },
    { id: 'nuts', label: 'Nuts', aliases: [] },
  ],
  retired: [],
  facet: false,
  onCard: true,
  strict: true,
};

const WEIGHT = {
  name: 'weight',
  label: 'Weight',
  type: 'number' as const,
  unit: 'g',
  values: [],
  retired: [],
  facet: false,
  onCard: false,
  strict: false,
};

function schemaOf(fields: SchemaView['schema']['fields']): SchemaView {
  return { schema: { fields }, hash: 'h', stickyStrictNames: [], undefinedStrict: [] };
}

function codeOf(id: string, label: string, archivedAt: number | null = null): QrCode {
  return {
    id,
    label,
    createdAt: 1,
    archivedAt,
    opens: 0,
    conversations: 0,
    url: `https://app.askr.elisym.network/q/${id}`,
  };
}

/** A storefront API that answers from memory and records what it was asked. */
function fakeStorefront(overrides: Partial<Record<keyof StorefrontApi, unknown>> = {}) {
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
    setSlug: record('setSlug', (slug: string) => ({ ...VIEW, slug })),
    releaseSlug: record('releaseSlug', () => VIEW),
    verifySite: record('verifySite', (origin: string) => ({ ...VIEW, verifiedOrigins: [origin] })),
    schema: record('schema', () => schemaOf([ALLERGENS, WEIGHT])),
    publishSchema: record('publishSchema', () => ({ id: 'e' })),
    unstrict: record('unstrict', () => ({ removed: [] })),
    qrCodes: record('qrCodes', () => qr),
    createQrCode: record('createQrCode', (label: string) => {
      qr = { ...qr, codes: [...qr.codes, codeOf(`code${qr.codes.length}`, label)] };
      return qr;
    }),
    renameQrCode: record('renameQrCode', (id: string, label: string) => {
      qr = { ...qr, codes: qr.codes.map((code) => (code.id === id ? { ...code, label } : code)) };
      return qr;
    }),
    archiveQrCode: record('archiveQrCode', () => qr),
    ...overrides,
  } as unknown as StorefrontApi;
  return {
    api,
    calls,
    setQr: (next: QrCodesView) => {
      qr = next;
    },
  };
}

describe('the storefront API wrapper (lib/storefront.ts)', () => {
  function recorder() {
    const calls: unknown[][] = [];
    const uploads: unknown[][] = [];
    const api = {
      call: async (...args: unknown[]) => {
        calls.push(args);
        return {};
      },
      upload: async (...args: unknown[]) => {
        uploads.push(args);
        return {};
      },
    } as unknown as AdminApi;
    return { calls, uploads, client: storefrontApi(api) };
  }

  it('sends each call with its method, path and body', async () => {
    const { calls, uploads, client } = recorder();
    const bytes = new Uint8Array([1, 2]);
    await client.view();
    await client.setSlug('cafe');
    await client.releaseSlug();
    await client.verifySite('https://tea.example');
    await client.schema();
    await client.publishSchema({ fields: [] }, ['allergens']);
    await client.unstrict(['halal']);
    await client.qrCodes();
    await client.createQrCode('Table 5');
    await client.renameQrCode('abc', 'Door');
    await client.archiveQrCode('abc', true);
    await client.archiveQrCode('abc', false);
    await client.media();
    await client.deleteMedia('f'.repeat(64));
    await client.createImport(['u1']);
    await client.import('i1');
    await client.applyImport('i1', [{ index: 0, skip: true }], false);
    await client.applyImport('i1', [], true);
    await client.discardImport('i1');
    await client.translations('de');
    await client.setTranslation('de', 'h1', null);
    await client.setTranslation('de', 'h2', '');
    await client.uploadMedia(bytes);
    await client.uploadFile(bytes);
    expect(calls).toEqual([
      ['GET', '/v1/admin/storefront'],
      ['PUT', '/v1/admin/storefront/slug', { slug: 'cafe' }],
      ['DELETE', '/v1/admin/storefront/slug'],
      ['POST', '/v1/admin/storefront/verify-site', { origin: 'https://tea.example' }],
      ['GET', '/v1/admin/schema'],
      ['PUT', '/v1/admin/schema', { schema: { fields: [] }, unstrict: ['allergens'] }],
      ['POST', '/v1/admin/schema/unstrict', { names: ['halal'] }],
      ['GET', '/v1/admin/qr-codes'],
      ['POST', '/v1/admin/qr-codes', { label: 'Table 5' }],
      ['PUT', '/v1/admin/qr-codes/abc', { label: 'Door' }],
      ['POST', '/v1/admin/qr-codes/abc/archive'],
      ['POST', '/v1/admin/qr-codes/abc/restore'],
      ['GET', '/v1/admin/media'],
      ['DELETE', `/v1/admin/media/${'f'.repeat(64)}`],
      ['POST', '/v1/admin/imports', { uploads: ['u1'] }],
      ['GET', '/v1/admin/imports/i1'],
      ['POST', '/v1/admin/imports/i1/apply', { rows: [{ index: 0, skip: true }] }],
      ['POST', '/v1/admin/imports/i1/apply', { rows: [], replace: true }],
      ['POST', '/v1/admin/imports/i1/discard'],
      ['GET', '/v1/admin/translations/de'],
      ['PUT', '/v1/admin/translations/de', { hash: 'h1', text: null }],
      ['PUT', '/v1/admin/translations/de', { hash: 'h2', text: '' }],
    ]);
    expect(uploads).toEqual([
      ['/v1/admin/media', bytes],
      ['/v1/admin/uploads', bytes],
    ]);
  });
});

describe('a file upload (api.upload, 5.2)', () => {
  const BASE = 'https://api.askr.example';

  it('signs the bytes it sends, as raw bytes, and keeps a refusal code', async () => {
    const seen: { type: string | null; ok: boolean; sent: Uint8Array }[] = [];
    let refuse = false;
    const fakeFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      const body = init?.body;
      const sent =
        body instanceof Blob ? new Uint8Array(await body.arrayBuffer()) : new Uint8Array();
      const check = checkNip98({
        header: headers.get('authorization'),
        method: init?.method ?? 'GET',
        publicUrl: String(input),
        body: sent,
        now: Math.floor(Date.now() / 1000),
      });
      seen.push({ type: headers.get('content-type'), ok: check.ok, sent });
      return refuse
        ? new Response(JSON.stringify({ error: 'media_full' }), { status: 413 })
        : new Response(JSON.stringify({ id: 'x' }), { status: 200 });
    };
    const api = new AdminApi({
      signer: secretKeySigner(OWNER_KEY),
      base: BASE,
      fetch: fakeFetch,
    });
    const bytes = new Uint8Array([9, 8, 7, 6]);
    expect(await api.upload('/v1/admin/uploads', bytes)).toEqual({ id: 'x' });
    expect(seen[0]).toEqual({ type: 'application/octet-stream', ok: true, sent: bytes });
    refuse = true;
    const refused = await api.upload('/v1/admin/media', bytes).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ApiError);
    expect((refused as ApiError).code).toBe('media_full');
    expect((refused as ApiError).status).toBe(413);
  });
});

describe('QR drawing (lib/qr.ts)', () => {
  const URL_TEXT = 'https://app.askr.elisym.network/q/abcdefgh';

  function darkPath(level: 'L' | 'M' | 'Q' | 'H', value: string) {
    const code = qrcode(0, level);
    code.addData(value);
    code.make();
    const count = code.getModuleCount();
    const parts: string[] = [];
    let dark = 0;
    for (let row = 0; row < count; row += 1) {
      for (let column = 0; column < count; column += 1) {
        if (code.isDark(row, column)) {
          dark += 1;
          parts.push(`M${column + 4} ${row + 4}h1v1h-1z`);
        }
      }
    }
    return { count, dark, path: parts.join('') };
  }

  it('draws error correction M, each dark module once, inside a 4-module quiet zone', () => {
    const shape = qrShape(URL_TEXT);
    const medium = darkPath('M', URL_TEXT);
    expect(shape.path).toBe(medium.path);
    expect(shape.size).toBe(medium.count + 8);
    expect(shape.path.match(/M/g)?.length).toBe(medium.dark);
    expect(shape.path).not.toBe(darkPath('L', URL_TEXT).path);
    expect(shape.path).not.toBe(darkPath('H', URL_TEXT).path);
  });

  it('writes an SVG file with a white ground, black modules and the full viewBox', () => {
    const { size, path } = qrShape('x');
    expect(qrSvgText('x')).toBe(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`,
    );
  });

  it('paints the PNG white first, then the modules scaled to the pixels asked', async () => {
    const steps: unknown[][] = [];
    const context = {
      set fillStyle(value: string) {
        steps.push(['fillStyle', value]);
      },
      fillRect: (...args: unknown[]) => steps.push(['fillRect', ...args]),
      scale: (...args: unknown[]) => steps.push(['scale', ...args]),
      fill: (shape: unknown) => steps.push(['fill', shape]),
    };
    class FakePath {
      constructor(readonly d: string) {}
    }
    vi.stubGlobal('Path2D', FakePath);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
      context as unknown as CanvasRenderingContext2D,
    );
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback) =>
      callback(new Blob(['png'], { type: 'image/png' })),
    );
    const { size, path } = qrShape(URL_TEXT);
    const blob = await qrPngBlob(URL_TEXT, 500);
    expect(blob?.type).toBe('image/png');
    expect(steps).toEqual([
      ['fillStyle', '#fff'],
      ['fillRect', 0, 0, 500, 500],
      ['scale', 500 / size, 500 / size],
      ['fillStyle', '#000'],
      ['fill', new FakePath(path)],
    ]);
  });

  it('gives up without a canvas context', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    expect(await qrPngBlob('x')).toBeNull();
  });
});

describe('QR codes section (3)', () => {
  it('counts only active codes against the plan; the label resets after Add', async () => {
    const { api, calls, setQr } = fakeStorefront();
    setQr({ max: 1, codes: [codeOf('old1', 'Old', 5)] });
    mounted = await mount(<QrCodesSection storefront={api} storeName="Cafe" />);
    const { container } = mounted;
    await settle(() => text(container).includes('Your plan has 1'));
    const field = container.querySelector('#qr-label') as HTMLInputElement;
    await typeInto(field, '  Door  ');
    // One archived code: the one slot is still free.
    expect(buttonNamed(container, 'Add code').disabled).toBe(false);
    await click(buttonNamed(container, 'Add code'));
    await settle(() => calls.some((call) => call[0] === 'createQrCode'));
    expect(calls).toContainEqual(['createQrCode', 'Door']);
    await settle(() => field.value === '');
    await typeInto(field, 'Bar');
    expect(buttonNamed(container, 'Add code').disabled).toBe(true);
  });

  it('renames with the trimmed name, never to the same or a blank one; buttons name the code', async () => {
    const { api, calls, setQr } = fakeStorefront();
    setQr({ max: 5, codes: [codeOf('abc', 'Table 5')] });
    mounted = await mount(<QrCodesSection storefront={api} storeName="Cafe" />);
    const { container } = mounted;
    await settle(() => container.querySelector('[aria-label="Rename Table 5"]') !== null);
    const rename = byLabel(container, 'Rename Table 5') as HTMLButtonElement;
    for (const name of ['SVG of Table 5', 'PNG of Table 5', 'Archive Table 5']) {
      expect(byLabel(container, name).tagName).toBe('BUTTON');
    }
    const name = byLabel(container, 'Name of code Table 5');
    expect(rename.disabled).toBe(true);
    await typeInto(name, '   ');
    expect(rename.disabled).toBe(true);
    await typeInto(name, ' Table 5 ');
    expect(rename.disabled).toBe(true);
    await typeInto(name, ' Table 6 ');
    await click(rename);
    await settle(() => calls.some((call) => call[0] === 'renameQrCode'));
    expect(calls).toContainEqual(['renameQrCode', 'abc', 'Table 6']);
  });

  it('archives and restores by code', async () => {
    const { api, calls, setQr } = fakeStorefront();
    setQr({ max: 5, codes: [codeOf('abc', 'Door'), codeOf('old', 'Bar', 9)] });
    mounted = await mount(<QrCodesSection storefront={api} storeName="Cafe" />);
    const { container } = mounted;
    await settle(() => container.querySelector('[aria-label="Restore Bar"]') !== null);
    await click(byLabel(container, 'Archive Door'));
    await settle(() => calls.some((call) => call[0] === 'archiveQrCode'));
    await click(byLabel(container, 'Restore Bar'));
    await settle(() => calls.filter((call) => call[0] === 'archiveQrCode').length === 2);
    expect(calls.filter((call) => call[0] === 'archiveQrCode')).toEqual([
      ['archiveQrCode', 'abc', true],
      ['archiveQrCode', 'old', false],
    ]);
  });

  it('the image, SVG and PNG all encode the printed /q/<id> link', async () => {
    const saved: Blob[] = [];
    const names: string[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      saved.push(blob as Blob);
      return 'blob:x';
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(
      function (this: HTMLAnchorElement) {
        names.push(this.download);
      },
    );
    const painted: string[] = [];
    class FakePath {
      constructor(readonly d: string) {
        painted.push(d);
      }
    }
    vi.stubGlobal('Path2D', FakePath);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      fillRect: () => undefined,
      scale: () => undefined,
      fill: () => undefined,
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback) =>
      callback(new Blob(['png'], { type: 'image/png' })),
    );
    const { api, setQr } = fakeStorefront();
    const code = codeOf('xyz12345', 'Table 5');
    setQr({ max: 5, codes: [code] });
    mounted = await mount(<QrCodesSection storefront={api} storeName="Cafe" />);
    const { container } = mounted;
    await settle(() => container.querySelector('[aria-label="SVG of Table 5"]') !== null);
    const expected = qrShape(code.url).path;
    expect(
      container.querySelector('svg[aria-label="QR code Table 5"] path')?.getAttribute('d'),
    ).toBe(expected);
    await click(byLabel(container, 'SVG of Table 5'));
    expect(await saved[0]?.text()).toBe(qrSvgText(code.url));
    await click(byLabel(container, 'PNG of Table 5'));
    await settle(() => names.length === 2);
    expect(painted).toEqual([expected]);
    expect(names).toEqual(['Table-5.svg', 'Table-5.png']);
  });
});

describe('QR images and the print sheet (3, N4)', () => {
  it('QrImage: the whole quiet zone in its viewBox on a white ground', async () => {
    mounted = await mount(<QrImage value="hello" size={72} label="Code" />);
    const { size, path } = qrShape('hello');
    const svg = mounted.container.querySelector('svg');
    expect(svg?.getAttribute('viewBox')).toBe(`0 0 ${size} ${size}`);
    expect(svg?.getAttribute('width')).toBe('72');
    const rect = svg?.querySelector('rect');
    expect([rect?.getAttribute('width'), rect?.getAttribute('fill')]).toEqual([
      String(size),
      '#fff',
    ]);
    expect(svg?.querySelector('path')?.getAttribute('d')).toBe(path);
    expect(svg?.querySelector('path')?.getAttribute('fill')).toBe('#000');
  });

  it('prints from a child of body; the store name only on table tents', async () => {
    const codes = [codeOf('a1', 'Table 1'), codeOf('a2', 'Table 2')];
    mounted = await mount(<QrPrintSheet codes={codes} layout="tents" storeName="Cafe Roma" />);
    const sheet = document.body.querySelector(':scope > .print-root');
    expect(mounted.container.querySelector('.print-root')).toBeNull();
    expect(sheet?.classList.contains('print-tents')).toBe(true);
    expect(sheet?.getAttribute('aria-hidden')).toBe('true');
    expect(
      [...(sheet?.querySelectorAll('.print-store') ?? [])].map((node) => node.textContent),
    ).toEqual(['Cafe Roma', 'Cafe Roma']);
    expect(
      [...(sheet?.querySelectorAll('.print-label') ?? [])].map((node) => node.textContent),
    ).toEqual(['Table 1', 'Table 2']);
    await mounted.rerender(<QrPrintSheet codes={codes} layout="stickers" storeName="Cafe Roma" />);
    const stickers = document.body.querySelector(':scope > .print-root');
    expect(stickers?.classList.contains('print-stickers')).toBe(true);
    expect(stickers?.classList.contains('print-tents')).toBe(false);
    expect(stickers?.querySelector('.print-store')).toBeNull();
    expect(stickers?.querySelector('.print-hint')).toBeNull();
  });

  it('the section switches the print layout', async () => {
    const { api, setQr } = fakeStorefront();
    setQr({ max: 5, codes: [codeOf('abc', 'Door')] });
    mounted = await mount(<QrCodesSection storefront={api} storeName="Cafe" />);
    const { container } = mounted;
    await settle(() => container.querySelector('[aria-label="Print layout"]') !== null);
    expect(document.body.querySelector('.print-root.print-tents')).not.toBeNull();
    const select = byLabel(container, 'Print layout') as HTMLSelectElement;
    await act(async () => {
      select.value = 'stickers';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(document.body.querySelector('.print-root.print-stickers')).not.toBeNull();
  });
});

describe('the fields page (4.1, 4.5, F5, F20)', () => {
  it('shows nothing to edit until the fields are read; a failed read retries', async () => {
    let fail = true;
    const { api, calls } = fakeStorefront({
      schema: async () => {
        calls.push(['schema']);
        if (fail) {
          throw new ApiError(503, 'read_failed');
        }
        return schemaOf([ALLERGENS]);
      },
    });
    mounted = await mount(<FieldsSection storefront={api} config={adminConfig()} />);
    const { container } = mounted;
    await settle(() => text(container).includes('could not be read'));
    expect(container.querySelector('button')?.textContent).toBe('Retry');
    expect(text(container)).not.toContain('Publish fields');
    expect(text(container)).not.toContain('Add a field');
    fail = false;
    await click(buttonNamed(container, 'Retry'));
    await settle(() => text(container).includes('Publish fields'));
    expect(calls.filter((call) => call[0] === 'schema')).toHaveLength(2);
  });

  it('says it is reading, with no Publish, while the read is on its way', async () => {
    const { api } = fakeStorefront({ schema: () => new Promise(() => undefined) });
    mounted = await mount(<FieldsSection storefront={api} config={adminConfig()} />);
    expect(text(mounted.container)).toContain('Reading your fields...');
    expect(mounted.container.querySelector('button')).toBeNull();
  });

  it('sends the order Up and Down make, retires removed values, keeps a unit only on numbers', async () => {
    const { api, calls } = fakeStorefront();
    mounted = await mount(<FieldsSection storefront={api} config={adminConfig()} />);
    const { container } = mounted;
    await settle(() => text(container).includes('Publish fields'));
    expect((byLabel(container, 'Move allergens up') as HTMLButtonElement).disabled).toBe(true);
    await click(byLabel(container, 'Move allergens down'));
    await click(byLabel(container, 'Remove value milk of allergens'));
    await click(buttonNamed(container, 'Publish fields'));
    await settle(() => calls.some((call) => call[0] === 'publishSchema'));
    const sent = calls.find((call) => call[0] === 'publishSchema')?.[1] as {
      fields: { name: string; unit?: string; retired: string[]; values: { id: string }[] }[];
    };
    expect(sent.fields.map((field) => field.name)).toEqual(['weight', 'allergens']);
    expect(sent.fields[0]?.unit).toBe('g');
    expect(sent.fields[1]?.retired).toEqual(['milk']);
    expect(sent.fields[1]?.values.map((value) => value.id)).toEqual(['nuts']);
    expect(sent.fields[1]).not.toHaveProperty('unit');
  });

  it('a unit typed for a field turned into a list is not sent', async () => {
    const { api, calls } = fakeStorefront({ schema: async () => schemaOf([WEIGHT]) });
    mounted = await mount(<FieldsSection storefront={api} config={adminConfig()} />);
    const { container } = mounted;
    await settle(() => text(container).includes('Publish fields'));
    const type = byLabel(container, 'Type of weight') as HTMLSelectElement;
    await act(async () => {
      type.value = 'text';
      type.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.querySelector('[aria-label="Unit of weight"]')).toBeNull();
    await click(buttonNamed(container, 'Publish fields'));
    await settle(() => calls.some((call) => call[0] === 'publishSchema'));
    const sent = calls.find((call) => call[0] === 'publishSchema')?.[1] as {
      fields: Record<string, unknown>[];
    };
    expect(sent.fields[0]).not.toHaveProperty('unit');
  });

  it('a published name is locked; a new one stays editable even when it repeats one, and is refused', async () => {
    const { api, calls } = fakeStorefront({ schema: async () => schemaOf([ALLERGENS]) });
    mounted = await mount(<FieldsSection storefront={api} config={adminConfig()} />);
    const { container } = mounted;
    await settle(() => text(container).includes('Add a field'));
    expect(
      (byLabel(container, 'Name (the attribute) of field 1') as HTMLInputElement).readOnly,
    ).toBe(true);
    await click(buttonNamed(container, 'Add a field'));
    const second = byLabel(container, 'Name (the attribute) of field 2') as HTMLInputElement;
    await typeInto(second, 'allergens');
    expect(second.readOnly).toBe(false);
    expect(text(container)).toContain('Another field is called allergens');
    expect(buttonNamed(container, 'Publish fields').disabled).toBe(true);
    await typeInto(second, 'allergens2');
    expect(second.value).toBe('allergens2');
    expect(text(container)).not.toContain('Another field is called');
    expect(buttonNamed(container, 'Publish fields').disabled).toBe(false);
    expect(calls.some((call) => call[0] === 'publishSchema')).toBe(false);
  });

  it('names the field in every control (F22)', async () => {
    const { api } = fakeStorefront({ schema: async () => schemaOf([ALLERGENS]) });
    mounted = await mount(<FieldsSection storefront={api} config={adminConfig()} />);
    const { container } = mounted;
    await settle(() => text(container).includes('Add a field'));
    for (const name of [
      'Label of allergens',
      'Type of allergens',
      'Move allergens up',
      'Move allergens down',
      'Delete field allergens',
      'Remove value nuts of allergens',
      'Value 1 id of allergens',
      'Value 2 label of allergens',
      'Other words for value 1 of allergens',
    ]) {
      expect(byLabel(container, name)).toBeDefined();
    }
  });
});

describe('the storefront page section (2.4, 3, F11, F19)', () => {
  const OWNER = 'a'.repeat(64);

  it('no Save for the address it already has; says when an address is taken', async () => {
    const { api } = fakeStorefront({
      view: async () => ({ ...VIEW, slug: 'cafe', url: 'https://askr.elisym.network/s/cafe' }),
      setSlug: async () => {
        throw new ApiError(409, 'slug_refused', { reason: 'taken' });
      },
    });
    mounted = await mount(
      <StorefrontSection storefront={api} owner={OWNER} config={adminConfig()} />,
    );
    const { container } = mounted;
    const field = container.querySelector('#storefront-slug') as HTMLInputElement;
    await settle(() => field.value === 'cafe');
    expect(buttonNamed(container, 'Save address').disabled).toBe(true);
    await typeInto(field, ' CAFE ');
    expect(buttonNamed(container, 'Save address').disabled).toBe(true);
    await typeInto(field, 'cafe-2');
    await click(buttonNamed(container, 'Save address'));
    await settle(() => text(container).includes('Another store uses that address'));
  });

  it('lets the address go only on a second press; Keep it cancels', async () => {
    const { api, calls } = fakeStorefront({
      view: async () => ({ ...VIEW, slug: 'cafe', url: 'https://askr.elisym.network/s/cafe' }),
    });
    mounted = await mount(
      <StorefrontSection storefront={api} owner={OWNER} config={adminConfig()} />,
    );
    const { container } = mounted;
    await settle(() => text(container).includes('Let it go'));
    await click(buttonNamed(container, 'Let it go'));
    expect(calls.some((call) => call[0] === 'releaseSlug')).toBe(false);
    expect(text(container)).toContain('Let cafe go?');
    await click(buttonNamed(container, 'Keep it'));
    expect(text(container)).not.toContain('Let cafe go?');
    await click(buttonNamed(container, 'Let it go'));
    await click(buttonNamed(container, 'Yes, let it go'));
    await settle(() => text(container).includes('Address let go.'));
    expect(calls.filter((call) => call[0] === 'releaseSlug')).toHaveLength(1);
  });

  it('a proven site shows as proven, with no check; a takedown is said', async () => {
    const { api } = fakeStorefront({
      view: async () => ({ ...VIEW, takenDown: true, verifiedOrigins: ['https://tea.example'] }),
    });
    mounted = await mount(
      <StorefrontSection storefront={api} owner={OWNER} config={adminConfig()} />,
    );
    const { container } = mounted;
    await settle(() => text(container).includes('taken down'));
    expect(text(container)).toContain('proven');
    expect(
      container.querySelector('[aria-label="Check this site: https://tea.example"]'),
    ).toBeNull();
  });

  it.each([
    ['not_found', 'names your Store ID'],
    ['fetch_failed', 'could not be read'],
    ['blocked', 'refused the check'],
    ['not_configured', 'is not one of your store'],
  ])('a site check refused with %s says why, naming the site', async (reason, said) => {
    const { api } = fakeStorefront({
      verifySite: async () => {
        throw new ApiError(409, 'site_not_proven', { reason });
      },
    });
    mounted = await mount(
      <StorefrontSection storefront={api} owner={OWNER} config={adminConfig()} />,
    );
    const { container } = mounted;
    await settle(
      () => container.querySelector('[aria-label="Check this site: https://tea.example"]') !== null,
    );
    await click(byLabel(container, 'Check this site: https://tea.example'));
    await settle(() => text(container).includes(said));
    expect(text(container)).toContain('https://tea.example');
    expect(text(container)).not.toContain('new Store ID');
  });
});

describe('translations (7, m7, F12)', () => {
  function translationsApi(
    strings: {
      hash: string;
      text: string;
      machine?: string;
      keptSource?: true;
      override?: string;
    }[],
  ) {
    const saved: unknown[][] = [];
    const reads: string[] = [];
    const api = {
      translations: async (lang: string) => {
        reads.push(lang);
        return { lang, strings };
      },
      setTranslation: async (...args: unknown[]) => {
        saved.push(args);
        return { ok: true };
      },
    } as unknown as StorefrontApi;
    return { api, saved, reads };
  }
  const SOUP = { hash: 'a'.repeat(64), text: 'Soup', machine: 'Broth' };
  const TEA = { hash: 'b'.repeat(64), text: 'Tea', machine: 'Tee', override: 'Tee!' };
  const config = adminConfig({
    language: 'en',
    storefront: { handoff: 'link', languages: ['en', 'de', 'fr'], listTotal: true },
  });

  it('leaves the catalog language out, prefers the merchant own text, marks only machine ones', async () => {
    const { api } = translationsApi([SOUP, TEA]);
    mounted = await mount(<TranslationsSection storefront={api} config={config} />);
    const { container } = mounted;
    await settle(() => text(container).includes('Soup'));
    const options = [...container.querySelectorAll('select[aria-label="Language"] option')].map(
      (option) => option.textContent,
    );
    expect(options).toEqual(['de', 'fr']);
    expect((byLabel(container, 'Translation of Tea') as HTMLInputElement).value).toBe('Tee!');
    expect((byLabel(container, 'Translation of Soup') as HTMLInputElement).value).toBe('Broth');
    expect(container.querySelectorAll('li')[1]?.textContent).not.toContain('machine translated');
    expect(container.querySelectorAll('li')[0]?.textContent).toContain('machine translated');
  });

  it('Approve saves the machine text as is; a save keeps what is typed elsewhere, with no reload', async () => {
    const { api, saved, reads } = translationsApi([SOUP, TEA]);
    mounted = await mount(<TranslationsSection storefront={api} config={config} />);
    const { container } = mounted;
    await settle(() => text(container).includes('Soup'));
    const tea = byLabel(container, 'Translation of Tea') as HTMLInputElement;
    await typeInto(tea, 'Tea hot');
    await click(buttonNamed(container, 'Approve'));
    await settle(() => saved.length === 1);
    expect(saved[0]).toEqual(['de', SOUP.hash, 'Broth']);
    expect(tea.value).toBe('Tea hot');
    expect(reads).toEqual(['de']);
    // Approved: no longer machine, and nothing left to save.
    await settle(
      () => !(container.querySelectorAll('li')[0]?.textContent ?? '').includes('machine'),
    );
    const soupButton = container.querySelectorAll('li')[0]?.querySelector('button');
    expect(soupButton?.textContent).toBe('Save');
    expect(soupButton?.disabled).toBe(true);
  });

  it('a source text kept for a changed number says so, offers no Approve, takes the merchant own', async () => {
    const kept = { hash: 'c'.repeat(64), text: '5 oz', machine: '5 oz', keptSource: true as const };
    const { api, saved } = translationsApi([kept]);
    mounted = await mount(<TranslationsSection storefront={api} config={config} />);
    const { container } = mounted;
    await settle(() => text(container).includes('5 oz'));
    const row = container.querySelectorAll('li')[0];
    expect(row?.textContent).toContain('kept in the source language (a number or unit differed)');
    expect(row?.textContent).not.toContain('machine translated');
    const button = row?.querySelector('button');
    expect(button?.textContent).toBe('Save');
    expect(button?.disabled).toBe(true);
    await typeInto(byLabel(container, 'Translation of 5 oz') as HTMLInputElement, '5 Unzen');
    expect(button?.disabled).toBe(false);
    await click(buttonNamed(container, 'Save'));
    await settle(() => saved.length === 1);
    expect(saved[0]).toEqual(['de', kept.hash, '5 Unzen']);
  });

  it('a kept source text the merchant has translated shows their text and no kept note (round 5 F7)', async () => {
    const kept = {
      hash: 'd'.repeat(64),
      text: '5 oz',
      machine: '5 oz',
      keptSource: true as const,
      override: '5 Unzen',
    };
    const { api } = translationsApi([kept]);
    mounted = await mount(<TranslationsSection storefront={api} config={config} />);
    const { container } = mounted;
    await settle(() => text(container).includes('5 oz'));
    expect((byLabel(container, 'Translation of 5 oz') as HTMLInputElement).value).toBe('5 Unzen');
    const row = container.querySelectorAll('li')[0];
    expect(row?.textContent).not.toContain('kept in the source language');
    expect(row?.textContent).not.toContain('machine translated');
  });

  it('trims what is saved; clearing sends null, not an empty text', async () => {
    const { api, saved } = translationsApi([TEA]);
    mounted = await mount(<TranslationsSection storefront={api} config={config} />);
    const { container } = mounted;
    await settle(() => text(container).includes('Tea'));
    const tea = byLabel(container, 'Translation of Tea') as HTMLInputElement;
    await typeInto(tea, '  Green tea  ');
    await click(buttonNamed(container, 'Save'));
    await settle(() => saved.length === 1);
    expect(saved[0]).toEqual(['de', TEA.hash, 'Green tea']);
    expect(tea.value).toBe('Green tea');
    await typeInto(tea, '   ');
    await click(buttonNamed(container, 'Save'));
    await settle(() => saved.length === 2);
    expect(saved[1]).toEqual(['de', TEA.hash, null]);
    // Back to the machine text once the merchant's own is gone.
    expect(tea.value).toBe('Tee');
  });

  it('flags languages beyond the plan and leaves them out; an unknown plan flags nothing', async () => {
    const { api } = translationsApi([]);
    mounted = await mount(
      <TranslationsSection storefront={api} config={config} tier={FREE_TIER} />,
    );
    const { container } = mounted;
    expect(text(container)).toContain('Your plan translates 1 language');
    expect(text(container)).toContain('fr is not translated');
    const options = [...container.querySelectorAll('select[aria-label="Language"] option')].map(
      (option) => option.textContent,
    );
    expect(options).toEqual(['de']);
    await mounted.unmount();
    mounted = await mount(
      <TranslationsSection
        storefront={api}
        config={config}
        tier={{ ...FREE_TIER, name: 'enterprise' }}
      />,
    );
    expect(text(mounted.container)).not.toContain('Your plan translates');
    expect(mounted.container.querySelectorAll('option')).toHaveLength(2);
  });

  it('cuts a long source text in the field name', async () => {
    const long = 'x'.repeat(200);
    const { api } = translationsApi([{ hash: 'c'.repeat(64), text: long }]);
    mounted = await mount(<TranslationsSection storefront={api} config={config} />);
    const { container } = mounted;
    await settle(() => container.querySelector('input') !== null);
    expect(container.querySelector('input')?.getAttribute('aria-label')).toBe(
      `Translation of ${'x'.repeat(60)}...`,
    );
  });
});

describe('a store with no site of its own (Q5, F10)', () => {
  async function form(origins: string, onSubmit: () => Promise<string>) {
    mounted = await mount(
      <StoreSettingsForm
        initial={{ ...EMPTY_FORM, name: 'Cafe', storefront: true, origins }}
        submitLabel="Sign and save"
        onSubmit={onSubmit}
      />,
    );
    return mounted.container;
  }

  it('a field of commas is no site: the copy is asked for, and a form submit is refused', async () => {
    const onSubmit = vi.fn(async () => 'saved');
    const container = await form(' , ,', onSubmit);
    expect(text(container)).toContain('a lost secret key cannot be recovered');
    expect(text(container)).not.toContain('under Advanced');
    expect(buttonNamed(container, 'Sign and save').disabled).toBe(true);
    await act(async () => {
      container.querySelector('form')?.dispatchEvent(new Event('submit', { bubbles: true }));
    });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(text(container)).toContain('Tick that you have a copy');
    await click(labelBox(container, 'I have a copy of my secret key'));
    await act(async () => {
      container.querySelector('form')?.dispatchEvent(new Event('submit', { bubbles: true }));
    });
    await settle(() => onSubmit.mock.calls.length === 1);
  });

  it('a real site asks for nothing', async () => {
    const container = await form('shop.example', async () => 'saved');
    expect(text(container)).not.toContain('cannot be recovered');
    expect(buttonNamed(container, 'Sign and save').disabled).toBe(false);
  });
});

describe('storefront settings keep the logo and strict note (2.4)', () => {
  it('reads them from the config and signs them back', () => {
    const logo = 'c'.repeat(64);
    const config = adminConfig({
      storefront: {
        handoff: 'link',
        languages: ['de'],
        listTotal: true,
        strictNote: 'Ask staff',
        logo,
      },
    });
    const read = formOfConfig(config, undefined);
    expect([read.logo, read.strictNote]).toEqual([logo, 'Ask staff']);
    const input = configInputOf(read, { assistant: ASSISTANT, serverKey: SERVER_KEY }, 1);
    expect(input.storefront).toMatchObject({ logo, strictNote: 'Ask staff' });
  });
});

describe('the storefront tabs in the shell', () => {
  function shellProps(withStorefront: boolean) {
    const deps = sessionDeps(fakeApi(), fakeReader([]));
    const { api } = fakeStorefront();
    return {
      deps: withStorefront ? { ...deps, storefront: api } : deps,
      view: storeView(),
      config: adminConfig({
        storefront: { handoff: 'link' as const, languages: ['de'], listTotal: true },
      }),
      configFromServer: false,
      storedTruncated: false,
      configError: '',
      configUnreadableAt: undefined,
      reloadWarning: '',
      reload: async () => true,
      reloadConfig: async () => true,
      onSignOut: () => undefined,
      onReplaceKey: () => undefined,
    };
  }
  const tab = (container: HTMLElement, label: string) =>
    [...container.querySelectorAll('nav[aria-label="Sections"] button')].find((button) =>
      (button.textContent ?? '').includes(label),
    );

  it('shows the page, QR codes and translations under Storefront', async () => {
    mounted = await mount(<Shell {...shellProps(true)} />);
    const { container } = mounted;
    expect(tab(container, 'Fields')).toBeDefined();
    const storefront = tab(container, 'Storefront');
    if (!(storefront instanceof HTMLElement)) {
      throw new Error('no Storefront tab');
    }
    await click(storefront);
    await settle(() => text(container).includes('Translations'));
    expect(text(container)).toContain('Storefront page');
    expect(text(container)).toContain('QR codes');
  });

  it('has no Fields or Storefront tab without the storefront API; a real session has it', async () => {
    mounted = await mount(<Shell {...shellProps(false)} />);
    expect(tab(mounted.container, 'Fields')).toBeUndefined();
    expect(tab(mounted.container, 'Storefront')).toBeUndefined();
    expect(createSessionDeps(secretKeySigner(OWNER_KEY)).storefront).toBeDefined();
  });
});
