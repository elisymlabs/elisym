import type { FieldDefinition } from '@elisym/askr';
import type { Card } from './api';

/** The facet choices a visitor made: field name to value ids (or `yes` for a bool). */
export type Facets = Readonly<Record<string, readonly string[]>>;

/** The schema fields a visitor may filter by (2.2): facets of list or yes/no type. */
export function facetFields(fields: readonly FieldDefinition[]): FieldDefinition[] {
  return fields.filter(
    (field) =>
      field.facet &&
      (field.type === 'enum' || field.type === 'multi-enum' || field.type === 'bool'),
  );
}

/**
 * Whether a card passes the visitor's search and facets (2.2): every word in its title, summary
 * or topics, and for each facet one of the chosen values listed. A field the product does not
 * state never passes: the storefront never guesses for the visitor.
 */
export function matches(card: Card, search: string, facets: Facets): boolean {
  const text = `${card.title} ${card.summary} ${card.topics.join(' ')}`.toLocaleLowerCase();
  const words = search
    .toLocaleLowerCase()
    .split(/\s+/u)
    .filter((word) => word !== '');
  if (!words.every((word) => text.includes(word))) {
    return false;
  }
  return Object.entries(facets).every(([name, wanted]) => {
    if (wanted.length === 0) {
      return true;
    }
    const reading = card.fields.find((field) => field.name === name);
    return (
      reading !== undefined &&
      reading.state === 'values' &&
      wanted.some((value) => reading.values.includes(value))
    );
  });
}

/** Cards by their first topic, in the order topics first appear; no topic last. */
export function byTopic(cards: readonly Card[]): { topic: string; cards: Card[] }[] {
  const groups = new Map<string, Card[]>();
  for (const card of cards) {
    const topic = card.topics[0] ?? '';
    groups.set(topic, [...(groups.get(topic) ?? []), card]);
  }
  const named = [...groups].filter(([topic]) => topic !== '');
  const rest = groups.get('');
  return [
    ...named.map(([topic, list]) => ({ topic, cards: list })),
    ...(rest === undefined ? [] : [{ topic: '', cards: rest }]),
  ];
}
