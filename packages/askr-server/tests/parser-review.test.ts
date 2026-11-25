import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';
import ExcelJS from 'exceljs';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { ParserPool } from '../src/parser/pool';
import {
  MAX_CELL_CHARS,
  MAX_ROWS,
  MAX_SHEETS,
  MAX_UNIT_CHARS,
  ZIP_MAX_ENTRIES,
} from '../src/parser/protocol';

const ENTRY = fileURLToPath(new URL('../dist/parser-child.js', import.meta.url));
const fixture = (name: string) =>
  fileURLToPath(new URL(`./parser-fixtures/${name}`, import.meta.url));
/**
 * The tests that build or parse a large file: past the default 30 s on a loaded machine. The
 * pool's own child timeout is as long, so a slow child is never read as a cap it did not hit.
 */
const HEAVY_TEST_MS = 120_000;
const pool = new ParserPool({ entry: ENTRY, requireOomAdjust: false, timeoutMs: HEAVY_TEST_MS });

/** A ZIP of deflated entries; `declared` overrides an entry's stated inflated size. */
function zipOf(entries: { name: string; content: Buffer; declared?: number }[]): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const data = deflateRawSync(entry.content);
    const crc = crc32(entry.content);
    const name = Buffer.from(entry.name);
    const declared = entry.declared ?? entry.content.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(declared, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(declared, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, data);
    centrals.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const centralBytes = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, centralBytes, end]));
}

/** Bytes of one random bit each: they deflate about 8 to 1, under the ratio cap. */
function lowEntropy(size: number): Buffer {
  const bytes = randomBytes(size);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = (bytes[index] ?? 0) & 1;
  }
  return bytes;
}

/** A PDF of one page whose text lines sit at these heights (14 pt type). */
function pdfWithLines(lines: { text: string; y: number }[]): Uint8Array {
  const stream = lines
    .map((line) => `BT /F1 14 Tf 20 ${line.y} Td (${line.text}) Tj ET`)
    .join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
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

describe('the XLSX pre-pass caps, each alone (5.7, N16)', () => {
  it(
    'stops at 100 MB inflated in all, though no entry passes the ratio',
    async () => {
      const half = 55 * 1024 * 1024;
      const bytes = zipOf([
        { name: 'xl/a.xml', content: lowEntropy(half) },
        { name: 'xl/b.xml', content: lowEntropy(half) },
      ]);
      expect(await pool.parse(bytes, 'xlsx', 0)).toEqual({ ok: false, reason: 'zip_bomb' });
    },
    HEAVY_TEST_MS,
  );

  it('stops an entry past the ratio, though the total is small', async () => {
    const bytes = zipOf([{ name: 'xl/a.xml', content: Buffer.alloc(1024 * 1024) }]);
    expect(await pool.parse(bytes, 'xlsx', 0)).toEqual({ ok: false, reason: 'zip_bomb' });
  });

  it('stops past 1 000 entries', async () => {
    const entries = Array.from({ length: ZIP_MAX_ENTRIES + 1 }, (_unused, index) => ({
      name: `xl/${index}.xml`,
      content: Buffer.from('a'),
    }));
    expect(await pool.parse(zipOf(entries), 'xlsx', 0)).toEqual({
      ok: false,
      reason: 'zip_entries',
    });
  });

  it('refuses an entry whose stated size is a lie (validateEntrySizes)', async () => {
    const bytes = zipOf([{ name: 'xl/a.xml', content: lowEntropy(64 * 1024), declared: 10 }]);
    expect(await pool.parse(bytes, 'xlsx', 0)).toEqual({ ok: false, reason: 'bad_zip' });
  });
});

describe('the sheet and text caps (5.7)', () => {
  it(
    'reads at most 20 sheets, cuts a cell at 2 048 characters and a row at 4 000',
    async () => {
      const workbook = new ExcelJS.Workbook();
      for (let index = 0; index <= MAX_SHEETS; index += 1) {
        workbook.addWorksheet(`S${index}`).addRow([`row of ${index}`]);
      }
      workbook.getWorksheet('S0')?.addRow(['x'.repeat(MAX_CELL_CHARS + 50)]);
      workbook
        .getWorksheet('S0')
        ?.addRow(['a'.repeat(2_000), 'b'.repeat(2_000), 'c'.repeat(2_000)]);
      const result = await pool.parse(new Uint8Array(await workbook.xlsx.writeBuffer()), 'xlsx', 0);
      if (!result.ok) {
        throw new Error(result.reason);
      }
      const sheets = new Set(
        result.file.units.map((unit) => (unit.ref.kind === 'row' ? unit.ref.sheet : '')),
      );
      expect(sheets.size).toBe(MAX_SHEETS);
      expect(sheets.has(`S${MAX_SHEETS}`)).toBe(false);
      expect(result.file.units[1]?.text).toBe('x'.repeat(MAX_CELL_CHARS));
      expect(result.file.units[2]?.text.length).toBe(MAX_UNIT_CHARS);
    },
    HEAVY_TEST_MS,
  );

  it(
    'reads at most 20 000 rows of a sheet',
    async () => {
      const workbook = new ExcelJS.Workbook();
      const sheet = workbook.addWorksheet('Big');
      for (let index = 0; index <= MAX_ROWS; index += 1) {
        sheet.addRow([index]);
      }
      const result = await pool.parse(new Uint8Array(await workbook.xlsx.writeBuffer()), 'xlsx', 0);
      expect(result.ok && result.file.units.length).toBe(MAX_ROWS);
    },
    HEAVY_TEST_MS,
  );

  it(
    'cuts a text line at 4 000 characters and reads at most 20 000 lines',
    async () => {
      const long = await pool.parse(
        new TextEncoder().encode('y'.repeat(MAX_UNIT_CHARS + 9)),
        'text',
        0,
      );
      expect(long.ok && long.file.units[0]?.text.length).toBe(MAX_UNIT_CHARS);
      const many = Array.from({ length: MAX_ROWS + 3 }, (_unused, index) => `line ${index}`).join(
        '\n',
      );
      const result = await pool.parse(new TextEncoder().encode(many), 'text', 0);
      expect(result.ok && result.file.units.length).toBe(MAX_ROWS);
    },
    HEAVY_TEST_MS,
  );

  it(
    'refuses an answer past the output cap',
    async () => {
      const line = 'z'.repeat(MAX_UNIT_CHARS);
      const text = Array.from({ length: 13_000 }, () => line).join('\n');
      expect(await pool.parse(new TextEncoder().encode(text), 'text', 0)).toEqual({
        ok: false,
        reason: 'too_large',
      });
    },
    HEAVY_TEST_MS,
  );
});

describe('images and PDF blocks in the child (5.7)', () => {
  it('refuses an image past the pixel cap, and turns a photo upright', async () => {
    const huge = await sharp({
      create: { width: 8000, height: 6000, channels: 3, background: { r: 0, g: 0, b: 0 } },
    })
      .png({ compressionLevel: 9 })
      .toBuffer();
    expect((await pool.parse(new Uint8Array(huge), 'image', 0)).ok).toBe(false);
    const sideways = await sharp({
      create: { width: 300, height: 100, channels: 3, background: { r: 9, g: 9, b: 9 } },
    })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer();
    const result = await pool.parse(new Uint8Array(sideways), 'image', 0);
    if (!result.ok) {
      throw new Error(result.reason);
    }
    const meta = await sharp(Buffer.from(result.file.images[0]?.data ?? '', 'base64')).metadata();
    expect([meta.width, meta.height]).toEqual([100, 300]);
  });

  it('splits a page into blocks at a gap of 1.5 lines, keeps close lines together', async () => {
    const result = await pool.parse(
      pdfWithLines([
        { text: 'Soup of the day', y: 170 },
        { text: 'Tomato 5', y: 155 },
        { text: 'Bread 2 baked daily', y: 60 },
      ]),
      'pdf',
      1,
    );
    if (!result.ok) {
      throw new Error(result.reason);
    }
    expect(result.file.units).toEqual([
      { ref: { kind: 'block', file: 1, page: 0, block: 0 }, text: 'Soup of the day\nTomato 5' },
      { ref: { kind: 'block', file: 1, page: 0, block: 1 }, text: 'Bread 2 baked daily' },
    ]);
  });
});

describe('the parser pool (5.7, N15)', () => {
  it('refuses a child that writes past the output cap', async () => {
    const loud = new ParserPool({ entry: fixture('loud-child.mjs'), requireOomAdjust: false });
    expect(await loud.parse(new Uint8Array([1]), 'text', 0)).toEqual({
      ok: false,
      reason: 'too_large',
    });
  });

  it('gives a child no secret of the server: PATH only', async () => {
    process.env.ASKR_TEST_SECRET = 'do-not-pass';
    try {
      const curious = new ParserPool({ entry: fixture('env-child.mjs'), requireOomAdjust: false });
      expect(await curious.parse(new Uint8Array([1]), 'text', 0)).toEqual({
        ok: false,
        reason: 'clean',
      });
    } finally {
      delete process.env.ASKR_TEST_SECRET;
    }
  });

  it('hands a finished slot straight to the next waiter: never more than its concurrency', async () => {
    const handOff = new ParserPool({ entry: ENTRY, concurrency: 1, requireOomAdjust: false });
    let running = 0;
    let most = 0;
    const releases: (() => void)[] = [];
    const firstDone: { promise?: Promise<void> } = {};
    // Each child is a promise the test ends by hand.
    Object.assign(handOff, {
      runChild: () => {
        running += 1;
        most = Math.max(most, running);
        const done = new Promise<{ ok: true; value: { ok: false; error: string } }>((resolve) =>
          releases.push(() => {
            running -= 1;
            resolve({ ok: true, value: { ok: false, error: 'stub' } });
          }),
        );
        firstDone.promise ??= done.then(() => undefined);
        return done;
      },
    });
    const first = handOff.parse(new Uint8Array([1]), 'text', 0);
    const second = handOff.parse(new Uint8Array([1]), 'text', 1);
    let third: Promise<unknown> | undefined;
    // Registered after the first job's own continuation: runs between its release and the
    // waiter's wake-up, where a freed slot would let a third child start.
    void firstDone.promise?.then(() => {
      third = handOff.parse(new Uint8Array([1]), 'text', 2);
    });
    releases[0]?.();
    await first;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(handOff.active).toBe(1);
    releases[1]?.();
    await second;
    await new Promise((resolve) => setTimeout(resolve, 10));
    releases[2]?.();
    await third;
    expect(most).toBe(1);
    expect(handOff.active).toBe(0);
  });

  it('encodes media in the child: WebP within 2048 px, nothing for what is no image', async () => {
    const png = await sharp({
      create: { width: 3000, height: 1000, channels: 3, background: { r: 1, g: 2, b: 3 } },
    })
      .png()
      .toBuffer();
    const encoded = await pool.encodeMedia(new Uint8Array(png));
    expect([encoded?.width, encoded?.height]).toEqual([2048, 683]);
    expect((await sharp(encoded?.data).metadata()).format).toBe('webp');
    expect(await pool.encodeMedia(new TextEncoder().encode('<svg/>'))).toBeUndefined();
    const lying = new ParserPool({ entry: fixture('lying-child.mjs'), requireOomAdjust: false });
    expect(await lying.encodeMedia(new Uint8Array(png))).toBeUndefined();
  });
});
