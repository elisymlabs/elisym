import type { LlmMessage } from '@elisym/askr-agent';
import type { NostrEvent } from 'nostr-tools';

/** What a handoff click was: a product link opened, or an add to cart pressed. */
export type ClickKind = 'link' | 'cart';

export type StoreStatus = 'pending' | 'active' | 'suspended';

/** What an operator assigns a store (K18): limits only, no billing. */
export interface Tier {
  name: string;
  /** Asks per session per UTC day. */
  messagesPerSessionPerDay: number;
  /** Spend per store per budget period (the UTC calendar month, or a Stripe plan's month from its billing date), in USD as a decimal string: the plan's only spend limit. */
  monthlyBudgetUsd: string;
  /** Session tickets per store per minute (3). */
  ticketsPerStorePerMinute: number;
  /** Products indexed at most (9). */
  maxProducts: number;
  /** How often a connector syncs (7.4). */
  syncIntervalMinutes: number;
  /** Whether "by Askr" is shown. */
  branding: boolean;
}

export interface StoreRecord {
  /** O, hex. */
  owner: string;
  status: StoreStatus;
  /** A, hex. */
  assistant: string;
  /** A's secret key, decrypted from the database with the master key. */
  assistantSecretKey: Uint8Array;
  /** The server K, hex (1.1). */
  catalogKey: string;
  catalogSecretKey: Uint8Array;
  /** Absent only while `pending` (K19). */
  tier: Tier | undefined;
  /** The storefront slug, when set and not taken down (2.4). */
  storefrontSlug?: string;
  /** Set when the operator took the storefront down (2.6): its QR codes lead nowhere too. */
  storefrontTakenDown?: true;
}

/** A store this worker holds the lease on (5.8), with the lease's epoch. */
export interface LeasedStore {
  store: StoreRecord;
  epoch: number;
}

export interface SessionState {
  /** Changes whenever the (A, V) session is replaced, so a stale copy is told apart. */
  id: string;
  /** O: kept when A rotates, so the session's attempts stay tied to the store's lease (1.5, 5.8). */
  owner: string;
  assistant: string;
  visitor: string;
  /** Unix seconds: first message + 24 h (4.4). */
  sessionEnd: number;
  history: LlmMessage[];
  visitorMessages: string[];
  policyPassages: string[];
  allowedIds: string[];
}

export type AskState = 'queued' | 'running' | 'answered' | 'failed';

export interface AskRecord {
  state: AskState;
  attemptId: string;
  /** The owner's lease epoch the attempt was admitted under (5.8). */
  leaseEpoch: number;
  /** Unix milliseconds; 0 while `queued` (admission and start follow each other in one worker). */
  deadline: number;
  /** The exact answer rumor's wrap, re-published for a repeated `answered` ask (5.8). */
  answerWrap?: NostrEvent;
}

/**
 * A per-person limit across every session and store (anti-abuse): `key` is the client the
 * gateway put in the ticket (a keyed hash of the visitor's IP), `perDay` its asks per UTC day.
 * Over it, an ask is refused with `quota`, as the per-session limit.
 */
export interface ClientQuota {
  key: string;
  /**
   * The UTC day the asks count under: the day the ticket was issued (its signed `created_at`),
   * the day the key was made for, so a ticket issued before midnight cannot start a second count.
   */
  day: number;
  perDay: number;
  /**
   * A ticket a QR code opened (M13): the asks count per (client, store) against `perStore`
   * instead of `perDay`, and across stores against `total`.
   */
  entry?: { perStore: number; total: number };
}

/**
 * `superseded`: the caller's lease epoch is no longer current, its session was
 * replaced, or another attempt owns the record; the caller drops the ask
 * silently (the current holder answers it, 5.8).
 */
export type Admission =
  | {
      admitted: true;
      record: AskRecord;
      /** What the attempt reserved: the turn reservation, or less when the month has less left. */
      reservedUsd: string;
    }
  | { admitted: false; reason: 'quota' | 'budget' | 'superseded' };

/**
 * The server's state (9) on Postgres; every method is one transaction.
 * Ask transitions are conditional on the attempt id and on the store's lease
 * epoch, so an attempt of a worker that lost its lease changes nothing (5.8).
 */
export interface ServerState {
  store(owner: string): Promise<StoreRecord | undefined>;
  /**
   * Take or renew the leases on active stores that are free, expired or held
   * by `holder`, give up those whose store left `active` (5.8, K19), and
   * return what `holder` holds. A lease taken anew gets a new epoch.
   */
  acquireLeases(holder: string, now: number, ttlSecs: number): Promise<LeasedStore[]>;
  /** Give up every lease `holder` holds (shutdown). */
  releaseLeases(holder: string): Promise<void>;
  /**
   * The session for (A, V) of store O at `now`, started at `now` when there is
   * none or when the stored one ends within the end margin (4.4).
   */
  session(owner: string, assistant: string, visitor: string, now: number): Promise<SessionState>;
  /** The stored session for (A, V), if any, without starting one. */
  storedSession(assistant: string, visitor: string): Promise<SessionState | undefined>;
  /** Whether a rumor id was recorded within its TTL (5.8 dedup). */
  rumorSeen(rumorId: string, now: number): Promise<boolean>;
  /**
   * Record a rumor id for its TTL; false when it was already recorded within
   * it, so two copies read at once are taken once. Called only once the ask's
   * ticket checked out, so junk without a valid ticket never fills the dedup
   * set (5.8).
   */
  recordRumor(rumorId: string, now: number): Promise<boolean>;
  askRecord(session: SessionState, askId: string): Promise<AskRecord | undefined>;
  /**
   * Admit a new ask in one step (5.8): the quota checks (per session, and per
   * client when `client` is given) and the budget check, the reservation
   * (clipped to what is left of the month) and the `queued` record; a refusal writes nothing. Only under
   * the store's current lease epoch and only when the ask has no record yet
   * (`superseded` otherwise), so a stale holder never overwrites a live one.
   */
  admitAsk(
    session: SessionState,
    askId: string,
    reserveUsd: string,
    epoch: number,
    now: number,
    client?: ClientQuota,
  ): Promise<Admission>;
  /**
   * Re-run an ask whose record is `failed`, or `queued`/`running` under a dead
   * lease or past its deadline (5.8): in one step check the budget, reserve for
   * a new attempt and resolve what the superseded attempt still holds (`queued`
   * releases it, `running` converts it into spend in full). A retry counts
   * against the session quota like a new ask, so forced failures cannot buy
   * unlimited turns. `superseded` when the caller's epoch is not current, the
   * stored attempt is not `previousAttemptId` (the one the caller read), or
   * the record is live: `queued`/`running` under the current epoch before its
   * deadline.
   */
  retryAsk(
    session: SessionState,
    askId: string,
    previousAttemptId: string,
    reserveUsd: string,
    epoch: number,
    now: number,
    client?: ClientQuota,
  ): Promise<Admission>;
  /** Conditional transition `queued` (attempt, epoch) to `running`; false when superseded. */
  startAsk(
    session: SessionState,
    askId: string,
    attemptId: string,
    epoch: number,
    deadline: number,
  ): Promise<boolean>;
  /**
   * Conditional transition `running` (attempt, epoch) to `answered`, settling
   * spend to `spentUsd` and storing `session`'s new history in the same step.
   */
  answerAsk(
    session: SessionState,
    askId: string,
    attemptId: string,
    epoch: number,
    answerWrap: NostrEvent,
    spentUsd: string,
    now: number,
    /** The QR code the ask's ticket names: a first answer counts as its conversation (3). */
    src?: string,
  ): Promise<boolean>;
  /**
   * Conditional transition `running` (attempt, epoch) to `failed`, settling
   * spend to `spentUsd`. An attempt whose session was replaced meanwhile is
   * settled to `spentUsd` too, and false is returned (nothing to send).
   */
  failAsk(
    session: SessionState,
    askId: string,
    attemptId: string,
    epoch: number,
    spentUsd: string,
  ): Promise<boolean>;
  /**
   * Whether nothing is left of a store's monthly budget (reserved spend
   * counts), so no ticket is issued (3).
   */
  budgetExhausted(owner: string, now: number): Promise<boolean>;
  /** Count a handoff (advisory, 3): a product link opened, or an add to cart pressed. */
  countClick(owner: string, address: string, kind: ClickKind, now: number): Promise<void>;
  /** Record the origins a loaded config lists, each from when first seen (K21). */
  noteOrigins(owner: string, origins: readonly string[], now: number): Promise<void>;
  /** The owner a store embedded as `owner` moved to, if it did (K21). */
  movedTo(owner: string): Promise<string | undefined>;
  /**
   * Delete what has ended (5.8, K14): sessions past their end with their
   * history and ask records (resolving what their attempts still hold),
   * expired dedup ids and admin auth ids, and past days' session quotas.
   * Spend counters persist (usage, monthly budget).
   */
  sweep(now: number): Promise<void>;
}
