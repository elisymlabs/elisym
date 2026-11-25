/** Files one import reads (5.1). */
export const MAX_IMPORT_FILES = 10;
export const MAX_FILE_BYTES = 15 * 1024 * 1024;
export const MAX_IMPORT_BYTES = 40 * 1024 * 1024;
/** What the file picker offers; the server sniffs the bytes anyway. */
export const IMPORT_ACCEPT =
  'image/jpeg,image/png,image/webp,image/heic,image/heif,.heic,.heif,application/pdf,.csv,text/csv,text/plain,.txt,.xlsx';

const HEIC_RE = /\.(heic|heif)$/iu;

/**
 * A HEIC photo as JPEG, decoded by the browser where it can (5.1); undefined where it cannot,
 * and the merchant is asked for a JPEG. The server never decodes HEIC.
 */
async function heicAsJpeg(file: File): Promise<Uint8Array | undefined> {
  try {
    const bitmap = await createImageBitmap(file);
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext('2d')?.drawImage(bitmap, 0, 0);
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', 0.9),
    );
    return blob === null ? undefined : new Uint8Array(await blob.arrayBuffer());
  } catch {
    return undefined;
  }
}

/** A picked file's bytes as the server takes them, or why it cannot go. */
export async function importBytes(file: File): Promise<{ bytes: Uint8Array } | { error: string }> {
  const heic = HEIC_RE.test(file.name) || file.type === 'image/heic' || file.type === 'image/heif';
  const bytes = heic ? await heicAsJpeg(file) : new Uint8Array(await file.arrayBuffer());
  if (bytes === undefined) {
    return { error: `${file.name}: this browser cannot read HEIC photos. Save it as JPEG first.` };
  }
  if (bytes.length > MAX_FILE_BYTES) {
    return { error: `${file.name} is over 15 MB.` };
  }
  return { bytes };
}
