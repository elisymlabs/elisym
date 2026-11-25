/**
 * Storefront languages besides the catalog's each plan translates (Q1), as migration `0014` of
 * `packages/askr-server/src/db/migrations.ts` sets them; the server applies its own number and
 * ignores the rest; a test reads the migration and keeps the two equal. Enterprise is set by
 * the operator: no number here, nothing flagged.
 */
export const PLAN_LANGUAGES: Readonly<Record<string, number>> = {
  free: 1,
  starter: 3,
  growth: 5,
  pro: 8,
  scale: 8,
};
