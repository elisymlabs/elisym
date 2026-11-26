import { randomBytes } from 'node:crypto';
import Decimal from 'decimal.js-light';
import type { Db, Queryable } from '../db/db';
import { MAX_IMPORT_ATTEMPTS } from './imports';

/** A translation job's lease (7, same rules as imports, 5.3). */
export const TRANSLATION_LEASE_SECS = 120;

/**
 * A string's strike (5.8): when it was struck, in unix seconds, and whether a failed answer of its
 * own struck it (`failedAlone`), not the progress rule or a run with nothing to check it against.
 */
export interface Strike {
  at: number;
  failedAlone: boolean;
}

export interface ClaimedTranslation {
  id: string;
  owner: string;
  lang: string;
  attempt: number;
}

/**
 * Storefront translations (7): jobs (one pending per store and language), machine translations
 * by content hash, and the merchant's own (overrides, never swept). A job is claimed only by the
 * instance that holds the store's lease (R6), so it runs next to the catalog it reads.
 */
export class TranslationDirectory {
  constructor(private readonly db: Db) {}

  /** Queue a job unless one is already pending for the store and language (partial unique index). */
  async enqueue(owner: string, lang: string, now: number): Promise<boolean> {
    const rows = await this.db.query(
      `insert into translation_jobs (id, owner, lang, status, created_at)
       values ($1, $2, $3, 'queued', $4)
       on conflict do nothing returning 1`,
      [randomBytes(12).toString('hex'), owner, lang, now],
    );
    return rows.length > 0;
  }

  /** The oldest job of a store this holder leases, queued or on a lapsed lease, under its next attempt. */
  async claim(holder: string, now: number): Promise<ClaimedTranslation | undefined> {
    const [row] = await this.db.query<ClaimedTranslation & Record<string, unknown>>(
      `update translation_jobs
          set lease_holder = $1, lease_until = $2, status = 'running', attempt = attempt + 1
        where id = (select j.id from translation_jobs j
                     join leases l on l.owner = j.owner and l.holder = $1 and l.expires_at > $3
                     where (j.status = 'queued' or (j.status = 'running' and j.lease_until < $3))
                       and j.attempt < $4
                     order by j.created_at, j.id for update of j skip locked limit 1)
       returning id, owner, lang, attempt`,
      [holder, now + TRANSLATION_LEASE_SECS, now, MAX_IMPORT_ATTEMPTS],
    );
    return row;
  }

  /**
   * Renew the lease; false once it was lost. `onHeld` runs in the same transaction once it is
   * renewed (the job budget reservation's deadline moves with it, R7).
   */
  async renew(
    job: ClaimedTranslation,
    holder: string,
    now: number,
    onHeld?: (tx: Queryable, leaseUntil: number) => Promise<void>,
  ): Promise<boolean> {
    const leaseUntil = now + TRANSLATION_LEASE_SECS;
    return this.db.transaction(async (tx) => {
      const rows = await tx.query(
        `update translation_jobs set lease_until = $4
         where id = $1 and lease_holder = $2 and attempt = $3 and status = 'running' returning 1`,
        [job.id, holder, job.attempt, leaseUntil],
      );
      if (rows.length === 0) {
        return false;
      }
      await onHeld?.(tx, leaseUntil);
      return true;
    });
  }

  async finish(
    job: ClaimedTranslation,
    holder: string,
    status: 'done' | 'failed',
    cost: string,
  ): Promise<boolean> {
    const rows = await this.db.query(
      `update translation_jobs set status = $4, cost = $5, lease_holder = null, lease_until = null
       where id = $1 and lease_holder = $2 and attempt = $3 and status = 'running' returning 1`,
      [job.id, holder, job.attempt, status, new Decimal(cost).toString()],
    );
    return rows.length > 0;
  }

  /** Hashes a language already has, machine or the merchant's. */
  async translated(owner: string, lang: string): Promise<Set<string>> {
    const rows = await this.db.query<{ content_hash: string }>(
      `select content_hash from translations where owner = $1 and lang = $2
       union select content_hash from translation_overrides where owner = $1 and lang = $2`,
      [owner, lang],
    );
    return new Set(rows.map((row) => row.content_hash));
  }

  /** Hashes a language has a machine translation of, not a kept source text: the probes (5.8). */
  async machineTranslated(owner: string, lang: string): Promise<Set<string>> {
    const rows = await this.db.query<{ content_hash: string }>(
      'select content_hash from translations where owner = $1 and lang = $2 and not kept_source',
      [owner, lang],
    );
    return new Set(rows.map((row) => row.content_hash));
  }

  /** A language's strikes (5.8), by struck hash. */
  async strikes(owner: string, lang: string): Promise<Map<string, Strike>> {
    const rows = await this.db.query<{
      content_hash: string;
      last_strike_at: number;
      failed_alone: boolean;
    }>(
      `select content_hash, last_strike_at, failed_alone from translation_strikes
       where owner = $1 and lang = $2`,
      [owner, lang],
    );
    return new Map(
      rows.map((row) => [
        row.content_hash,
        { at: row.last_strike_at, failedAlone: row.failed_alone },
      ]),
    );
  }

  /**
   * A strike at `now` for each of `hashes`, fenced by the job's lease (5.8). `failedAlone`: a
   * failed answer of each string's own struck it. A hash already struck keeps its earlier strike
   * (a string struck less than 20 hours ago is not asked; one asked later is kept on evidence, or
   * its strike moved on by `refreshStrike`), but for one thing: a `failedAlone` strike on a
   * string whose strike was not (the progress rule's, which shows no failure of it) makes it
   * failed alone at `now`, so it waits 20 hours from its own failure. A strike that is not
   * `failedAlone` never clears the flag. False once the lease was lost.
   */
  async strike(
    job: ClaimedTranslation,
    holder: string,
    hashes: Iterable<string>,
    now: number,
    failedAlone = false,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const held = await tx.query(
        `select 1 from translation_jobs
         where id = $1 and lease_holder = $2 and attempt = $3 and status = 'running' for update`,
        [job.id, holder, job.attempt],
      );
      if (held.length === 0) {
        return false;
      }
      for (const hash of hashes) {
        await tx.query(
          `insert into translation_strikes (owner, lang, content_hash, last_strike_at, failed_alone)
           values ($1, $2, $3, $4, $5)
           on conflict (owner, lang, content_hash) do update
             set failed_alone = true, last_strike_at = excluded.last_strike_at
             where excluded.failed_alone and not translation_strikes.failed_alone`,
          [job.owner, job.lang, hash, now, failedAlone],
        );
      }
      return true;
    });
  }

  /**
   * Move the strike of `hash` to `now`, fenced by the job's lease (5.8): a string struck at least
   * 20 hours ago whose answer a run still could not check is held back another 20 hours, never
   * kept. A strike gone meanwhile (its string translated, the merchant's own text, a prune) stays
   * gone. Whether a failed answer of its own struck it stays as it was (`strike`). True only when
   * a strike was moved: false once the lease was lost or the strike is gone.
   */
  async refreshStrike(
    job: ClaimedTranslation,
    holder: string,
    hash: string,
    now: number,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const held = await tx.query(
        `select 1 from translation_jobs
         where id = $1 and lease_holder = $2 and attempt = $3 and status = 'running' for update`,
        [job.id, holder, job.attempt],
      );
      if (held.length === 0) {
        return false;
      }
      const updated = await tx.query(
        `update translation_strikes set last_strike_at = $4
         where owner = $1 and lang = $2 and content_hash = $3
         returning 1`,
        [job.owner, job.lang, hash, now],
      );
      return updated.length > 0;
    });
  }

  /**
   * Store machine translations of a job, fenced by its lease: false once the lease was lost.
   * `keptSource` names the hashes whose text is the source's own, kept for a changed number (7).
   * The strikes of what is stored go (5.8).
   */
  async put(
    job: ClaimedTranslation,
    holder: string,
    texts: ReadonlyMap<string, string>,
    now: number,
    keptSource: ReadonlySet<string> = new Set(),
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const held = await tx.query(
        `select 1 from translation_jobs
         where id = $1 and lease_holder = $2 and attempt = $3 and status = 'running' for update`,
        [job.id, holder, job.attempt],
      );
      if (held.length === 0) {
        return false;
      }
      for (const [hash, text] of texts) {
        await tx.query(
          `insert into translations (owner, lang, content_hash, text, created_at, kept_source)
           values ($1, $2, $3, $4, $5, $6)
           on conflict (owner, lang, content_hash)
             do update set text = $4, created_at = $5, kept_source = $6`,
          [job.owner, job.lang, hash, text, now, keptSource.has(hash)],
        );
      }
      await tx.query(
        `delete from translation_strikes
         where owner = $1 and lang = $2 and content_hash = any($3::text[])`,
        [job.owner, job.lang, [...texts.keys()]],
      );
      return true;
    });
  }

  /** Translations of `hashes` in a language, the merchant's over the machine's (m7). */
  async lookup(
    owner: string,
    lang: string,
    hashes: readonly string[],
  ): Promise<Map<string, string>> {
    if (hashes.length === 0) {
      return new Map();
    }
    const rows = await this.db.query<{ content_hash: string; text: string; rank: number }>(
      `select content_hash, text, 0 as rank from translation_overrides
         where owner = $1 and lang = $2 and content_hash = any($3::text[])
       union all
       select content_hash, text, 1 as rank from translations
         where owner = $1 and lang = $2 and content_hash = any($3::text[])
       order by rank`,
      [owner, lang, [...hashes]],
    );
    const found = new Map<string, string>();
    for (const row of rows) {
      if (!found.has(row.content_hash)) {
        found.set(row.content_hash, row.text);
      }
    }
    return found;
  }

  /**
   * The merchant's own translation of one string, or none to fall back to the machine's (m7).
   * Either way the string's strike in that language goes (5.8): what the merchant decided starts
   * it afresh.
   */
  async override(
    owner: string,
    lang: string,
    hash: string,
    text: string | null,
    now: number,
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.query(
        'delete from translation_strikes where owner = $1 and lang = $2 and content_hash = $3',
        [owner, lang, hash],
      );
      if (text === null) {
        await tx.query(
          'delete from translation_overrides where owner = $1 and lang = $2 and content_hash = $3',
          [owner, lang, hash],
        );
        return;
      }
      await tx.query(
        `insert into translation_overrides (owner, lang, content_hash, text, reviewed_at)
         values ($1, $2, $3, $4, $5)
         on conflict (owner, lang, content_hash) do update set text = $4, reviewed_at = $5`,
        [owner, lang, hash, text, now],
      );
    });
  }

  /** Machine and merchant translations of a language, for its review page. */
  async listing(
    owner: string,
    lang: string,
  ): Promise<{ hash: string; machine?: string; keptSource?: true; override?: string }[]> {
    const rows = await this.db.query<{
      content_hash: string;
      machine: string | null;
      kept_source: boolean | null;
      override: string | null;
    }>(
      `select coalesce(t.content_hash, o.content_hash) as content_hash, t.text as machine,
              t.kept_source, o.text as override
       from (select * from translations where owner = $1 and lang = $2) t
       full outer join (select * from translation_overrides where owner = $1 and lang = $2) o
         on o.content_hash = t.content_hash`,
      [owner, lang],
    );
    return rows.map((row) => ({
      hash: row.content_hash,
      ...(row.machine === null ? {} : { machine: row.machine }),
      ...(row.kept_source === true ? { keptSource: true as const } : {}),
      ...(row.override === null ? {} : { override: row.override }),
    }));
  }

  /**
   * Keep only what a store still uses (7): machine translations and strikes (5.8) of strings no
   * item or field references, and of languages the store dropped. The merchant's overrides always
   * stay.
   */
  async prune(
    owner: string,
    langs: readonly string[],
    referenced: readonly string[],
  ): Promise<void> {
    for (const table of ['translations', 'translation_strikes']) {
      await this.db.query(
        `delete from ${table} where owner = $1
           and (not (lang = any($2::text[])) or not (content_hash = any($3::text[])))`,
        [owner, [...langs], [...referenced]],
      );
    }
  }

  /** Jobs whose last attempt's lease lapsed fail (7, as imports). */
  async sweep(now: number): Promise<void> {
    await this.db.query(
      `update translation_jobs set status = 'failed', lease_holder = null, lease_until = null
       where status = 'running' and lease_until < $1 and attempt >= $2`,
      [now, MAX_IMPORT_ATTEMPTS],
    );
    await this.db.query(
      "delete from translation_jobs where status in ('done', 'failed') and created_at < $1",
      [now - 30 * 24 * 60 * 60],
    );
  }
}
