import { randomBytes } from 'node:crypto';
import Decimal from 'decimal.js-light';
import type { Db, Queryable } from '../db/db';

/** An import job's lease, renewed every 30 s while it runs (5.3). */
export const IMPORT_LEASE_SECS = 120;
/** A draft waits this long for review, then expires (5.3). */
export const IMPORT_EXPIRES_SECS = 7 * 24 * 60 * 60;
/** A job is tried at most this many times (5.3). */
export const MAX_IMPORT_ATTEMPTS = 2;
/** Files and bytes of one import (5.1). */
export const MAX_IMPORT_FILES = 10;
export const MAX_IMPORT_BYTES = 40 * 1024 * 1024;
/** Imports one store may have waiting or running at once. */
export const MAX_PENDING_IMPORTS_PER_STORE = 2;
/**
 * Imports waiting or running on every instance at once (R11): past it a new import is refused
 * as busy. Global, not per instance: one instance runs one job at a time, so this bounds how long
 * the oldest waiting job can wait whichever instance holds its store.
 */
export const MAX_QUEUED_IMPORTS = 20;
/** A job still queued this long (its store served by no instance) fails as `not_served`. */
export const IMPORT_QUEUED_MAX_SECS = 24 * 60 * 60;
/** The advisory lock key the queue cap is checked under (any constant, the same everywhere). */
const QUEUE_LOCK_KEY = 5_301;

export type ImportStatus =
  | 'queued'
  | 'running'
  | 'ready'
  | 'failed'
  | 'applied'
  | 'discarded'
  | 'expired';

/** A claimed job: what its worker needs, and the fence every write of it carries. */
export interface ClaimedImport {
  id: string;
  owner: string;
  uploads: string[];
  attempt: number;
}

export interface ImportView {
  id: string;
  owner: string;
  status: ImportStatus;
  uploads: string[];
  error: string | null;
  draft: unknown;
  cost: string;
  createdAt: number;
  expiresAt: number;
  /** The catalog sync the last Apply of this draft started (its 202's `syncId`); null before one. */
  applySyncId: string | null;
}

/**
 * How the last Apply of a `ready` import stands (`lastApply` of `GET /v1/admin/imports/<id>`):
 * `running` while the sync it started publishes, `failed` once that sync ended without publishing
 * everything (an interrupted one included: the store's catalog sync reads `failed` once nobody
 * holds it), so the draft waits to be applied again. Null when no Apply started, and on any import
 * not `ready` (a sync that published everything closes the draft as `applied`).
 */
export type ImportApplyState = 'running' | 'failed';

interface ImportRow extends Record<string, unknown> {
  id: string;
  owner: string;
  status: ImportStatus;
  uploads: string[];
  error: string | null;
  draft: unknown;
  cost: string;
  created_at: number;
  expires_at: number;
  apply_sync_id: string | null;
}

function viewOf(row: ImportRow): ImportView {
  const draft: unknown = typeof row.draft === 'string' ? JSON.parse(row.draft) : row.draft;
  return {
    id: row.id,
    owner: row.owner,
    status: row.status,
    uploads: row.uploads,
    error: row.error,
    draft: draft ?? null,
    cost: new Decimal(row.cost).toString(),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    applySyncId: row.apply_sync_id,
  };
}

/**
 * Import jobs (5.3): leased on their own row (never `leases`), unix-second times from the app
 * clock (N20), at most two attempts. Every write of a running job is fenced by holder and
 * attempt: zero rows changed means the lease was lost, and the worker stops at once.
 */
export class ImportDirectory {
  constructor(private readonly db: Db) {}

  /**
   * A queued import of the store's own pending uploads (5.1): at most 10 files and 40 MB, none
   * taken by another pending import. The reason when refused.
   */
  async create(
    owner: string,
    uploads: readonly string[],
    now: number,
  ): Promise<{ id: string } | { refused: 'bad_uploads' | 'too_large' | 'busy' | 'queue_full' }> {
    const unique = [...new Set(uploads)];
    if (
      unique.length === 0 ||
      unique.length !== uploads.length ||
      unique.length > MAX_IMPORT_FILES
    ) {
      return { refused: 'bad_uploads' };
    }
    return this.db.transaction(async (tx) => {
      await tx.query('select 1 from stores where owner = $1 for update', [owner]);
      const [pending] = await tx.query<{ count: number }>(
        `select count(*)::int as count from imports
         where owner = $1 and status in ('queued', 'running')`,
        [owner],
      );
      if ((pending?.count ?? 0) >= MAX_PENDING_IMPORTS_PER_STORE) {
        return { refused: 'busy' as const };
      }
      // The global cap is counted under one lock, so imports of two stores at once cannot both
      // pass it (each holds only its own store's row).
      await tx.query('select pg_advisory_xact_lock($1)', [QUEUE_LOCK_KEY]);
      const [queued] = await tx.query<{ count: number }>(
        "select count(*)::int as count from imports where status in ('queued', 'running')",
      );
      if ((queued?.count ?? 0) >= MAX_QUEUED_IMPORTS) {
        return { refused: 'queue_full' as const };
      }
      const blobs = await tx.query<{ id: string; size: number }>(
        `select b.id, b.size from blobs b
         where b.owner = $1 and b.kind = 'upload' and b.id = any($2::text[])
           and not exists (select 1 from imports i where b.id = any(i.uploads)
                           and i.status in ('queued', 'running', 'ready'))`,
        [owner, unique],
      );
      if (blobs.length !== unique.length) {
        return { refused: 'bad_uploads' as const };
      }
      if (blobs.reduce((sum, blob) => sum + Number(blob.size), 0) > MAX_IMPORT_BYTES) {
        return { refused: 'too_large' as const };
      }
      const id = randomBytes(12).toString('hex');
      await tx.query(
        `insert into imports (id, owner, status, uploads, created_at, expires_at)
         values ($1, $2, 'queued', $3, $4, $5)`,
        [id, owner, unique, now, now + IMPORT_EXPIRES_SECS],
      );
      return { id };
    });
  }

  /**
   * Take the oldest job that is queued, or running on a lapsed lease, under its next attempt: only
   * of a store this holder leases (R6), and, when `owners` is given, one of those (the stores whose
   * catalog this instance has loaded), so a job runs next to the catalog it needs.
   */
  async claim(
    holder: string,
    now: number,
    owners?: readonly string[],
  ): Promise<ClaimedImport | undefined> {
    const [row] = await this.db.query<{
      id: string;
      owner: string;
      uploads: string[];
      attempt: number;
    }>(
      `update imports
          set lease_holder = $1, lease_until = $2, status = 'running', attempt = attempt + 1
        where id = (select i.id from imports i
                     join leases l on l.owner = i.owner and l.holder = $1 and l.expires_at > $3
                     where (i.status = 'queued' or (i.status = 'running' and i.lease_until < $3))
                       and i.attempt < $4
                       and ($5::text[] is null or i.owner = any($5::text[]))
                     order by i.created_at, i.id for update of i skip locked limit 1)
       returning id, owner, uploads, attempt`,
      [
        holder,
        now + IMPORT_LEASE_SECS,
        now,
        MAX_IMPORT_ATTEMPTS,
        owners === undefined ? null : [...owners],
      ],
    );
    return row;
  }

  /**
   * Renew the lease; false when it was lost (another holder, another attempt, or ended). `onHeld`
   * runs in the same transaction once the lease is renewed (the job budget reservation's deadline
   * moves with it, R7), so neither moves without the other.
   */
  async renew(
    job: ClaimedImport,
    holder: string,
    now: number,
    onHeld?: (tx: Queryable, leaseUntil: number) => Promise<void>,
  ): Promise<boolean> {
    const leaseUntil = now + IMPORT_LEASE_SECS;
    return this.db.transaction(async (tx) => {
      const rows = await tx.query(
        `update imports set lease_until = $4
         where id = $1 and lease_holder = $2 and attempt = $3 and status = 'running'
         returning 1`,
        [job.id, holder, job.attempt, leaseUntil],
      );
      if (rows.length === 0) {
        return false;
      }
      await onHeld?.(tx, leaseUntil);
      return true;
    });
  }

  /**
   * Give a claimed job back to the queue without spending its attempt: this instance cannot run
   * it yet (its store's catalog is not loaded). Fenced like every write.
   */
  async requeue(job: ClaimedImport, holder: string): Promise<boolean> {
    const rows = await this.db.query(
      `update imports set status = 'queued', attempt = attempt - 1, lease_holder = null,
         lease_until = null
       where id = $1 and lease_holder = $2 and attempt = $3 and status = 'running'
       returning 1`,
      [job.id, holder, job.attempt],
    );
    return rows.length > 0;
  }

  /** End a running job: its draft for review, or its failure; fenced like every write. */
  async finish(
    job: ClaimedImport,
    holder: string,
    outcome:
      | { status: 'ready'; draft: unknown; cost: string }
      | { status: 'failed'; error: string; cost: string },
  ): Promise<boolean> {
    const rows = await this.db.query(
      `update imports set status = $4, draft = $5::jsonb, error = $6, cost = $7,
         lease_holder = null, lease_until = null
       where id = $1 and lease_holder = $2 and attempt = $3 and status = 'running'
       returning 1`,
      [
        job.id,
        holder,
        job.attempt,
        outcome.status,
        outcome.status === 'ready' ? JSON.stringify(outcome.draft) : null,
        outcome.status === 'failed' ? outcome.error : null,
        outcome.cost,
      ],
    );
    return rows.length > 0;
  }

  async get(owner: string, id: string): Promise<ImportView | undefined> {
    const [row] = await this.db.query<ImportRow>(
      `select id, owner, status, uploads, error, draft, cost, created_at, expires_at, apply_sync_id
       from imports where owner = $1 and id = $2`,
      [owner, id],
    );
    return row === undefined ? undefined : viewOf(row);
  }

  /** Jobs ahead of this one in the queue (5.7): queued or running, older. */
  async ahead(id: string): Promise<number> {
    const [row] = await this.db.query<{ count: number }>(
      `select count(*)::int as count from imports i, imports self
       where self.id = $1 and i.status in ('queued', 'running')
         and (i.created_at, i.id) < (self.created_at, self.id)`,
      [id],
    );
    return row?.count ?? 0;
  }

  /** Jobs waiting or running on every instance (R11). */
  async pendingCount(): Promise<number> {
    const [row] = await this.db.query<{ count: number }>(
      "select count(*)::int as count from imports where status in ('queued', 'running')",
    );
    return row?.count ?? 0;
  }

  /**
   * Record the catalog sync an Apply of a `ready` draft started; false when it is not `ready`.
   * `tx`: the transaction that starts the sync, so no read sees one without the other.
   */
  async startApply(
    owner: string,
    id: string,
    syncId: string,
    tx: Queryable = this.db,
  ): Promise<boolean> {
    const rows = await tx.query(
      `update imports set apply_sync_id = $3
       where owner = $1 and id = $2 and status = 'ready'
       returning 1`,
      [owner, id, syncId],
    );
    return rows.length > 0;
  }

  /**
   * A reviewed draft moves on once: applied or discarded. Its text, read from the merchant's
   * files, goes with it (privacy: import data at most a week). False when it was not `ready`.
   */
  async close(owner: string, id: string, status: 'applied' | 'discarded'): Promise<boolean> {
    const rows = await this.db.query(
      `update imports set status = $3, draft = null
       where owner = $1 and id = $2 and status = 'ready'
       returning 1`,
      [owner, id, status],
    );
    return rows.length > 0;
  }

  /**
   * Jobs whose last attempt's lease ran out fail; so do jobs no instance took for a day (their
   * store served nowhere): queued ones a day after they were made, and running ones whose lease
   * lapsed a day ago at any attempt (an instance that stopped serving the store mid-job leaves one
   * no other instance can claim); drafts past their week expire (5.3). Their uploads are then held
   * by no pending import, and the storefront sweep removes them.
   */
  async sweep(now: number): Promise<void> {
    await this.db.query(
      `update imports set status = 'failed', error = 'interrupted', lease_holder = null,
         lease_until = null
       where status = 'running' and lease_until < $1 and attempt >= $2`,
      [now, MAX_IMPORT_ATTEMPTS],
    );
    await this.db.query(
      `update imports set status = 'failed', error = 'not_served', lease_holder = null,
         lease_until = null
       where (status = 'queued' and created_at <= $1)
          or (status = 'running' and lease_until <= $1)`,
      [now - IMPORT_QUEUED_MAX_SECS],
    );
    await this.db.query(
      `update imports set status = 'expired', draft = null
       where status = 'ready' and expires_at <= $1`,
      [now],
    );
  }
}
