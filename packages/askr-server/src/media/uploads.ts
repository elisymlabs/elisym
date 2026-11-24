/** What an import accepts (5.1): sniffed from the first bytes, never taken from the client. */
export type UploadType =
  | 'image/jpeg'
  | 'image/png'
  | 'image/webp'
  | 'application/pdf'
  | 'application/zip'
  | 'text/plain';

/** Pending uploads one store may keep before they are used by an import (5.1). */
export const MAX_PENDING_UPLOAD_BYTES = 100 * 1024 * 1024;
/** An upload no import took is deleted after this long (5.6). */
export const UPLOAD_UNUSED_SECS = 24 * 60 * 60;

function startsWith(bytes: Uint8Array, prefix: readonly number[], offset = 0): boolean {
  return prefix.every((value, index) => bytes[offset + index] === value);
}

/** Text an import reads (CSV, pasted text): valid UTF-8 with no NUL byte. */
function isText(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) {
    return false;
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * The type of an uploaded file by its content (5.1): JPEG, PNG, WebP, PDF, a ZIP container
 * (XLSX, checked by the parser's pre-pass), or UTF-8 text. Undefined for anything else (HEIC
 * included: the admin converts it in the browser).
 */
export function sniffUpload(bytes: Uint8Array): UploadType | undefined {
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) {
    return 'image/jpeg';
  }
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return 'image/png';
  }
  if (
    startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) &&
    startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)
  ) {
    return 'image/webp';
  }
  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) {
    return 'application/pdf';
  }
  if (startsWith(bytes, [0x50, 0x4b, 0x03, 0x04])) {
    return 'application/zip';
  }
  return bytes.length > 0 && isText(bytes) ? 'text/plain' : undefined;
}
