import type { CatalogReadOnly } from '../lib/types';

interface Props {
  fields: CatalogReadOnly;
}

/** What a sentence says of a count: `1 image`, `3 images`. */
function counted(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** The fields of the current version PayCore does not edit, listed read-only. */
export function ReadOnlyFields({ fields }: Props) {
  const lines: { label: string; value: string }[] = [];
  if (fields.images.length > 0) {
    lines.push({ label: 'Images', value: counted(fields.images.length, 'image', 'images') });
  }
  if (fields.topics.length > 0) {
    lines.push({ label: 'Topics', value: fields.topics.join(', ') });
  }
  if (fields.links.length > 0) {
    lines.push({ label: 'Links', value: counted(fields.links.length, 'link', 'links') });
  }
  if (fields.sku !== undefined) {
    lines.push({ label: 'SKU', value: fields.sku });
  }
  if (fields.sourceId !== undefined) {
    lines.push({ label: 'Source id', value: fields.sourceId });
  }
  for (const attr of fields.attrs) {
    lines.push({ label: attr.name, value: attr.value });
  }
  if (fields.options > 0 || fields.variants > 0) {
    lines.push({
      label: 'Options',
      value: `${counted(fields.options, 'option', 'options')}, ${counted(fields.variants, 'variant', 'variants')}`,
    });
  }
  if (fields.priceFrom) {
    lines.push({ label: 'Price', value: 'shown as "from"' });
  }
  return (
    <dl id="product-read-only" className="text-13 grid grid-cols-[auto_1fr] gap-x-12 gap-y-4">
      {lines.map((line, index) => (
        <div key={`${line.label}-${index}`} className="contents">
          <dt className="text-text-2">{line.label}</dt>
          <dd className="break-all">{line.value}</dd>
        </div>
      ))}
    </dl>
  );
}
