import { createHash } from 'node:crypto';
import {
  type EffectiveFieldSchema,
  FIELD_SCHEMA_D_TAG,
  type FieldSchema,
  KIND_FIELD_SCHEMA,
  LIMITS,
  canonicalFieldSchema,
  effectiveFieldSchema,
  foldFieldName,
  parseFieldSchema,
} from '@elisym/askr';
import { KIND_DELETION, newestDeletion, newestSigned } from '@elisym/commerce';
import type { Filter, NostrEvent } from 'nostr-tools';
import { verifyEvent } from 'nostr-tools/pure';

/** What the database remembers about a store's schema (4.1): read before a catalog is built. */
export interface StoredSchema {
  /** Every name ever declared strict for the store. */
  stickyStrictNames: string[];
  /** The last valid schema the worker accepted, with the key that signed it (N12). */
  lastValid?: { catalogKey: string; event: NostrEvent };
}

/** A store's effective schema and what of it is new for the database. */
export interface SchemaReading {
  schema: EffectiveFieldSchema;
  /** sha256 hex of the canonical effective schema (`schemaHash`, 4.1). */
  hash: string;
  /** The newest valid schema event when it is newer than the stored one: to persist. */
  accepted?: NostrEvent;
  /** Strict names of the schema in use the database does not hold yet: to persist. */
  newStrictNames: string[];
}

/** The schema's address for NIP-09 deletions. */
export function schemaAddress(catalogKey: string): string {
  return `${KIND_FIELD_SCHEMA}:${catalogKey}:${FIELD_SCHEMA_D_TAG}`;
}

export function schemaHash(schema: EffectiveFieldSchema): string {
  return createHash('sha256').update(canonicalFieldSchema(schema), 'utf8').digest('hex');
}

/**
 * The effective schema of a store (4.1): the newest valid 30499 its authorized catalog key
 * signed; when that is missing, unparseable or deleted (NIP-09), the last valid one the
 * database holds for the same key (a row of another key, from before a source switch, is
 * ignored); in every case each sticky strict name stays strict. A broken or deleted schema
 * never turns strict data into free text.
 */
export function readSchema(
  events: readonly NostrEvent[],
  catalogKey: string | undefined,
  stored: StoredSchema,
  now: number,
): SchemaReading {
  const newest =
    catalogKey === undefined
      ? undefined
      : newestSigned(events, KIND_FIELD_SCHEMA, catalogKey, now, FIELD_SCHEMA_D_TAG);
  const deletion =
    newest === undefined || catalogKey === undefined
      ? undefined
      : newestDeletion(events, schemaAddress(catalogKey), catalogKey, now);
  const deleted =
    deletion !== undefined && newest !== undefined && deletion.created_at >= newest.created_at;
  const relaySchema = newest === undefined || deleted ? undefined : parseFieldSchema(newest);
  const lastValid =
    stored.lastValid !== undefined &&
    stored.lastValid.catalogKey === catalogKey &&
    stored.lastValid.event.pubkey === catalogKey &&
    verifyEvent(stored.lastValid.event)
      ? stored.lastValid.event
      : undefined;
  const lastValidSchema = lastValid === undefined ? undefined : parseFieldSchema(lastValid);
  // A relay that lags behind (an older copy) never undoes a newer schema already accepted.
  const relayIsNewer =
    relaySchema !== undefined &&
    newest !== undefined &&
    (lastValidSchema === undefined ||
      lastValid === undefined ||
      newest.created_at > lastValid.created_at);
  const base = relayIsNewer ? relaySchema : (lastValidSchema ?? relaySchema);
  const accepted =
    relayIsNewer && newest !== undefined && newest.id !== stored.lastValid?.event.id
      ? newest
      : undefined;
  const strictNow = (base?.fields ?? []).filter((field) => field.strict).map((field) => field.name);
  // Folded, as readers match names: a sticky "Allergens" already holds "allergens".
  const sticky = new Set(stored.stickyStrictNames.map(foldFieldName));
  const newStrictNames = strictNow.filter((name) => !sticky.has(foldFieldName(name)));
  const schema = effectiveFieldSchema(base, [...stored.stickyStrictNames, ...newStrictNames]);
  return {
    schema,
    hash: schemaHash(schema),
    ...(accepted === undefined ? {} : { accepted }),
    newStrictNames,
  };
}

/** The relay reads of a key's schema and of its deletions (4.1). */
export function schemaFilters(catalogKey: string): Filter[] {
  return [
    { kinds: [KIND_FIELD_SCHEMA], authors: [catalogKey], '#d': [FIELD_SCHEMA_D_TAG] },
    { kinds: [KIND_DELETION], authors: [catalogKey], '#a': [schemaAddress(catalogKey)] },
  ];
}

/**
 * The time a new schema of `catalogKey` must be dated after (4.1): its newest schema or deletion
 * on the relay, and the last valid one stored. One dated at or before it would read as older than
 * the accepted one, or as deleted, and be lost. Undefined: the key has written none.
 */
export function schemaDatedAt(
  events: readonly NostrEvent[],
  catalogKey: string,
  stored: StoredSchema,
  now: number,
): number | undefined {
  const times = [
    newestSigned(events, KIND_FIELD_SCHEMA, catalogKey, now, FIELD_SCHEMA_D_TAG)?.created_at,
    newestDeletion(events, schemaAddress(catalogKey), catalogKey, now)?.created_at,
    stored.lastValid?.catalogKey === catalogKey ? stored.lastValid.event.created_at : undefined,
  ].filter((time): time is number => time !== undefined);
  return times.length === 0 ? undefined : Math.max(...times);
}

interface RetiringField {
  name: string;
  values: readonly { id: string }[];
  retired: string[];
}

/**
 * A new schema's fields with the current schema's value ids kept out of reuse (4.1): a value id
 * the current field has and the new one drops is retired, and a retired id stays retired, so an
 * old id never comes back with a new meaning. Issues: a retired id dropped from `retired`, or more
 * retired ids than a field holds. A field the new schema deletes takes nothing along (4.5).
 */
export function keepRetired<Field extends RetiringField>(
  current: FieldSchema,
  fields: readonly Field[],
): { fields: Field[] } | { issues: string[] } {
  // By folded name: "Allergens" saved as "allergens" is the same field, its retired ids kept.
  const currentByName = new Map(current.fields.map((field) => [foldFieldName(field.name), field]));
  const issues: string[] = [];
  const kept = fields.map((field) => {
    const before = currentByName.get(foldFieldName(field.name));
    const dropped = (before?.retired ?? []).filter((id) => !field.retired.includes(id));
    if (dropped.length > 0) {
      issues.push(
        `${field.name}: retired value ids stay retired, never used again: ${dropped.join(', ')}`,
      );
    }
    const ids = new Set(field.values.map((value) => value.id));
    const removed = (before?.values ?? [])
      .map((value) => value.id)
      .filter((id) => !ids.has(id) && !field.retired.includes(id));
    // A retired id named twice counts, and is published, once.
    const retired = [...new Set([...field.retired, ...removed])];
    if (retired.length > LIMITS.MAX_RETIRED_VALUES) {
      issues.push(`${field.name}: at most ${LIMITS.MAX_RETIRED_VALUES} retired value ids`);
    }
    return removed.length === 0 && retired.length === field.retired.length
      ? field
      : { ...field, retired };
  });
  return issues.length > 0 ? { issues } : { fields: kept };
}
