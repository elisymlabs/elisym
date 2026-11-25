import Decimal from 'decimal.js-light';
import type { Db, Queryable } from '../db/db';
import { budgetWindow, utcDay } from './budget-window';

/** A dead job's reservation is charged in full this long after its lease ran out (5.8). */
export const JOB_RESERVATION_GRACE_SECS = 300;

export type JobKind = 'import' | 'translation';

/** One reservation of a job attempt (5.8). */
export interface JobAttempt {
  jobId: string;
  attempt: number;
  owner: string;
  kind: JobKind;
}

/**
 * The job budget (5.8): imports and translations spend from `tiers.job_budget_usd` per budget
 * month, apart from the chat budget, which they never touch. Each attempt reserves before a batch
 * of model calls and settles what it spent after; a dead attempt is charged its reservation in
 * full once its deadline passes. Amounts are decimals throughout.
 */
export class JobBudget {
  constructor(private readonly db: Db) {}

  /**
   * Reserve `amount` for an attempt's next batch, when the month has room (two jobs of one store
   * never both pass: today's row is locked first). False: no room, nothing reserved. An attempt
   * holds one reservation at a time: settle it before reserving the next batch.
   */
  async reserve(
    attempt: JobAttempt,
    amount: string,
    leaseUntil: number,
    now: number,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const day = utcDay(now);
      const today = await lockJobDay(tx, attempt.owner, day);
      const [tier] = await tx.query<{ job_budget_usd: string }>(
        'select t.job_budget_usd from stores s join tiers t on t.name = s.tier where s.owner = $1',
        [attempt.owner],
      );
      if (tier === undefined) {
        return false;
      }
      const window = await budgetWindow(tx, attempt.owner, now);
      const before = await tx.query<{ spent: string; reserved: string }>(
        'select spent, reserved from job_days where owner = $1 and day >= $2 and day < $3',
        [attempt.owner, window.startDay, day],
      );
      const used = before
        .reduce((total, row) => total.plus(row.spent).plus(row.reserved), new Decimal(0))
        .plus(today.spent)
        .plus(today.reserved);
      const wanted = new Decimal(amount);
      if (wanted.lessThanOrEqualTo(0) || used.plus(wanted).greaterThan(tier.job_budget_usd)) {
        return false;
      }
      const inserted = await tx.query(
        `insert into job_reservations (job_id, attempt, owner, kind, amount, day, deadline)
         values ($1, $2, $3, $4, $5, $6, $7)
         on conflict (job_id, attempt) do nothing returning 1`,
        [
          attempt.jobId,
          attempt.attempt,
          attempt.owner,
          attempt.kind,
          wanted.toString(),
          day,
          leaseUntil + JOB_RESERVATION_GRACE_SECS,
        ],
      );
      if (inserted.length === 0) {
        throw new Error(
          `job ${attempt.jobId} attempt ${attempt.attempt} already holds a reservation`,
        );
      }
      await tx.query('update job_days set reserved = $3 where owner = $1 and day = $2', [
        attempt.owner,
        day,
        today.reserved.plus(wanted).toString(),
      ]);
      return true;
    });
  }

  /** A renewed lease moves the open reservation's deadline with it, so a live batch is never swept (R7). */
  async extend(attempt: JobAttempt, leaseUntil: number, tx?: Queryable): Promise<void> {
    await (tx ?? this.db).query(
      'update job_reservations set deadline = $3 where job_id = $1 and attempt = $2',
      [attempt.jobId, attempt.attempt, leaseUntil + JOB_RESERVATION_GRACE_SECS],
    );
  }

  /**
   * Settle an attempt's reservation to what it spent (`reserved`: in full) and release the rest;
   * a no-op once settled (by the job or by the sweep). The amount charged.
   */
  async settle(
    attempt: Pick<JobAttempt, 'jobId' | 'attempt'>,
    spentUsd: string | 'reserved',
  ): Promise<string> {
    return this.db.transaction((tx) => settleIn(tx, attempt.jobId, attempt.attempt, spentUsd));
  }

  /** Charge every reservation past its deadline in full (a job that died, 5.8). */
  async sweep(now: number): Promise<number> {
    const due = await this.db.query<{ job_id: string; attempt: number }>(
      'select job_id, attempt from job_reservations where deadline <= $1',
      [now],
    );
    for (const row of due) {
      await this.db.transaction((tx) => settleIn(tx, row.job_id, row.attempt, 'reserved'));
    }
    return due.length;
  }

  /**
   * What the store's jobs may still spend this budget month: its tier's job budget less what
   * they spent and hold; '0' for a store with no tier, never negative.
   */
  async room(owner: string, now: number): Promise<string> {
    const [tier] = await this.db.query<{ job_budget_usd: string }>(
      'select t.job_budget_usd from stores s join tiers t on t.name = s.tier where s.owner = $1',
      [owner],
    );
    if (tier === undefined) {
      return '0';
    }
    const used = await this.used(owner, now);
    const left = new Decimal(tier.job_budget_usd).minus(used.spent).minus(used.reserved);
    return (left.isNegative() ? new Decimal(0) : left).toString();
  }

  /** What the store's jobs spent and hold in the current budget month. */
  async used(owner: string, now: number): Promise<{ spent: string; reserved: string }> {
    return this.db.transaction(async (tx) => {
      const window = await budgetWindow(tx, owner, now);
      const rows = await tx.query<{ spent: string; reserved: string }>(
        'select spent, reserved from job_days where owner = $1 and day >= $2',
        [owner, window.startDay],
      );
      return {
        spent: rows.reduce((total, row) => total.plus(row.spent), new Decimal(0)).toString(),
        reserved: rows.reduce((total, row) => total.plus(row.reserved), new Decimal(0)).toString(),
      };
    });
  }
}

async function lockJobDay(
  tx: Queryable,
  owner: string,
  day: number,
): Promise<{ spent: Decimal; reserved: Decimal }> {
  await tx.query(
    'insert into job_days (owner, day) values ($1, $2) on conflict (owner, day) do nothing',
    [owner, day],
  );
  const [row] = await tx.query<{ spent: string; reserved: string }>(
    'select spent, reserved from job_days where owner = $1 and day = $2 for update',
    [owner, day],
  );
  if (row === undefined) {
    throw new Error('job day row missing');
  }
  return { spent: new Decimal(row.spent), reserved: new Decimal(row.reserved) };
}

async function settleIn(
  tx: Queryable,
  jobId: string,
  attempt: number,
  spentUsd: string | 'reserved',
): Promise<string> {
  const [reservation] = await tx.query<{ owner: string; day: number; amount: string }>(
    'delete from job_reservations where job_id = $1 and attempt = $2 returning owner, day, amount',
    [jobId, attempt],
  );
  if (reservation === undefined) {
    return '0';
  }
  const day = await lockJobDay(tx, reservation.owner, reservation.day);
  const charged = spentUsd === 'reserved' ? new Decimal(reservation.amount) : new Decimal(spentUsd);
  await tx.query('update job_days set reserved = $3, spent = $4 where owner = $1 and day = $2', [
    reservation.owner,
    reservation.day,
    day.reserved.minus(reservation.amount).toString(),
    day.spent.plus(charged).toString(),
  ]);
  return charged.toString();
}
