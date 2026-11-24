import { createHash, randomBytes } from 'node:crypto';
import type { Db, Queryable } from '../db/db';

/** Blobs are written and read in chunks of this size (5.6). */
export const BLOB_CHUNK_BYTES = 1024 * 1024;

export type BlobKind = 'upload' | 'media';

export interface BlobInfo {
  id: string;
  owner: string;
  kind: BlobKind;
  size: number;
  sha256: string;
  contentType: string | null;
  createdAt: number;
}

interface BlobRow extends Record<string, unknown> {
  id: string;
  owner: string;
  kind: BlobKind;
  size: number;
  sha256: string;
  content_type: string | null;
  created_at: number;
}

function infoOf(row: BlobRow): BlobInfo {
  return {
    id: row.id,
    owner: row.owner,
    kind: row.kind,
    size: row.size,
    sha256: row.sha256,
    contentType: row.content_type,
    createdAt: row.created_at,
  };
}

/**
 * Files in Postgres (5.6): import uploads and encoded media, as `bytea` chunks. A store's delete
 * or owner move cascades to its blobs. Kept behind this class so object storage can replace it.
 */
export class BlobStore {
  constructor(private readonly db: Db) {}

  /** Store `bytes` for `owner` in one transaction (all chunks or none); its id. */
  async put(
    owner: string,
    kind: BlobKind,
    bytes: Uint8Array,
    contentType: string | null,
    now: number,
    tx?: Queryable,
  ): Promise<BlobInfo> {
    const write = async (target: Queryable): Promise<BlobInfo> => {
      const id = randomBytes(16).toString('hex');
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      await target.query(
        `insert into blobs (id, owner, kind, size, sha256, content_type, created_at)
         values ($1, $2, $3, $4, $5, $6, $7)`,
        [id, owner, kind, bytes.length, sha256, contentType, now],
      );
      for (let start = 0, seq = 0; start < bytes.length; start += BLOB_CHUNK_BYTES, seq += 1) {
        await target.query('insert into blob_chunks (blob_id, seq, data) values ($1, $2, $3)', [
          id,
          seq,
          bytes.subarray(start, start + BLOB_CHUNK_BYTES),
        ]);
      }
      return {
        id,
        owner,
        kind,
        size: bytes.length,
        sha256,
        contentType,
        createdAt: now,
      };
    };
    return tx === undefined ? this.db.transaction(write) : write(tx);
  }

  /**
   * Store `bytes` only while the store's blobs of `kind` stay within `capBytes`: the check and the
   * write in one transaction under the store's row lock, so uploads at once cannot pass the cap
   * together. `full` past it.
   */
  async putWithin(
    owner: string,
    kind: BlobKind,
    bytes: Uint8Array,
    contentType: string | null,
    capBytes: number,
    now: number,
  ): Promise<BlobInfo | 'full'> {
    return this.db.transaction(async (tx) => {
      await tx.query('select 1 from stores where owner = $1 for update', [owner]);
      const [row] = await tx.query<{ total: string | number }>(
        'select coalesce(sum(size), 0) as total from blobs where owner = $1 and kind = $2',
        [owner, kind],
      );
      if (Number(row?.total ?? 0) + bytes.length > capBytes) {
        return 'full' as const;
      }
      return this.put(owner, kind, bytes, contentType, now, tx);
    });
  }

  async info(id: string): Promise<BlobInfo | undefined> {
    const [row] = await this.db.query<BlobRow>(
      'select id, owner, kind, size, sha256, content_type, created_at from blobs where id = $1',
      [id],
    );
    return row === undefined ? undefined : infoOf(row);
  }

  /** A blob's bytes, its chunks in order; undefined when it is gone or a chunk is missing. */
  async read(id: string): Promise<Uint8Array | undefined> {
    const info = await this.info(id);
    if (info === undefined) {
      return undefined;
    }
    const chunks = await this.db.query<{ data: Uint8Array }>(
      'select data from blob_chunks where blob_id = $1 order by seq',
      [id],
    );
    const total = chunks.reduce((sum, chunk) => sum + chunk.data.length, 0);
    if (total !== info.size) {
      return undefined;
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk.data, offset);
      offset += chunk.data.length;
    }
    return bytes;
  }

  async remove(id: string): Promise<void> {
    await this.db.query('delete from blobs where id = $1', [id]);
  }

  /** Bytes a store keeps of one kind (a plan's media storage, 5.6). */
  async usage(owner: string, kind: BlobKind): Promise<number> {
    const [row] = await this.db.query<{ total: string | number }>(
      'select coalesce(sum(size), 0) as total from blobs where owner = $1 and kind = $2',
      [owner, kind],
    );
    return Number(row?.total ?? 0);
  }
}
