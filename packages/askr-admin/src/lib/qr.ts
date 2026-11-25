import qrcode from 'qrcode-generator';

/** Modules of white border around a code, as scanners expect. */
const QUIET_ZONE = 4;

export interface QrShape {
  /** The side, in modules, border included. */
  size: number;
  /** One SVG path of every dark module. */
  path: string;
}

/** A QR code of `text` (error correction M) as one SVG path (3). */
export function qrShape(text: string): QrShape {
  const code = qrcode(0, 'M');
  code.addData(text);
  code.make();
  const count = code.getModuleCount();
  const parts: string[] = [];
  for (let row = 0; row < count; row += 1) {
    for (let column = 0; column < count; column += 1) {
      if (code.isDark(row, column)) {
        parts.push(`M${column + QUIET_ZONE} ${row + QUIET_ZONE}h1v1h-1z`);
      }
    }
  }
  return { size: count + QUIET_ZONE * 2, path: parts.join('') };
}

/** The code as a standalone SVG file. */
export function qrSvgText(text: string): string {
  const { size, path } = qrShape(text);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
}

/** The code as a PNG, `pixels` wide, drawn on a canvas (no network, no library). */
export function qrPngBlob(text: string, pixels = 1024): Promise<Blob | null> {
  const { size, path } = qrShape(text);
  const canvas = document.createElement('canvas');
  canvas.width = pixels;
  canvas.height = pixels;
  const context = canvas.getContext('2d');
  if (context === null) {
    return Promise.resolve(null);
  }
  context.fillStyle = '#fff';
  context.fillRect(0, 0, pixels, pixels);
  context.scale(pixels / size, pixels / size);
  context.fillStyle = '#000';
  context.fill(new Path2D(path));
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
}

/** Save a blob as a file the browser downloads. */
export function download(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}
