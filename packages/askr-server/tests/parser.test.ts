import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';
import ExcelJS from 'exceljs';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { ParserBusyError, ParserPool } from '../src/parser/pool';

const ENTRY = fileURLToPath(new URL('../dist/parser-child.js', import.meta.url));
const fixture = (name: string) =>
  fileURLToPath(new URL(`./parser-fixtures/${name}`, import.meta.url));
const pool = new ParserPool({ entry: ENTRY, requireOomAdjust: false });

/** A one-font PDF whose pages carry `texts` (an empty string: a page with no text layer). */
function pdfOf(texts: string[]): Uint8Array {
  const objects: string[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${texts.map((_text, index) => `${3 + index * 2} 0 R`).join(' ')}] /Count ${texts.length} >>`,
  ];
  const font = 3 + texts.length * 2;
  for (const [index, text] of texts.entries()) {
    const stream =
      text === '' ? '0 0 1 rg 20 20 200 100 re f' : `BT /F1 14 Tf 20 150 Td (${text}) Tj ET`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents ${4 + index * 2} 0 R /Resources << /Font << /F1 ${font} 0 R >> >> >>`,
    );
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  }
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(out.length);
    out += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets
    .map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`)
    .join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

/** A one-entry ZIP whose headers state `declared` as the inflated size. */
function zipOf(name: string, content: Buffer, declared = content.length): Uint8Array {
  const data = deflateRawSync(content);
  const crc = crc32(content);
  const nameBytes = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(declared, 22);
  local.writeUInt16LE(nameBytes.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(declared, 24);
  central.writeUInt16LE(nameBytes.length, 28);
  const centralOffset = local.length + nameBytes.length + data.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + nameBytes.length, 12);
  end.writeUInt32LE(centralOffset, 16);
  return new Uint8Array(Buffer.concat([local, nameBytes, data, central, nameBytes, end]));
}

describe('the parser child (5.7)', () => {
  it('reads CSV lines as rows and plain text as lines', async () => {
    const csv = await pool.parse(
      new TextEncoder().encode('title,price\nLatte,4.5\n\nTea,2'),
      'text',
      1,
    );
    expect(csv).toEqual({
      ok: true,
      file: {
        units: [
          { ref: { kind: 'row', file: 1, row: 0 }, text: 'title,price' },
          { ref: { kind: 'row', file: 1, row: 1 }, text: 'Latte,4.5' },
          { ref: { kind: 'row', file: 1, row: 3 }, text: 'Tea,2' },
        ],
        images: [],
      },
    });
    const text = await pool.parse(new TextEncoder().encode('Soup of the day\nBread'), 'text', 0);
    expect(text.ok && text.file.units[1]).toEqual({
      ref: { kind: 'lines', file: 0, from: 1, to: 1 },
      text: 'Bread',
    });
  });

  it('turns a photo into an upright JPEG within 2048 px', async () => {
    const png = await sharp({
      create: { width: 3000, height: 1000, channels: 3, background: { r: 9, g: 9, b: 9 } },
    })
      .png()
      .toBuffer();
    const result = await pool.parse(new Uint8Array(png), 'image', 4);
    if (!result.ok) {
      throw new Error(result.reason);
    }
    const [image] = result.file.images;
    expect(image?.ref).toEqual({ kind: 'image', file: 4 });
    const meta = await sharp(Buffer.from(image?.data ?? '', 'base64')).metadata();
    expect([meta.format, meta.width]).toEqual(['jpeg', 2048]);
  });

  it('reads a PDF text layer as blocks, renders a page without one, refuses over 10 pages', async () => {
    const result = await pool.parse(pdfOf(['Latte 4.50 contains milk', '']), 'pdf', 2);
    if (!result.ok) {
      throw new Error(result.reason);
    }
    expect(result.file.units).toEqual([
      { ref: { kind: 'block', file: 2, page: 0, block: 0 }, text: 'Latte 4.50 contains milk' },
    ]);
    expect(result.file.images.map((image) => image.ref)).toEqual([
      { kind: 'image', file: 2, page: 1 },
    ]);
    const long = await pool.parse(
      pdfOf(Array.from({ length: 11 }, () => 'Page text long enough')),
      'pdf',
      0,
    );
    expect(long).toEqual({ ok: false, reason: 'too_many_pages' });
    expect(await pool.parse(new TextEncoder().encode('%PDF-1.4 broken'), 'pdf', 0)).toEqual({
      ok: false,
      reason: 'unreadable',
    });
  });

  it('reads XLSX rows with their sheet, after the zip pre-pass', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Menu');
    sheet.addRow(['Title', 'Price', 'Allergens']);
    sheet.addRow(['Latte', 4.5, 'milk']);
    const bytes = new Uint8Array(await workbook.xlsx.writeBuffer());
    const result = await pool.parse(bytes, 'xlsx', 3);
    if (!result.ok) {
      throw new Error(result.reason);
    }
    expect(result.file.units).toEqual([
      { ref: { kind: 'row', file: 3, sheet: 'Menu', row: 0 }, text: 'Title | Price | Allergens' },
      { ref: { kind: 'row', file: 3, sheet: 'Menu', row: 1 }, text: 'Latte | 4.5 | milk' },
    ]);
  });

  it('stops a zip bomb at the pre-pass, whether its sizes are honest or lie', async () => {
    const zeros = Buffer.alloc(110 * 1024 * 1024);
    expect(await pool.parse(zipOf('xl/a.xml', zeros), 'xlsx', 0)).toEqual({
      ok: false,
      reason: 'zip_bomb',
    });
    const lying = await pool.parse(zipOf('xl/a.xml', Buffer.alloc(5 * 1024 * 1024), 10), 'xlsx', 0);
    expect(lying.ok).toBe(false);
  });
});

describe('the parser pool (5.7, N15)', () => {
  it('kills a child past its time or its memory', async () => {
    const slow = new ParserPool({ entry: fixture('sleepy-child.mjs'), timeoutMs: 50 });
    expect(await slow.parse(new Uint8Array([1]), 'text', 0)).toEqual({
      ok: false,
      reason: 'timeout',
    });
    const hungry = new ParserPool({
      entry: fixture('hungry-child.mjs'),
      maxRssBytes: 128 * 1024 * 1024,
      timeoutMs: 20_000,
    });
    expect(await hungry.parse(new Uint8Array([1]), 'text', 0)).toEqual({
      ok: false,
      reason: 'memory',
    });
  });

  it('refuses an answer of another shape, and one from a child that kept its OOM score', async () => {
    const lying = new ParserPool({ entry: fixture('lying-child.mjs') });
    expect(await lying.parse(new Uint8Array([1]), 'text', 0)).toEqual({
      ok: false,
      reason: 'unreadable',
    });
    // The real child on a system without /proc cannot set its score: refused when required.
    const strict = new ParserPool({ entry: ENTRY, requireOomAdjust: true });
    const answer = await strict.parse(new TextEncoder().encode('a'), 'text', 0);
    if (process.platform === 'linux') {
      expect(answer.ok).toBe(true);
    } else {
      expect(answer).toEqual({ ok: false, reason: 'oom_adjust' });
    }
  });

  it('past its waiting cap a pool refuses at once as busy; a freed place takes the next file', async () => {
    const capped = new ParserPool({
      entry: fixture('sleepy-child.mjs'),
      requireOomAdjust: false,
      concurrency: 2,
      maxWaiting: 1,
    });
    const running = [
      capped.encodeMedia(new Uint8Array([1])),
      capped.encodeMedia(new Uint8Array([1])),
    ];
    const waiting = capped.parse(new Uint8Array([1]), 'text', 2);
    expect([capped.active, capped.queued]).toEqual([2, 1]);
    await expect(capped.encodeMedia(new Uint8Array([1]))).rejects.toBeInstanceOf(ParserBusyError);
    await expect(capped.parse(new Uint8Array([1]), 'text', 3)).rejects.toBeInstanceOf(
      ParserBusyError,
    );
    expect([capped.active, capped.queued]).toEqual([2, 1]);
    await Promise.all([...running, waiting]);
    expect([capped.active, capped.queued]).toEqual([0, 0]);
    // Room again: taken, not refused.
    expect(await capped.parse(new Uint8Array([1]), 'text', 4)).toMatchObject({ ok: true });
  });

  it('with no room to wait, a free slot still takes a file; only a full pool refuses (S17)', async () => {
    const pool = new ParserPool({
      entry: fixture('sleepy-child.mjs'),
      requireOomAdjust: false,
      concurrency: 1,
      maxWaiting: 0,
    });
    const first = pool.parse(new Uint8Array([1]), 'text', 0);
    expect([pool.active, pool.queued]).toEqual([1, 0]);
    await expect(pool.parse(new Uint8Array([1]), 'text', 1)).rejects.toBeInstanceOf(
      ParserBusyError,
    );
    expect(await first).toMatchObject({ ok: true });
    expect(await pool.parse(new Uint8Array([1]), 'text', 2)).toMatchObject({ ok: true });
  });

  it('runs one child at a time by default: two files wait for each other', async () => {
    const sleepy = new ParserPool({ entry: fixture('sleepy-child.mjs'), requireOomAdjust: false });
    const started = Date.now();
    const first = sleepy.parse(new Uint8Array([1]), 'text', 0);
    const second = sleepy.parse(new Uint8Array([1]), 'text', 1);
    expect(sleepy.queued).toBe(1);
    await Promise.all([first, second]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(550);
  });
});
