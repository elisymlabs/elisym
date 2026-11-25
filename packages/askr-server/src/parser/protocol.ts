import { SourceRefSchema } from '@elisym/askr';
import * as z from 'zod';

/** What the parent asks a child to read (5.7). */
export type ParserFileType = 'image' | 'pdf' | 'xlsx' | 'text';
/** What a child is asked to do: read an import file, or re-encode a media image (5.6). */
export type ChildTask = ParserFileType | 'media';

/** Caps of what a child reads and writes (5.7). */
export const MAX_PDF_PAGES = 10;
export const MAX_SHEETS = 20;
export const MAX_ROWS = 20_000;
export const MAX_CELL_CHARS = 2_048;
export const MAX_UNIT_CHARS = 4_000;
export const MAX_OUTPUT_BYTES = 48 * 1024 * 1024;
/** The XLSX pre-pass (N16): real inflated bytes in all, the ratio per entry, the entry count. */
export const ZIP_MAX_INFLATED_BYTES = 100 * 1024 * 1024;
export const ZIP_MAX_RATIO = 100;
export const ZIP_MAX_ENTRIES = 1_000;

export const ParsedUnitSchema = z.object({
  ref: SourceRefSchema,
  text: z.string().max(MAX_UNIT_CHARS * 2),
});

export const ParsedImageSchema = z.object({
  ref: SourceRefSchema,
  mediaType: z.literal('image/jpeg'),
  data: z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/u),
});

export const ParsedFileSchema = z.object({
  units: z.array(ParsedUnitSchema).max(MAX_ROWS),
  images: z.array(ParsedImageSchema).max(MAX_PDF_PAGES),
});

export type ParsedUnit = z.infer<typeof ParsedUnitSchema>;
export type ParsedImage = z.infer<typeof ParsedImageSchema>;
export type ParsedFile = z.infer<typeof ParsedFileSchema>;

/** A media image the child re-encoded (5.6): WebP, its longest side at most 2048 px. */
export const EncodedMediaSchema = z.object({
  data: z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/u),
  width: z.number().int().min(1).max(2_048),
  height: z.number().int().min(1).max(2_048),
});

/** The line a child writes for a media image. */
export const MediaAnswerSchema = z.union([
  z.object({ ok: z.literal(true), oomAdjusted: z.boolean(), media: EncodedMediaSchema }),
  z.object({ ok: z.literal(false), oomAdjusted: z.boolean(), error: z.string().max(64) }),
]);

/** One line a child writes on stdout. */
export const ChildAnswerSchema = z.union([
  z.object({ ok: z.literal(true), oomAdjusted: z.boolean(), result: ParsedFileSchema }),
  z.object({ ok: z.literal(false), oomAdjusted: z.boolean(), error: z.string().max(64) }),
]);
