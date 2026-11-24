import type { StoreConfig } from '@elisym/askr';
import type { StorefrontDirectory } from '../state/storefront';
import type { VerificationFailure } from './verification';

/** Proofs re-read per run: paced with the connectors' own site reads (3). */
const RECHECKS_PER_RUN = 20;

export interface SiteRecheckDeps {
  storefront: Pick<StorefrontDirectory, 'verifiedDue' | 'recordRecheck'>;
  /** The connector's site proof (7.4), on its own limiter. */
  proveSite: (
    origins: readonly string[],
    owner: string,
  ) => Promise<{ proven: string } | { failures: VerificationFailure[] }>;
  /** A store's config as this instance loaded it; undefined: not served here, left alone. */
  configFor: (owner: string) => StoreConfig | undefined;
  /** The stores this instance serves: only their proofs are read here. */
  servedOwners: () => readonly string[];
  now: () => number;
  log: (message: string) => void;
}

/** What a re-read means for the proof: kept, gone (the proof was removed), or a failed read. */
function outcomeOf(
  reason: VerificationFailure['reason'] | undefined,
): 'passed' | 'removed' | 'unreadable' {
  if (reason === undefined) {
    return 'passed';
  }
  return reason === 'not_found' || reason === 'not_configured' ? 'removed' : 'unreadable';
}

/**
 * Re-read the site proofs that are due (3, N19): a proof whose origin left the config, or whose
 * page no longer names the owner, goes at once; a page that could not be read counts, and the
 * third in a row ends the proof. Only stores this instance serves are checked.
 */
export async function recheckVerifiedOrigins(deps: SiteRecheckDeps): Promise<void> {
  const due = await deps.storefront.verifiedDue(deps.now(), RECHECKS_PER_RUN, deps.servedOwners());
  for (const { owner, origin } of due) {
    const config = deps.configFor(owner);
    if (config === undefined) {
      continue;
    }
    if (!config.origins.includes(origin)) {
      await deps.storefront.recordRecheck(owner, origin, 'removed', deps.now());
      continue;
    }
    try {
      const proof = await deps.proveSite([origin], owner);
      const reason = 'proven' in proof ? undefined : proof.failures[0]?.reason;
      await deps.storefront.recordRecheck(owner, origin, outcomeOf(reason), deps.now());
    } catch (error) {
      // Counted as a failed read: a check that keeps throwing ends the proof, never keeps it.
      deps.log(
        `site re-check of ${origin} failed: ${error instanceof Error ? error.message : 'unknown'}`,
      );
      await deps.storefront.recordRecheck(owner, origin, 'unreadable', deps.now());
    }
  }
}
