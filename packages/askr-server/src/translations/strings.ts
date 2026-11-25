import { createHash } from 'node:crypto';
import type { CatalogItem, FieldDefinition } from '@elisym/askr';
import type { StoreCatalog } from '@elisym/askr-agent';

/** A description is translated up to this many characters (7). */
export const DESCRIPTION_TRANSLATED_CHARS = 4_096;

/** The key a translation is stored under: the hash of its source text (7). */
export function contentHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function cut(text: string, max: number): string {
  const points = [...text];
  return points.length <= max ? text : points.slice(0, max).join('');
}

/** An item's texts the storefront shows: title, summary, description (cut), topics. */
export function itemStrings(item: CatalogItem): string[] {
  return [
    item.title,
    ...(item.summary === undefined ? [] : [item.summary]),
    ...(item.description.length > 0 ? [cut(item.description, DESCRIPTION_TRANSLATED_CHARS)] : []),
    ...item.topics,
  ];
}

/** A field's labels: its own and its enum values' (7). Never ids, units or numbers. */
export function fieldStrings(field: FieldDefinition): string[] {
  return [field.label, ...field.values.map((value) => value.label)];
}

/**
 * Every string of a store the storefront translates (7), by content hash: what a translation job
 * makes sure each chosen language has, and what the weekly sweep keeps.
 */
export function catalogStrings(catalog: StoreCatalog): Map<string, string> {
  const strings = new Map<string, string>();
  const add = (text: string) => {
    const trimmed = text.trim();
    if (trimmed.length > 0) {
      strings.set(contentHash(trimmed), trimmed);
    }
  };
  for (const item of catalog.items.values()) {
    for (const text of itemStrings(item)) {
      add(text);
    }
  }
  for (const field of catalog.schema?.fields ?? []) {
    for (const text of fieldStrings(field)) {
      add(text);
    }
  }
  return strings;
}
