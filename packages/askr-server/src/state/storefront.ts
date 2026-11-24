import type { NostrEvent } from 'nostr-tools';
import type { Db } from '../db/db';
import type { SchemaReading, StoredSchema } from '../worker/schema';

function isEvent(value: unknown): value is NostrEvent {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const record: Record<string, unknown> = { ...value };
  return (
    typeof record.id === 'string' &&
    typeof record.pubkey === 'string' &&
    typeof record.created_at === 'number' &&
    typeof record.kind === 'number' &&
    Array.isArray(record.tags) &&
    typeof record.content === 'string' &&
    typeof record.sig === 'string'
  );
}

/**
 * The storefront's state in the database (2, 3, 4.1): a store's schema memory (sticky
 * strict names and the last valid schema), its slug and QR codes.
 */
export class StorefrontDirectory {
  constructor(private readonly db: Db) {}

  /** What the database remembers of a store's schema (4.1). */
  async storedSchema(owner: string): Promise<StoredSchema> {
    const names = await this.db.query<{ name: string }>(
      'select name from schema_strict_names where owner = $1 order by name',
      [owner],
    );
    const [row] = await this.db.query<{ catalog_key: string; event: unknown }>(
      'select catalog_key, event from store_schema_last_valid where owner = $1',
      [owner],
    );
    const event: unknown = typeof row?.event === 'string' ? JSON.parse(row.event) : row?.event;
    return {
      stickyStrictNames: names.map((entry) => entry.name),
      ...(row !== undefined && isEvent(event)
        ? { lastValid: { catalogKey: row.catalog_key, event } }
        : {}),
    };
  }

  /**
   * Persist what a reload newly accepted (4.1): the newest valid schema, kept only when it is
   * newer than the stored one of the same key (or the key changed), and new strict names.
   */
  async recordSchema(owner: string, catalogKey: string, reading: SchemaReading): Promise<void> {
    await this.db.transaction(async (tx) => {
      const { accepted } = reading;
      if (accepted !== undefined) {
        await tx.query(
          `insert into store_schema_last_valid (owner, catalog_key, event, created_at)
           values ($1, $2, $3::jsonb, $4)
           on conflict (owner) do update set catalog_key = $2, event = $3::jsonb, created_at = $4
           where store_schema_last_valid.catalog_key <> $2
              or store_schema_last_valid.created_at < $4`,
          [owner, catalogKey, JSON.stringify(accepted), accepted.created_at],
        );
      }
      for (const name of reading.newStrictNames) {
        await tx.query(
          `insert into schema_strict_names (owner, name) values ($1, $2)
           on conflict do nothing`,
          [owner, name],
        );
      }
    });
  }

  /** Drop names from the sticky strict set on the merchant's explicit request (4.5); the count removed. */
  async unstrict(owner: string, names: readonly string[]): Promise<number> {
    if (names.length === 0) {
      return 0;
    }
    const removed = await this.db.query<{ name: string }>(
      'delete from schema_strict_names where owner = $1 and name = any($2::text[]) returning name',
      [owner, [...names]],
    );
    return removed.length;
  }
}
