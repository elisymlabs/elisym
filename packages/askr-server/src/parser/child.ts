/**
 * The parser child (5.7): one untrusted import file in on stdin, its text units and page images
 * out as one JSON line on stdout. It runs in its own process, so a hostile file can only take
 * this process down; the parent bounds its time and memory and reads nothing else from it.
 * Its first act is to offer itself to the kernel's OOM killer, before it reads any input.
 */
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import yauzl from 'yauzl';
import { MEDIA_MAX_INPUT_PIXELS, MEDIA_MAX_SIDE, MEDIA_WEBP_QUALITY } from '../media/media';
import {
  MAX_CELL_CHARS,
  MAX_OUTPUT_BYTES,
  MAX_PDF_PAGES,
  MAX_ROWS,
  MAX_SHEETS,
  MAX_UNIT_CHARS,
  type ParsedFile,
  type ParsedImage,
  type ParsedUnit,
  type ParserFileType,
  ZIP_MAX_ENTRIES,
  ZIP_MAX_INFLATED_BYTES,
  ZIP_MAX_RATIO,
} from './protocol';

const IMAGE_MAX_SIDE = 2048;
const IMAGE_MAX_INPUT_PIXELS = 40_000_000;
/** A PDF page with less text than this is read as an image (a scan). */
const SCANNED_PAGE_CHARS = 20;

class ParseError extends Error {}

function offerToOomKiller(): boolean {
  try {
    writeFileSync('/proc/self/oom_score_adj', '1000');
    return true;
  } catch {
    return false;
  }
}

async function readStdin(): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return new Uint8Array(Buffer.concat(chunks));
}

function cut(text: string, max: number): string {
  const points = [...text];
  return points.length <= max ? text : points.slice(0, max).join('');
}

async function jpegOf(input: Uint8Array): Promise<string> {
  const data = await sharp(input, { limitInputPixels: IMAGE_MAX_INPUT_PIXELS, failOn: 'error' })
    .rotate()
    .resize({
      width: IMAGE_MAX_SIDE,
      height: IMAGE_MAX_SIDE,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .jpeg({ quality: 85 })
    .toBuffer();
  return data.toString('base64');
}

async function parseImage(bytes: Uint8Array, file: number): Promise<ParsedFile> {
  return {
    units: [],
    images: [{ ref: { kind: 'image', file }, mediaType: 'image/jpeg', data: await jpegOf(bytes) }],
  };
}

interface PdfTextItem {
  str: string;
  transform: number[];
  height: number;
}

function isTextItem(value: unknown): value is PdfTextItem {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const record: Record<string, unknown> = { ...value };
  return typeof record.str === 'string' && Array.isArray(record.transform);
}

/** A page's text in blocks: lines by baseline, a block ends at a gap of 1.5 lines. */
function blocksOf(items: PdfTextItem[]): string[] {
  const lines = new Map<
    number,
    { y: number; height: number; parts: { x: number; text: string }[] }
  >();
  for (const item of items) {
    if (item.str.trim().length === 0) {
      continue;
    }
    const x = item.transform[4] ?? 0;
    const y = Math.round(item.transform[5] ?? 0);
    const line = lines.get(y) ?? { y, height: item.height || 10, parts: [] };
    line.parts.push({ x, text: item.str });
    lines.set(y, line);
  }
  const ordered = [...lines.values()].sort((top, bottom) => bottom.y - top.y);
  const blocks: string[] = [];
  let current: string[] = [];
  let previous: { y: number; height: number } | undefined;
  for (const line of ordered) {
    const text = line.parts
      .sort((left, right) => left.x - right.x)
      .map((part) => part.text)
      .join(' ')
      .replace(/\s+/gu, ' ')
      .trim();
    if (
      previous !== undefined &&
      previous.y - line.y > previous.height * 1.5 &&
      current.length > 0
    ) {
      blocks.push(current.join('\n'));
      current = [];
    }
    current.push(text);
    previous = line;
  }
  if (current.length > 0) {
    blocks.push(current.join('\n'));
  }
  return blocks;
}

async function parsePdf(bytes: Uint8Array, file: number): Promise<ParsedFile> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const { createCanvas } = await import('@napi-rs/canvas');
  const fontsDir = join(
    dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json')),
    'standard_fonts',
  );
  const document = await pdfjs.getDocument({
    // pdfjs 6 has no eval path at all (the CVE-2024-4367 option is gone with it).
    data: bytes,
    disableFontFace: true,
    useSystemFonts: false,
    standardFontDataUrl: `${pathToFileURL(fontsDir).href}/`,
  }).promise;
  if (document.numPages > MAX_PDF_PAGES) {
    throw new ParseError('too_many_pages');
  }
  const units: ParsedUnit[] = [];
  const images: ParsedImage[] = [];
  for (let number = 1; number <= document.numPages; number += 1) {
    const page = await document.getPage(number);
    const content = await page.getTextContent();
    const blocks = blocksOf(content.items.flatMap((item) => (isTextItem(item) ? [item] : [])));
    const textLength = blocks.reduce((sum, block) => sum + block.length, 0);
    if (textLength >= SCANNED_PAGE_CHARS) {
      for (const [index, block] of blocks.entries()) {
        units.push({
          ref: { kind: 'block', file, page: number - 1, block: index },
          text: cut(block, MAX_UNIT_CHARS),
        });
      }
      continue;
    }
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min(3, IMAGE_MAX_SIDE / Math.max(base.width, base.height));
    const viewport = page.getViewport({ scale });
    const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
    await page.render({
      canvasContext: canvas.getContext('2d') as never,
      viewport,
      canvas: canvas as never,
    }).promise;
    images.push({
      ref: { kind: 'image', file, page: number - 1 },
      mediaType: 'image/jpeg',
      data: await jpegOf(new Uint8Array(canvas.toBuffer('image/png'))),
    });
  }
  return { units, images };
}

/**
 * The XLSX pre-pass (5.7, N16): every entry really inflated and counted, never trusting the
 * sizes the archive declares; a bomb stops at the caps before any spreadsheet code reads it.
 */
function checkZip(bytes: Uint8Array): Promise<void> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(
      Buffer.from(bytes),
      { lazyEntries: true, validateEntrySizes: true },
      (openError, zip) => {
        if (openError || zip === undefined) {
          reject(new ParseError('bad_zip'));
          return;
        }
        let entries = 0;
        let total = 0;
        const fail = (reason: string) => {
          zip.close();
          reject(new ParseError(reason));
        };
        zip.on('entry', (entry: yauzl.Entry) => {
          entries += 1;
          if (entries > ZIP_MAX_ENTRIES) {
            fail('zip_entries');
            return;
          }
          zip.openReadStream(entry, (streamError, stream) => {
            if (streamError || stream === undefined) {
              fail('bad_zip');
              return;
            }
            let inflated = 0;
            stream.on('data', (chunk: Buffer) => {
              inflated += chunk.length;
              total += chunk.length;
              const compressed = Math.max(entry.compressedSize, 1);
              if (total > ZIP_MAX_INFLATED_BYTES || inflated / compressed > ZIP_MAX_RATIO) {
                stream.destroy();
                fail('zip_bomb');
              }
            });
            stream.on('error', () => fail('bad_zip'));
            stream.on('end', () => zip.readEntry());
          });
        });
        zip.on('end', () => resolve());
        zip.on('error', () => fail('bad_zip'));
        zip.readEntry();
      },
    );
  });
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }
  if (typeof value === 'object') {
    const record: Record<string, unknown> = { ...value };
    if (typeof record.text === 'string') {
      return record.text;
    }
    if (Array.isArray(record.richText)) {
      return record.richText
        .map((part: unknown) =>
          typeof part === 'object' && part !== null && 'text' in part ? String(part.text) : '',
        )
        .join('');
    }
    if ('result' in record) {
      return cellText(record.result);
    }
    if (value instanceof Date) {
      return value.toISOString().slice(0, 10);
    }
    return '';
  }
  return String(value);
}

async function parseXlsx(bytes: Uint8Array, file: number): Promise<ParsedFile> {
  await checkZip(bytes);
  const ExcelJS = (await import('exceljs')).default;
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(Buffer.from(bytes));
  const units: ParsedUnit[] = [];
  for (const sheet of workbook.worksheets.slice(0, MAX_SHEETS)) {
    sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      if (units.length >= MAX_ROWS) {
        return;
      }
      const values = Array.isArray(row.values) ? row.values.slice(1) : [];
      const text = values
        .map((value) => cut(cellText(value).replace(/\s+/gu, ' ').trim(), MAX_CELL_CHARS))
        .join(' | ');
      if (text.replace(/[\s|]/gu, '').length > 0) {
        units.push({
          ref: { kind: 'row', file, sheet: cut(sheet.name, 64), row: rowNumber - 1 },
          text: cut(text, MAX_UNIT_CHARS),
        });
      }
    });
  }
  return { units, images: [] };
}

/** Text or CSV: one unit per line; a CSV's lines are rows. */
function parseText(bytes: Uint8Array, file: number): ParsedFile {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const lines = text.split(/\r?\n/u);
  const separators = (lines[0] ?? '').match(/[,;\t]/gu)?.length ?? 0;
  const rows = separators >= 1 && lines.length > 1;
  const units: ParsedUnit[] = [];
  for (const [index, line] of lines.entries()) {
    if (units.length >= MAX_ROWS) {
      break;
    }
    if (line.trim().length === 0) {
      continue;
    }
    units.push({
      ref: rows
        ? { kind: 'row', file, row: index }
        : { kind: 'lines', file, from: index, to: index },
      text: cut(line, MAX_UNIT_CHARS),
    });
  }
  return { units, images: [] };
}

/**
 * Re-encode a media image as WebP (5.6): turned upright from its EXIF orientation, at most
 * 2048 px on its longest side, every metadata block (EXIF, GPS, XMP, ICC) dropped. Decoded here,
 * in the child, never in the server (5.7, N15).
 */
async function encodeMedia(
  bytes: Uint8Array,
): Promise<{ data: string; width: number; height: number }> {
  const { data, info } = await sharp(bytes, {
    limitInputPixels: MEDIA_MAX_INPUT_PIXELS,
    failOn: 'error',
    animated: false,
  })
    .rotate()
    .resize({
      width: MEDIA_MAX_SIDE,
      height: MEDIA_MAX_SIDE,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .webp({ quality: MEDIA_WEBP_QUALITY })
    .toBuffer({ resolveWithObject: true });
  return { data: data.toString('base64'), width: info.width, height: info.height };
}

async function parse(type: ParserFileType, bytes: Uint8Array, file: number): Promise<ParsedFile> {
  switch (type) {
    case 'image':
      return parseImage(bytes, file);
    case 'pdf':
      return parsePdf(bytes, file);
    case 'xlsx':
      return parseXlsx(bytes, file);
    case 'text':
      return parseText(bytes, file);
  }
}

async function main(): Promise<void> {
  const oomAdjusted = offerToOomKiller();
  const [type, fileArg] = process.argv.slice(2);
  const file = Number(fileArg ?? '0');
  const bytes = await readStdin();
  let line: string;
  try {
    if (type === 'media') {
      line = JSON.stringify({ ok: true, oomAdjusted, media: await encodeMedia(bytes) });
      process.stdout.write(`${line}\n`, () => process.exit(0));
      return;
    }
    if (type !== 'image' && type !== 'pdf' && type !== 'xlsx' && type !== 'text') {
      throw new ParseError('bad_type');
    }
    const result = await parse(type, bytes, file);
    line = JSON.stringify({ ok: true, oomAdjusted, result });
    if (Buffer.byteLength(line, 'utf8') > MAX_OUTPUT_BYTES) {
      line = JSON.stringify({ ok: false, oomAdjusted, error: 'too_large' });
    }
  } catch (error) {
    line = JSON.stringify({
      ok: false,
      oomAdjusted,
      error: error instanceof ParseError ? error.message : 'unreadable',
    });
  }
  process.stdout.write(`${line}\n`, () => process.exit(0));
}

void main();
