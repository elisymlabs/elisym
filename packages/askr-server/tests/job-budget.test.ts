import { describe, expect, it } from 'vitest';
import { utcDay } from '../src/state/budget-window';
import { JOB_RESERVATION_GRACE_SECS, JobBudget } from '../src/state/job-budget';
import { NOW, stateWith, storeRecord, syntheticStore } from './fixtures';

async function setup(budget = '1') {
  const store = syntheticStore();
  const seeded = await stateWith([storeRecord(store)]);
  await seeded.db.query('update tiers set job_budget_usd = $1', [budget]);
  const jobs = new JobBudget(seeded.db);
  const attempt = (jobId: string, number = 1) => ({
    jobId,
    attempt: number,
    owner: store.owner,
    kind: 'import' as const,
  });
  return { store, seeded, jobs, attempt };
}

describe('the job budget (5.8)', () => {
  it('reserves within the month, settles to the spend and releases the rest', async () => {
    const { jobs, attempt, store } = await setup('1');
    expect(await jobs.reserve(attempt('a'), '0.6', NOW + 120, NOW)).toBe(true);
    expect(await jobs.reserve(attempt('b'), '0.5', NOW + 120, NOW)).toBe(false);
    expect(await jobs.settle(attempt('a'), '0.1')).toBe('0.1');
    expect(await jobs.used(store.owner, NOW)).toEqual({ spent: '0.1', reserved: '0' });
    expect(await jobs.reserve(attempt('b'), '0.5', NOW + 120, NOW)).toBe(true);
    // Settling twice (the job and the sweep) charges once.
    expect(await jobs.settle(attempt('b'), '0.5')).toBe('0.5');
    expect(await jobs.settle(attempt('b'), '0.5')).toBe('0');
    expect(await jobs.used(store.owner, NOW)).toEqual({ spent: '0.6', reserved: '0' });
    expect(await jobs.reserve(attempt('c'), '0.41', NOW + 120, NOW)).toBe(false);
    expect(await jobs.reserve(attempt('c'), '0.4', NOW + 120, NOW)).toBe(true);
  });

  it('never touches the chat budget', async () => {
    const { jobs, attempt, seeded } = await setup('1');
    await jobs.reserve(attempt('a'), '0.5', NOW + 120, NOW);
    await jobs.settle(attempt('a'), '0.5');
    const rows = await seeded.db.query('select * from store_days');
    expect(rows).toEqual([]);
    expect(await seeded.db.query('select * from reservations')).toEqual([]);
  });

  it('two jobs of one store cannot both pass the room check', async () => {
    const { jobs, attempt } = await setup('1');
    const results = await Promise.all([
      jobs.reserve(attempt('a'), '0.6', NOW + 120, NOW),
      jobs.reserve(attempt('b'), '0.6', NOW + 120, NOW),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('a dead attempt is charged in full past its deadline; a renewal moves the deadline', async () => {
    const { jobs, attempt, store } = await setup('1');
    await jobs.reserve(attempt('a'), '0.3', NOW + 120, NOW);
    expect(await jobs.sweep(NOW + 120 + JOB_RESERVATION_GRACE_SECS - 1)).toBe(0);
    await jobs.extend(attempt('a'), NOW + 600);
    expect(await jobs.sweep(NOW + 120 + JOB_RESERVATION_GRACE_SECS)).toBe(0);
    expect(await jobs.sweep(NOW + 600 + JOB_RESERVATION_GRACE_SECS)).toBe(1);
    expect(await jobs.used(store.owner, NOW)).toEqual({ spent: '0.3', reserved: '0' });
    // A re-claimed attempt reserves while the dead one's reservation waits (N20).
    await jobs.reserve(attempt('b', 1), '0.1', NOW + 120, NOW);
    expect(await jobs.reserve(attempt('b', 2), '0.1', NOW + 120, NOW)).toBe(true);
    await expect(jobs.reserve(attempt('b', 2), '0.1', NOW + 120, NOW)).rejects.toThrow(
      /already holds/,
    );
  });

  it('counts the current calendar month only, and a zero budget admits nothing', async () => {
    const { jobs, attempt, seeded, store } = await setup('1');
    await seeded.db.query('insert into job_days (owner, day, spent) values ($1, $2, 5)', [
      store.owner,
      utcDay(NOW) - 40,
    ]);
    expect(await jobs.reserve(attempt('a'), '0.9', NOW + 120, NOW)).toBe(true);
    const none = await setup('0');
    expect(await none.jobs.reserve(none.attempt('a'), '0.01', NOW + 120, NOW)).toBe(false);
  });

  it('an owner move carries the job days and reservations', async () => {
    const { jobs, attempt, seeded, store } = await setup('1');
    await jobs.reserve(attempt('a'), '0.2', NOW + 120, NOW);
    const moved = '8'.repeat(64);
    await seeded.db.query('update stores set owner = $2 where owner = $1', [store.owner, moved]);
    expect(await jobs.settle(attempt('a'), '0.1')).toBe('0.1');
    expect(await jobs.used(moved, NOW)).toEqual({ spent: '0.1', reserved: '0' });
  });
});
