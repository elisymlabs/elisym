import { randomBytes } from 'node:crypto';
import sharp from 'sharp';
import type { Db } from '../db/db';
import type { BlobStore } from '../state/blobs';

/** Media is served from its own host, never the admin's or the storefront's (5.6). */
export const DEFAULT_MEDIA_BASE = 'https://media.askr.elisym.network';
/** Longest side of an encoded image (5.6). */
export const MEDIA_MAX_SIDE = 2048;
/** Images above this many pixels are refused before they are decoded (5.7). */
export const MEDIA_MAX_INPUT_PIXELS = 40_000_000;
const WEBP_QUALITY = 82;
const PUBLIC_ID_RE = /^[a-z2-7]{12}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

export interface EncodedMedia {
  data: Uint8Array;
  width: number;
  height: number;
}

/**
 * Re-encode an uploaded image as WebP (5.6): turned upright from its EXIF orientation, at most
 * 2048 px on its longest side, every metadata block (EXIF, GPS, XMP, ICC) dropped. Only bytes the
 * server encoded itself are ever served. Undefined for anything that is not a readable image.
 */
export async function encodeMedia(input: Uint8Array): Promise<EncodedMedia | undefined> {
  try {
    const { data, info } = await sharp(input, {
      limitInputPixels: MEDIA_MAX_INPUT_PIXELS,
      failOn: 'error',
      animated: false,
    })
      .rotate()
      .resize({
        width: MEDIA_MAX_SIDE,
        height: MEDIA_MAX_SIDE,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .webp({ quality: WEBP_QUALITY })
      .toBuffer({ resolveWithObject: true });
    return { data: new Uint8Array(data), width: info.width, height: info.height };
  } catch {
    return undefined;
  }
}

export interface MediaEntry {
  sha256: string;
  bytes: number;
  width: number;
  height: number;
  createdAt: number;
  url: string;
}

function publicIdOf(): string {
  return [...randomBytes(12)].map((byte) => BASE32[byte % 32] ?? 'a').join('');
}

/**
 * A store's media (5.6): one blob per store and hash, so its storage is the sum of its own rows,
 * and URLs under its `public_id`, which an owner move keeps.
 */
export class MediaDirectory {
  constructor(
    private readonly db: Db,
    private readonly blobs: BlobStore,
    private readonly base: string = DEFAULT_MEDIA_BASE,
  ) {}

  /** The store's id in media URLs when it has one: a plain read, for public paths (no write). */
  async existingPublicId(owner: string): Promise<string | undefined> {
    const [row] = await this.db.query<{ public_id: string | null }>(
      'select public_id from stores where owner = $1',
      [owner],
    );
    return row?.public_id ?? undefined;
  }

  /** The store's id in media URLs, given on first use (M12); the admin's upload path only. */
  async publicId(owner: string): Promise<string | undefined> {
    const [row] = await this.db.query<{ public_id: string }>(
      `update stores set public_id = coalesce(public_id, $2) where owner = $1
       returning public_id`,
      [owner, publicIdOf()],
    );
    return row?.public_id;
  }

  urlOf(publicId: string, sha256: string): string {
    return `${this.base}/${publicId}/${sha256}.webp`;
  }

  async list(owner: string): Promise<MediaEntry[]> {
    const publicId = await this.existingPublicId(owner);
    const rows = await this.db.query<{
      sha256: string;
      bytes: number;
      width: number;
      height: number;
      created_at: number;
    }>(
      'select sha256, bytes, width, height, created_at from media where owner = $1 order by created_at, sha256',
      [owner],
    );
    return rows.map((row) => ({
      sha256: row.sha256,
      bytes: row.bytes,
      width: row.width,
      height: row.height,
      createdAt: row.created_at,
      url: publicId === undefined ? '' : this.urlOf(publicId, row.sha256),
    }));
  }

  /**
   * Keep an encoded image (5.6) within the plan's media storage; the same image twice is one
   * entry. `full` when it would pass the cap.
   */
  async add(
    owner: string,
    encoded: EncodedMedia,
    capBytes: number,
    now: number,
  ): Promise<MediaEntry | 'full'> {
    const publicId = await this.publicId(owner);
    if (publicId === undefined) {
      return 'full';
    }
    return this.db.transaction(async (tx) => {
      // One store's uploads queue up, so two at once cannot both pass the cap.
      await tx.query('select 1 from stores where owner = $1 for update', [owner]);
      const blob = await this.blobs.put(owner, 'media', encoded.data, null, now, tx);
      const [existing] = await tx.query<{ blob_id: string; created_at: number }>(
        'select blob_id, created_at from media where owner = $1 and sha256 = $2',
        [owner, blob.sha256],
      );
      if (existing !== undefined) {
        await tx.query('delete from blobs where id = $1', [blob.id]);
        return this.entryOf(publicId, blob.sha256, encoded, existing.created_at);
      }
      const [used] = await tx.query<{ total: string | number }>(
        'select coalesce(sum(bytes), 0) as total from media where owner = $1',
        [owner],
      );
      if (Number(used?.total ?? 0) + encoded.data.length > capBytes) {
        await tx.query('delete from blobs where id = $1', [blob.id]);
        return 'full' as const;
      }
      await tx.query(
        `insert into media (owner, sha256, blob_id, bytes, width, height, created_at)
         values ($1, $2, $3, $4, $5, $6, $7)`,
        [owner, blob.sha256, blob.id, encoded.data.length, encoded.width, encoded.height, now],
      );
      return this.entryOf(publicId, blob.sha256, encoded, now);
    });
  }

  /** Remove an image (its blob goes with it); false when the store has no such image. */
  async remove(owner: string, sha256: string): Promise<boolean> {
    const publicId = await this.existingPublicId(owner);
    const rows = await this.db.query<{ blob_id: string }>(
      'delete from media where owner = $1 and sha256 = $2 returning blob_id',
      [owner, sha256],
    );
    for (const row of rows) {
      await this.blobs.remove(row.blob_id);
    }
    if (rows.length > 0 && publicId !== undefined) {
      this.onRemoved?.(publicId, sha256);
    }
    return rows.length > 0;
  }

  /** Told when an image is removed here, so a cache in this process drops it at once. */
  onRemoved: ((publicId: string, sha256: string) => void) | undefined;

  /** The encoded bytes at a public path; undefined for anything else. */
  async read(publicId: string, sha256: string): Promise<Uint8Array | undefined> {
    if (!PUBLIC_ID_RE.test(publicId) || !SHA256_RE.test(sha256)) {
      return undefined;
    }
    // Only an active store's images, and none of a store the operator took down (2.6).
    const [row] = await this.db.query<{ blob_id: string }>(
      `select m.blob_id from media m join stores s on s.owner = m.owner
       where s.public_id = $1 and m.sha256 = $2
         and s.status = 'active' and s.storefront_takedown_at is null`,
      [publicId, sha256],
    );
    return row === undefined ? undefined : this.blobs.read(row.blob_id);
  }

  private entryOf(
    publicId: string,
    sha256: string,
    encoded: EncodedMedia,
    createdAt: number,
  ): MediaEntry {
    return {
      sha256,
      bytes: encoded.data.length,
      width: encoded.width,
      height: encoded.height,
      createdAt,
      url: this.urlOf(publicId, sha256),
    };
  }
}
