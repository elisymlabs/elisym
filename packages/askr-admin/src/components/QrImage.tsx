import { qrShape } from '../lib/qr';

interface Props {
  value: string;
  /** Rendered size in CSS pixels; the print sheet sizes it itself. */
  size?: number;
  label: string;
}

/** A QR code as an inline SVG: crisp on screen and in print, no image request. */
export function QrImage({ value, size, label }: Props) {
  const { size: modules, path } = qrShape(value);
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${modules} ${modules}`}
      shapeRendering="crispEdges"
      {...(size === undefined ? {} : { width: size, height: size })}
    >
      <rect width={modules} height={modules} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}
