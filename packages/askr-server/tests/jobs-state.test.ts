import { describe, expect, it } from 'vitest';
import type { Db } from '../src/db/db';
import { monthStartDay, utcDay } from '../src/state/budget-window';
import {
  IMPORT_EXPIRES_SECS,
  IMPORT_LEASE_SECS,
  IMPORT_QUEUED_MAX_SECS,
  ImportDirectory,
  MAX_IMPORT_BYTES,
  MAX_IMPORT_FILES,
  MAX_QUEUED_IMPORTS,
} from '../src/state/imports';
import { JobBudget } from '../src/state/job-budget';
import { TRANSLATION_LEASE_SECS, TranslationDirectory } from '../src/state/translations';
import { HOLDER, NOW, stateWith, storeRecord, syntheticStore } from './fixtures';

/** Mid-month, so earlier days of the same month exist (5.8). */
const MID = Date.UTC(2026, 10, 15, 12) / 1000;

async function seed(stores = 1) {
  const synthetic = Array.from({ length: stores }, () => syntheticStore());
  const seeded = await stateWith(synthetic.map((store) => storeRecord(store)));
  await seeded.state.acquireLeases(HOLDER, NOW, 3_600);
  const owners = synthetic.map((store) => store.owner);
  return { seeded, db: seeded.db, owners, owner: owners[0] ?? '' };
}

let blobSeq = 0;
/** An upload row of `size` bytes, without its chunks: the import checks only the row. */
async function uploadRow(db: Db, owner: string, size = 1, kind = 'upload'): Promise<string> {
  blobSeq += 1;
  const id = blobSeq.toString(16).padStart(32, '0');
  await db.query(
    `insert into blobs (id, owner, kind, size, sha256, content_type, created_at)
     values ($1, $2, $3, $4, $5, 'text/plain', $6)`,
    [id, owner, kind, size, 'a'.repeat(64), NOW],
  );
  return id;
}

async function importRow(
  db: Db,
  owner: string,
  fields: {
    id: string;
    status?: string;
    attempt?: number;
    leaseUntil?: number;
    createdAt?: number;
  },
) {
  await db.query(
    `insert into imports (id, owner, status, uploads, lease_holder, lease_until, attempt, created_at, expires_at)
     values ($1, $2, $3, '{}', $4, $5, $6, $7, $8)`,
    [
      fields.id,
      owner,
      fields.status ?? 'queued',
      fields.leaseUntil === undefined ? null : HOLDER,
      fields.leaseUntil ?? null,
      fields.attempt ?? 0,
      fields.createdAt ?? NOW,
      (fields.createdAt ?? NOW) + IMPORT_EXPIRES_SECS,
    ],
  );
}

const statusOf = async (db: Db, id: string, table = 'imports') =>
  (
    await db.query<{ status: string; attempt: number }>(
      `select status, attempt from ${table} where id = $1`,
      [id],
    )
  )[0];

describe('import jobs: caps (5.1, R11)', () => {
  it('takes at most 10 files and 40 MB', async () => {
    const { db, owner } = await seed();
    const imports = new ImportDirectory(db);
    const eleven = await Promise.all(
      Array.from({ length: MAX_IMPORT_FILES + 1 }, () => uploadRow(db, owner)),
    );
    expect(await imports.create(owner, eleven, NOW)).toEqual({ refused: 'bad_uploads' });
    expect(await imports.create(owner, eleven.slice(0, MAX_IMPORT_FILES), NOW)).toMatchObject({
      id: expect.any(String),
    });
    const half = MAX_IMPORT_BYTES / 2;
    const over = [await uploadRow(db, owner, half), await uploadRow(db, owner, half + 1)];
    expect(await imports.create(owner, over, NOW)).toEqual({ refused: 'too_large' });
    const exact = [await uploadRow(db, owner, half), await uploadRow(db, owner, half)];
    expect(await imports.create(owner, exact, NOW)).toMatchObject({ id: expect.any(String) });
  });

  it('a media blob is never an upload', async () => {
    const { db, owner } = await seed();
    const media = await uploadRow(db, owner, 1, 'media');
    expect(await new ImportDirectory(db).create(owner, [media], NOW)).toEqual({
      refused: 'bad_uploads',
    });
  });

  it('the queue cap is global and checked in the create transaction', async () => {
    const { db, owners } = await seed(3);
    const [first = '', second = '', third = ''] = owners;
    const imports = new ImportDirectory(db);
    for (let index = 0; index < MAX_QUEUED_IMPORTS - 1; index += 1) {
      await importRow(db, third, { id: `q${index}` });
    }
    // One slot left: two stores at once, one passes.
    const both = await Promise.all([
      imports.create(first, [await uploadRow(db, first)], NOW),
      imports.create(second, [await uploadRow(db, second)], NOW),
    ]);
    expect(both.filter((result) => 'refused' in result)).toEqual([{ refused: 'queue_full' }]);
    expect(await imports.pendingCount()).toBe(MAX_QUEUED_IMPORTS);
    // A finished job frees its slot: the refused store gets in.
    await db.query("update imports set status = 'ready' where id = 'q0'");
    const loser = 'refused' in (both[0] ?? { refused: '' }) ? first : second;
    expect(await imports.create(loser, [await uploadRow(db, loser)], NOW)).toMatchObject({
      id: expect.any(String),
    });
  });
});

/** `db` recording every statement each transaction runs, in order, by transaction. */
function recordingDb(db: Db, transactions: string[][]): Db {
  return {
    query: (sql, params) => db.query(sql, params),
    script: (sql) => db.script(sql),
    transaction: (work) =>
      db.transaction((tx) => {
        const seen: string[] = [];
        transactions.push(seen);
        return work({
          query: (sql, params) => {
            seen.push(`${sql} ${JSON.stringify(params ?? [])}`);
            return tx.query(sql, params);
          },
          script: (sql) => tx.script(sql),
        });
      }),
    listen: (channel, onNotify) => db.listen(channel, onNotify),
    close: () => db.close(),
  };
}

describe('the queue cap lock (R11)', () => {
  // PGlite runs one transaction at a time, so two creates at once can never race here: what is
  // checked is that the global count runs under the queue lock, in the create's transaction.
  it('counts every pending import only after taking the queue lock, in one transaction', async () => {
    const { db, owner } = await seed();
    const transactions: string[][] = [];
    const imports = new ImportDirectory(recordingDb(db, transactions));
    expect(await imports.create(owner, [await uploadRow(db, owner)], NOW)).toMatchObject({
      id: expect.any(String),
    });
    expect(transactions).toHaveLength(1);
    const [statements = []] = transactions;
    const lock = statements.findIndex((sql) => sql.includes('pg_advisory_xact_lock'));
    const count = statements.findIndex(
      (sql) => sql.includes("status in ('queued', 'running')") && !sql.includes('owner = $1'),
    );
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(count).toBeGreaterThan(lock);
    const insert = statements.findIndex((sql) => sql.includes('insert into imports'));
    expect(insert).toBeGreaterThan(count);
  });
});

describe('import jobs: claim, fences and the sweep (5.3, R6)', () => {
  it('claims only jobs of stores this holder leases, on a live lease, and of the given owners', async () => {
    const { db, owners } = await seed(2);
    const [mine = '', other = ''] = owners;
    const imports = new ImportDirectory(db);
    await importRow(db, other, { id: 'b-other', createdAt: NOW - 10 });
    await db.query('update leases set holder = $1 where owner = $2', ['someone-else', other]);
    await importRow(db, mine, { id: 'c-mine' });
    // The older job is of a store another instance holds: never taken here.
    expect(await imports.claim(HOLDER, NOW, [mine, other])).toMatchObject({ id: 'c-mine' });
    await db.query("update imports set status = 'queued', attempt = 0 where id = 'c-mine'");
    // Only the owners given (the loaded catalogs).
    expect(await imports.claim(HOLDER, NOW, [])).toBeUndefined();
    // A lapsed lease of the store: not taken.
    await db.query('update leases set expires_at = $1 where owner = $2', [NOW, mine]);
    expect(await imports.claim(HOLDER, NOW)).toBeUndefined();
    expect(await imports.claim(HOLDER, NOW - 1)).toMatchObject({ id: 'c-mine' });
  });

  it('a running job is taken again only once its lease lapsed, and only under the attempt cap', async () => {
    const { db, owner } = await seed();
    const imports = new ImportDirectory(db);
    await importRow(db, owner, { id: 'run', status: 'running', attempt: 1, leaseUntil: NOW });
    expect(await imports.claim(HOLDER, NOW)).toBeUndefined();
    expect(await imports.claim(HOLDER, NOW + 1)).toMatchObject({ id: 'run', attempt: 2 });
    await db.query('update imports set lease_until = $1 where id = $2', [NOW, 'run']);
    expect(await imports.claim(HOLDER, NOW + 1)).toBeUndefined();
  });

  it('renew is fenced by holder, attempt and status, and moves the reservation in the same transaction', async () => {
    const { db, owner } = await seed();
    const imports = new ImportDirectory(db);
    await importRow(db, owner, { id: 'a' });
    const job = await imports.claim(HOLDER, NOW);
    if (job === undefined) {
      throw new Error('no job');
    }
    const held: number[] = [];
    const onHeld = async (_tx: unknown, until: number) => {
      held.push(until);
    };
    expect(await imports.renew(job, 'other', NOW + 10, onHeld)).toBe(false);
    expect(await imports.renew({ ...job, attempt: 2 }, HOLDER, NOW + 10, onHeld)).toBe(false);
    expect(held).toEqual([]);
    expect(await imports.renew(job, HOLDER, NOW + 10, onHeld)).toBe(true);
    expect(held).toEqual([NOW + 10 + IMPORT_LEASE_SECS]);
    const [row] = await db.query<{ lease_until: number }>(
      "select lease_until from imports where id = 'a'",
    );
    expect(Number(row?.lease_until)).toBe(NOW + 10 + IMPORT_LEASE_SECS);
    // A failed reservation move rolls the renewal back: never one without the other.
    await expect(
      imports.renew(job, HOLDER, NOW + 50, async () => {
        throw new Error('extend failed');
      }),
    ).rejects.toThrow('extend failed');
    const [after] = await db.query<{ lease_until: number }>(
      "select lease_until from imports where id = 'a'",
    );
    expect(Number(after?.lease_until)).toBe(NOW + 10 + IMPORT_LEASE_SECS);
    await imports.finish(job, HOLDER, { status: 'failed', error: 'x', cost: '0' });
    expect(await imports.renew(job, HOLDER, NOW + 20)).toBe(false);
  });

  it('finish is fenced by attempt and by a running status; requeue gives the attempt back', async () => {
    const { db, owner } = await seed();
    const imports = new ImportDirectory(db);
    await importRow(db, owner, { id: 'a' });
    const job = await imports.claim(HOLDER, NOW);
    if (job === undefined) {
      throw new Error('no job');
    }
    const outcome = { status: 'ready' as const, draft: { rows: [] }, cost: '0.5' };
    expect(await imports.finish({ ...job, attempt: 2 }, HOLDER, outcome)).toBe(false);
    expect(await imports.requeue({ ...job, attempt: 2 }, HOLDER)).toBe(false);
    expect(await imports.requeue(job, 'other')).toBe(false);
    expect(await imports.requeue(job, HOLDER)).toBe(true);
    expect(await statusOf(db, 'a')).toEqual({ status: 'queued', attempt: 0 });
    const again = await imports.claim(HOLDER, NOW);
    if (again === undefined) {
      throw new Error('no job');
    }
    expect(again.attempt).toBe(1);
    expect(await imports.finish(again, HOLDER, outcome)).toBe(true);
    // Ended: a second write of the same attempt changes nothing.
    expect(await imports.finish(again, HOLDER, { status: 'failed', error: 'x', cost: '1' })).toBe(
      false,
    );
    expect(await imports.requeue(again, HOLDER)).toBe(false);
    expect((await imports.get(owner, 'a'))?.status).toBe('ready');
  });

  it('the sweep fails a lapsed job only at its last attempt, and a job no instance took for a day', async () => {
    const { db, owner } = await seed();
    const imports = new ImportDirectory(db);
    await importRow(db, owner, { id: 'first', status: 'running', attempt: 1, leaseUntil: NOW });
    await importRow(db, owner, { id: 'last', status: 'running', attempt: 2, leaseUntil: NOW });
    await importRow(db, owner, { id: 'live', status: 'running', attempt: 2, leaseUntil: NOW + 5 });
    await importRow(db, owner, { id: 'stale', createdAt: NOW + 1 - IMPORT_QUEUED_MAX_SECS });
    await importRow(db, owner, { id: 'young', createdAt: NOW - IMPORT_QUEUED_MAX_SECS + 2 });
    await imports.sweep(NOW + 1);
    // Lapsed at its first attempt: another instance serving the store may still take it.
    expect(await statusOf(db, 'first')).toMatchObject({ status: 'running' });
    expect((await imports.get(owner, 'last'))?.error).toBe('interrupted');
    expect(await statusOf(db, 'live')).toMatchObject({ status: 'running' });
    expect((await imports.get(owner, 'stale'))?.error).toBe('not_served');
    expect(await statusOf(db, 'young')).toMatchObject({ status: 'queued' });
  });

  it('a running job whose lease lapsed a day ago fails as not served, at any attempt', async () => {
    const { db, owner } = await seed();
    const imports = new ImportDirectory(db);
    // Its instance stopped serving the store mid-job, and no other instance holds the store: no
    // claim ever takes it, so it would wait for good.
    await db.query('update leases set holder = $1 where owner = $2', ['someone-else', owner]);
    await importRow(db, owner, { id: 'orphan', status: 'running', attempt: 1, leaseUntil: NOW });
    await importRow(db, owner, { id: 'later', status: 'running', attempt: 1, leaseUntil: NOW + 1 });
    await imports.sweep(NOW + IMPORT_QUEUED_MAX_SECS - 1);
    expect(await statusOf(db, 'orphan')).toMatchObject({ status: 'running' });
    await imports.sweep(NOW + IMPORT_QUEUED_MAX_SECS);
    expect(await imports.get(owner, 'orphan')).toMatchObject({
      status: 'failed',
      error: 'not_served',
    });
    expect(await statusOf(db, 'later')).toMatchObject({ status: 'running' });
    const [row] = await db.query<{ lease_holder: string | null }>(
      "select lease_holder from imports where id = 'orphan'",
    );
    expect(row?.lease_holder).toBeNull();
    // Its upload is no longer held by a pending import.
    expect(await imports.pendingCount()).toBe(1);
  });

  it('a draft expires after exactly its week', async () => {
    const { db, owner } = await seed();
    const imports = new ImportDirectory(db);
    await importRow(db, owner, { id: 'a', status: 'ready' });
    await imports.sweep(NOW + IMPORT_EXPIRES_SECS - 1);
    expect(await statusOf(db, 'a')).toMatchObject({ status: 'ready' });
    await imports.sweep(NOW + IMPORT_EXPIRES_SECS);
    expect(await statusOf(db, 'a')).toMatchObject({ status: 'expired' });
  });

  it('counts the jobs ahead by age, then id, waiting or running only', async () => {
    const { db, owner } = await seed();
    const imports = new ImportDirectory(db);
    await importRow(db, owner, { id: 'old-ready', status: 'ready', createdAt: NOW - 50 });
    await importRow(db, owner, { id: 'old-run', status: 'running', createdAt: NOW - 20 });
    await importRow(db, owner, { id: 'b-same', createdAt: NOW });
    await importRow(db, owner, { id: 'c-same', createdAt: NOW });
    await importRow(db, owner, { id: 'a-newer', createdAt: NOW + 1 });
    expect(await imports.ahead('old-run')).toBe(0);
    expect(await imports.ahead('b-same')).toBe(1);
    expect(await imports.ahead('c-same')).toBe(2);
    expect(await imports.ahead('a-newer')).toBe(3);
  });
});

describe('the job budget (5.8)', () => {
  async function budget(amount = '1') {
    const { db, owner } = await seed();
    await db.query('update tiers set job_budget_usd = $1', [amount]);
    const jobs = new JobBudget(db);
    const attempt = (jobId: string) => ({ jobId, attempt: 1, owner, kind: 'import' as const });
    return { db, owner, jobs, attempt };
  }

  it('counts earlier days of the month, not the month before', async () => {
    const { db, owner, jobs, attempt } = await budget('1');
    await db.query('insert into job_days (owner, day, spent, reserved) values ($1, $2, 0.5, 0.4)', [
      owner,
      utcDay(MID) - 5,
    ]);
    await db.query('insert into job_days (owner, day, spent) values ($1, $2, 7)', [
      owner,
      monthStartDay(MID) - 1,
    ]);
    expect(await jobs.used(owner, MID)).toEqual({ spent: '0.5', reserved: '0.4' });
    expect(await jobs.room(owner, MID)).toBe('0.1');
    expect(await jobs.reserve(attempt('a'), '0.11', MID + 120, MID)).toBe(false);
    expect(await jobs.reserve(attempt('a'), '0.1', MID + 120, MID)).toBe(true);
    expect(await jobs.room(owner, MID)).toBe('0');
  });

  it('refuses a zero or negative amount', async () => {
    const { jobs, attempt } = await budget('1');
    expect(await jobs.reserve(attempt('a'), '0', NOW + 120, NOW)).toBe(false);
    expect(await jobs.reserve(attempt('a'), '-1', NOW + 120, NOW)).toBe(false);
  });

  it('room is never negative, and none for a store with no tier', async () => {
    const { db, owner, jobs } = await budget('1');
    await db.query('insert into job_days (owner, day, spent) values ($1, $2, 3)', [
      owner,
      utcDay(NOW),
    ]);
    expect(await jobs.room(owner, NOW)).toBe('0');
    expect(await jobs.room('f'.repeat(64), NOW)).toBe('0');
  });
});

describe('translation jobs in the database (7)', () => {
  async function jobRow(
    db: Db,
    owner: string,
    fields: { id: string; lang?: string; status?: string; attempt?: number; leaseUntil?: number },
  ) {
    await db.query(
      `insert into translation_jobs (id, owner, lang, status, lease_holder, lease_until, attempt, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        fields.id,
        owner,
        fields.lang ?? 'de',
        fields.status ?? 'queued',
        fields.leaseUntil === undefined ? null : HOLDER,
        fields.leaseUntil ?? null,
        fields.attempt ?? 0,
        NOW,
      ],
    );
  }

  it('claims only on a live store lease, a lapsed job lease, under the attempt cap', async () => {
    const { db, owner } = await seed();
    const translations = new TranslationDirectory(db);
    await jobRow(db, owner, { id: 'run', status: 'running', attempt: 1, leaseUntil: NOW });
    expect(await translations.claim(HOLDER, NOW)).toBeUndefined();
    await db.query('update leases set expires_at = $1', [NOW + 1]);
    expect(await translations.claim(HOLDER, NOW + 1)).toBeUndefined();
    await db.query('update leases set expires_at = $1', [NOW + 3_600]);
    expect(await translations.claim(HOLDER, NOW + 1)).toMatchObject({ id: 'run', attempt: 2 });
    await db.query('update translation_jobs set lease_until = $1', [NOW]);
    expect(await translations.claim(HOLDER, NOW + 1)).toBeUndefined();
  });

  it('renew and finish are fenced by holder, attempt and status', async () => {
    const { db, owner } = await seed();
    const translations = new TranslationDirectory(db);
    await jobRow(db, owner, { id: 'a' });
    const job = await translations.claim(HOLDER, NOW);
    if (job === undefined) {
      throw new Error('no job');
    }
    const held: number[] = [];
    const onHeld = async (_tx: unknown, until: number) => {
      held.push(until);
    };
    expect(await translations.renew(job, 'other', NOW, onHeld)).toBe(false);
    expect(await translations.renew({ ...job, attempt: 2 }, HOLDER, NOW, onHeld)).toBe(false);
    expect(held).toEqual([]);
    expect(await translations.renew(job, HOLDER, NOW + 5, onHeld)).toBe(true);
    expect(held).toEqual([NOW + 5 + TRANSLATION_LEASE_SECS]);
    expect(await translations.finish(job, 'other', 'done', '0')).toBe(false);
    expect(await translations.finish({ ...job, attempt: 2 }, HOLDER, 'done', '0')).toBe(false);
    expect(await translations.finish(job, HOLDER, 'failed', '0.25')).toBe(true);
    expect(await translations.finish(job, HOLDER, 'done', '0')).toBe(false);
    expect(await translations.renew(job, HOLDER, NOW + 6)).toBe(false);
    const [row] = await db.query<{ status: string; cost: string }>(
      "select status, cost from translation_jobs where id = 'a'",
    );
    expect([row?.status, Number(row?.cost)]).toEqual(['failed', 0.25]);
  });

  it('prune drops the languages a store no longer shows, even of strings it uses', async () => {
    const { db, owner } = await seed();
    const translations = new TranslationDirectory(db);
    for (const lang of ['de', 'fr']) {
      await db.query(
        `insert into translations (owner, lang, content_hash, text, created_at)
         values ($1, $2, 'h', 'x', $3)`,
        [owner, lang, NOW],
      );
    }
    await translations.prune(owner, ['de'], ['h']);
    expect(await translations.translated(owner, 'de')).toEqual(new Set(['h']));
    expect(await translations.translated(owner, 'fr')).toEqual(new Set());
  });

  it('the sweep fails a lapsed job only at its last attempt and leaves a live one running', async () => {
    const { db, owner } = await seed();
    const translations = new TranslationDirectory(db);
    await jobRow(db, owner, { id: 'first', status: 'running', attempt: 1, leaseUntil: NOW });
    await jobRow(db, owner, {
      id: 'last',
      lang: 'fr',
      status: 'running',
      attempt: 2,
      leaseUntil: NOW,
    });
    await jobRow(db, owner, {
      id: 'live',
      lang: 'it',
      status: 'running',
      attempt: 2,
      leaseUntil: NOW + 5,
    });
    await translations.sweep(NOW + 1);
    expect(await statusOf(db, 'first', 'translation_jobs')).toMatchObject({ status: 'running' });
    expect(await statusOf(db, 'last', 'translation_jobs')).toMatchObject({ status: 'failed' });
    expect(await statusOf(db, 'live', 'translation_jobs')).toMatchObject({ status: 'running' });
  });
});
