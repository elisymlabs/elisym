// @vitest-environment node
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PLAN_LANGUAGES } from '../src/lib/plan-languages';

const MIGRATIONS = readFileSync(
  new URL('../../askr-server/src/db/migrations.ts', import.meta.url),
  'utf8',
);

/** The storefront languages migration `0014` gives each plan: its default for Free, the rest by name. */
function migrationLanguages(): Record<string, number> {
  const start = MIGRATIONS.indexOf("id: '0014_storefront'");
  const end = MIGRATIONS.indexOf("id: '", start + 1);
  const sql = MIGRATIONS.slice(start, end === -1 ? undefined : end);
  const fallback = /storefront_languages integer not null default (\d+)/u.exec(sql);
  const numbers: Record<string, number> = { free: Number(fallback?.[1]) };
  const updates = sql.matchAll(
    /update tiers set [^;]*?storefront_languages = (\d+)[^;]*?where name = '([a-z]+)'/gu,
  );
  for (const [, count, name] of updates) {
    if (name !== undefined) {
      numbers[name] = Number(count);
    }
  }
  return numbers;
}

describe('the plan language caps (Q1)', () => {
  it('are the numbers the server migration sets', () => {
    const fromMigration = migrationLanguages();
    expect(Object.keys(fromMigration)).toHaveLength(5);
    expect(PLAN_LANGUAGES).toEqual(fromMigration);
  });
});
