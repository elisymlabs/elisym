import { LlmError } from '@elisym/askr-agent';
import Decimal from 'decimal.js-light';

/** How often a running job (an import, a translation) renews its lease (5.3, 7). */
export const JOB_RENEW_MS = 30_000;

/**
 * Keep a running job's lease (5.3, R7): every `JOB_RENEW_MS` renew it (and, in the same
 * transaction, its job budget reservation's deadline); `lost()` turns true once a renewal finds
 * the lease gone, and the job then stops without writing. `stop()` ends the renewals.
 */
export function keepLease(
  renew: (now: number) => Promise<boolean>,
  now: () => number,
  log: (message: string) => void,
  everyMs: number = JOB_RENEW_MS,
): { lost: () => boolean; stop: () => void } {
  let lost = false;
  const timer = setInterval(() => {
    renew(now()).then(
      (held) => {
        if (!held) {
          lost = true;
        }
      },
      (error: unknown) =>
        log(`lease renewal failed: ${error instanceof Error ? error.message : 'unknown'}`),
    );
  }, everyMs);
  return { lost: () => lost, stop: () => clearInterval(timer) };
}

/**
 * What one paid model call charges (5.8): its own price, or, when it failed, the price the error
 * carries; nothing when the provider answered with an HTTP error status and no price (it refused
 * the request before generating: a 401, 429 or 529 is not billed); the whole reservation when the
 * price is not known (a network error or a timeout after the request was sent: the provider may
 * have billed it). A known price is charged in full even when it is above the reservation (the
 * reservation is an estimate; the budget must hold what was really paid), and the caller logs it.
 */
export function chargeOf(
  outcome: { cost: Decimal } | { error: unknown },
  reserved: Decimal,
): Decimal {
  let cost: Decimal = reserved;
  if ('cost' in outcome) {
    cost = outcome.cost;
  } else if (outcome.error instanceof LlmError && outcome.error.cost !== undefined) {
    cost = outcome.error.cost;
  } else if (outcome.error instanceof LlmError && outcome.error.status !== undefined) {
    cost = new Decimal(0);
  }
  return cost;
}
