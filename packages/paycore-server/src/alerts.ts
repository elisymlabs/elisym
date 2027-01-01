/**
 * Operator alerts: a structured log line, and one open row per (store, kind)
 * in `alerts` that a repeat refreshes (message, last seen, count) until the
 * operator or the code that raised it clears it.
 */
import type { Queryable } from './db/db';
import { movedAway } from './state/move-rows';

/** The kinds the store supervisor and the holder's request handling raise. */
export const ALERT_KINDS = {
  /** A start refused by a check (lost history, prices, relays, RPCs, a webhook without its secret). */
  startRefused: 'start_refused',
  /** `MAX_FAILED_STARTS` starts in a row failed. */
  startFailed: 'start_failed',
  /** A running node stopped itself (a save refused, the fee config of another cluster). */
  nodeStopped: 'node_stopped',
  /** The relays offer buyers terms the ledger does not honour: the store runs `degraded`. */
  offerMismatch: 'offer_mismatch',
  /** A rail the store needs has no operator RPC: it runs without that rail, `degraded`. */
  railUnavailable: 'rail_unavailable',
  /** The store has a webhook URL and no secret: entries queue, nothing is sent; `degraded`. */
  webhookSecretMissing: 'webhook_secret_missing',
  /** The relays serve a store profile or payout list the server never made (R1). */
  drift: 'drift',
  /** A setup pass (an owner event, a config edit, an activation) failed for good. */
  setupFailed: 'setup_failed',
  /** The store's stored inbox relays are not all in the operator allowlist (P7): nothing is sent there. */
  inboxRelaysRefused: 'inbox_relays_refused',
  /** The store moved to a new owner key (one row per move, on the former owner). */
  moved: 'moved',
  /**
   * Another writer of the owner catalog repriced a product the store sells
   * by more than `FOREIGN_REPRICE_ALERT_BPS`, or more than
   * `FOREIGN_REPRICE_ALERT_COUNT` such reprices came within an hour (D2):
   * every catalog key sets PayCore prices.
   */
  foreignReprice: 'foreign_reprice',
} as const;

/** One foreign reprice the catalog watcher reported (merchant-node `ForeignReprice`, D2). */
export interface ForeignRepriceNotice {
  d: string;
  author: string;
  fromUsd: string;
  toUsd: string;
  reason: 'large_change' | 'many_reprices';
}

/**
 * The watcher's log line of a foreign reprice (merchant-node `startCatalogWatcher`):
 * `warning: <author> repriced <d> from <old> to <new> USD (<why>): ...`.
 */
const FOREIGN_REPRICE_LINE_RE =
  /^warning: ([0-9a-f]{64}) repriced ([A-Za-z0-9._:-]{1,128}) from ([0-9.]+) to ([0-9.]+) USD \((a large change|many reprices within an hour)\)/u;

/** A foreign reprice read back from the watcher's log line, or undefined for any other line. */
export function foreignRepriceFromLog(line: string): ForeignRepriceNotice | undefined {
  const match = FOREIGN_REPRICE_LINE_RE.exec(line);
  if (match === null) {
    return undefined;
  }
  const [, author, d, fromUsd, toUsd, why] = match;
  if (author === undefined || d === undefined || fromUsd === undefined || toUsd === undefined) {
    return undefined;
  }
  return {
    d,
    author,
    fromUsd,
    toUsd,
    reason: why === 'a large change' ? 'large_change' : 'many_reprices',
  };
}

/** Raise the D2 operator alert for a foreign reprice of `owner`'s store (one open row, refreshed per reprice). */
export async function raiseForeignRepriceAlert(
  db: Queryable,
  owner: string,
  reprice: ForeignRepriceNotice,
  options: AlertOptions = {},
): Promise<void> {
  const why =
    reprice.reason === 'large_change' ? 'a large change' : 'many foreign reprices within an hour';
  await raiseAlert(
    db,
    owner,
    ALERT_KINDS.foreignReprice,
    `${reprice.author} repriced ${reprice.d} from ${reprice.fromUsd} to ${reprice.toUsd} USD (${why}): every catalog key sets PayCore prices`,
    options,
  );
}

export interface AlertOptions {
  /** Seconds. */
  now?: number;
  /** Where the structured line goes. Default: stderr. */
  log?: (line: string) => void;
}

function nowSecs(): number {
  return Math.floor(Date.now() / 1000);
}

function defaultLog(line: string): void {
  console.error(line);
}

/**
 * Raise an alert for `owner` (or the whole server, `undefined`): log it and
 * open its row, or refresh the open row of the same owner and kind. An owner
 * that moved its store away only has stale runs left: their alerts are
 * logged and dropped (never mapped to the new owner).
 */
export async function raiseAlert(
  db: Queryable,
  owner: string | undefined,
  kind: string,
  message: string,
  options: AlertOptions = {},
): Promise<void> {
  const at = options.now ?? nowSecs();
  const log = options.log ?? defaultLog;
  if (owner !== undefined && (await movedAway(db, owner))) {
    log(JSON.stringify({ alert: kind, owner, message, dropped: 'moved' }));
    return;
  }
  log(JSON.stringify({ alert: kind, owner: owner ?? null, message }));
  await db.query(
    `insert into alerts (owner, kind, message, created_at, last_seen_at)
     values ($1, $2, $3, $4, $4)
     on conflict ((coalesce(owner, '')), kind) where cleared_at is null
     do update set message = excluded.message, last_seen_at = excluded.last_seen_at,
       count = alerts.count + 1`,
    [owner ?? null, kind, message, at],
  );
}

/**
 * Clear the open alert of `owner` and `kind`; true when one was open. For an
 * owner that moved its store away nothing is cleared (logged and dropped):
 * its `moved` alert stays for the operator.
 */
export async function clearAlert(
  db: Queryable,
  owner: string | undefined,
  kind: string,
  options: AlertOptions = {},
): Promise<boolean> {
  if (owner !== undefined && (await movedAway(db, owner))) {
    (options.log ?? defaultLog)(JSON.stringify({ clear: kind, owner, dropped: 'moved' }));
    return false;
  }
  const cleared = await db.query(
    `update alerts set cleared_at = $3
     where coalesce(owner, '') = coalesce($1::text, '') and kind = $2 and cleared_at is null
     returning id`,
    [owner ?? null, kind, options.now ?? nowSecs()],
  );
  return cleared.length > 0;
}
