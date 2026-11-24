import { createHash } from 'node:crypto';
import {
  type EffectiveFieldSchema,
  FIELD_SCHEMA_D_TAG,
  KIND_FIELD_SCHEMA,
  canonicalFieldSchema,
  effectiveFieldSchema,
  parseFieldSchema,
} from '@elisym/askr';
import { newestDeletion, newestSigned } from '@elisym/commerce';
import type { NostrEvent } from 'nostr-tools';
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
 * The effective schema of a store (4.1): the newest valid 30498 its authorized catalog key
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
  const sticky = new Set(stored.stickyStrictNames);
  const newStrictNames = strictNow.filter((name) => !sticky.has(name));
  const schema = effectiveFieldSchema(base, [...stored.stickyStrictNames, ...newStrictNames]);
  return {
    schema,
    hash: schemaHash(schema),
    ...(accepted === undefined ? {} : { accepted }),
    newStrictNames,
  };
}
