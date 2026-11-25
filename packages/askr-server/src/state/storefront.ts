import { createHash, randomBytes } from 'node:crypto';
import { STOREFRONT_ORIGIN, foldFieldName } from '@elisym/askr';
import type { NostrEvent } from 'nostr-tools';
import type { Db, Queryable } from '../db/db';
import { UPLOAD_UNUSED_SECS } from '../media/uploads';
import type { SchemaReading, StoredSchema } from '../worker/schema';

const DAY_SECS = 24 * 60 * 60;
/** A slug a store let go after real use stays its owner's this long (N6). */
export const SLUG_HOLD_SECS = 365 * DAY_SECS;
/** Only a slug live this long is held at all; one renamed away sooner is freed (R3). */
export const SLUG_MIN_LIVE_SECS = 30 * DAY_SECS;
/** A store with no sign of life this long loses its slug, held for its owner (S3). */
export const SLUG_IDLE_SECS = 90 * DAY_SECS;
/** Held slugs per store; a further one sends the oldest into quarantine (N14). */
export const MAX_HELD_SLUGS = 3;
/** Slug claims and changes per store per UTC day, and renames per calendar month (2.4, R3). */
export const SLUG_CHANGES_PER_DAY = 3;
export const SLUG_RENAMES_PER_MONTH = 3;
/** `storefront_active_at` is written at most this often per store (S3). */
const ACTIVE_THROTTLE_SECS = 60 * 60;
/**
 * Slug changes are kept this long: the longest window they are counted in is a calendar month
 * (R3), plus a margin.
 */
const SLUG_CHANGES_KEEP_SECS = 40 * DAY_SECS;
const SLUG_LOCK_ID = 7_301_998;
/**
 * The advisory lock class of a store's schema publish (4.5): with the store's hash as the second
 * key, so two saves of one store at once cannot date their events the same second.
 */
export const SCHEMA_LOCK_CLASS = 7_301_997;

/** The store's half of its schema lock: a 32-bit integer of its owner's hash. */
export function schemaLockKey(owner: string): number {
  return createHash('sha256').update(owner).digest().readInt32BE(0);
}
/** A site proof is read again this often, and a failed read retried this often (N19). */
export const VERIFIED_RECHECK_SECS = 7 * DAY_SECS;
/** Reports of a page (reason and a hashed address) are kept this long (2.6, privacy). */
export const REPORT_KEEP_SECS = 90 * DAY_SECS;
export const VERIFIED_RETRY_SECS = DAY_SECS;
/** Failed reads in a row that end a proof: a short outage never breaks printed codes (N19). */
export const MAX_VERIFIED_FAILURES = 3;

export const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/;
/**
 * Slugs nobody may take (2.4): our own names and paths, and words a page could pose as a bank or
 * a payment service with.
 */
export const RESERVED_SLUGS: readonly string[] = [
  'askr',
  'elisym',
  'admin',
  'api',
  'app',
  's',
  'q',
  'www',
  'help',
  'support',
  'login',
  'signin',
  'pay',
  'payment',
  'payments',
  'checkout',
  'bank',
  'banking',
  'wallet',
  'paypal',
  'stripe',
  'visa',
  'mastercard',
  'amex',
  'secure',
  'verify',
  'account',
  'billing',
  'official',
];

export type SlugRefusal =
  | 'invalid'
  | 'reserved'
  | 'taken'
  | 'held'
  | 'confusable'
  | 'daily_limit'
  | 'monthly_limit';

/** What a public slug names (2.5): a live store, a store that moved off it, or nothing. */
export type SlugLookup =
  | { state: 'live'; owner: string; takenDown: boolean }
  | { state: 'moved'; owner: string; to: string };

/** A store's slug and the ones it holds (2.4), for its admin. */
export interface SlugState {
  slug: string | null;
  setAt: number | null;
  takenDown: boolean;
  held: { slug: string; releasedAt: number; quarantinedUntil: number | null }[];
}

/** A plan's storefront numbers (Q1), beside its chat limits. */
export interface StorefrontLimits {
  maxQrCodes: number;
  /** Translated languages beyond the catalog's own. */
  storefrontLanguages: number;
  /** The import and translation job budget per month, USD as a decimal string (5.8). */
  jobBudgetUsd: string;
  mediaBytes: number;
}

interface LimitsRow extends Record<string, unknown> {
  max_qr_codes: number;
  storefront_languages: number;
  job_budget_usd: string;
  media_bytes: number;
}

function limitsOf(row: LimitsRow): StorefrontLimits {
  return {
    maxQrCodes: row.max_qr_codes,
    storefrontLanguages: row.storefront_languages,
    jobBudgetUsd: row.job_budget_usd,
    mediaBytes: row.media_bytes,
  };
}

/** A QR code as its admin lists it (3). */
export interface QrCodeView {
  id: string;
  label: string;
  createdAt: number;
  archivedAt: number | null;
  opens: number;
  conversations: number;
}

/** A QR code id: 8 base32 characters, printed on paper for good (3). */
export const QR_CODE_ID_RE = /^[a-z2-7]{8}$/;
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

function qrCodeId(): string {
  return [...randomBytes(8)].map((byte) => BASE32[byte % 32] ?? 'a').join('');
}

/** A slug's storefront page (2.3). */
export function storefrontBaseOf(slug: string): string {
  return `${STOREFRONT_ORIGIN}/s/${slug}`;
}

/** The form two slugs are compared in for lookalikes: hyphens do not count (2.4). */
export function slugSkeleton(slug: string): string {
  return slug.replaceAll('-', '');
}

/** Why a slug can never be taken, whoever asks: its form, a reserved word, a denied pattern. */
export function slugFormRefusal(
  slug: string,
  denylist: readonly string[],
): 'invalid' | 'reserved' | undefined {
  if (!SLUG_RE.test(slug)) {
    return 'invalid';
  }
  const skeleton = slugSkeleton(slug);
  if (RESERVED_SLUGS.some((word) => slugSkeleton(word) === skeleton)) {
    return 'reserved';
  }
  // A pattern of hyphens alone has an empty skeleton, which every slug would contain.
  return denylist.some((pattern) => {
    const denied = slugSkeleton(pattern);
    return denied.length > 0 && skeleton.includes(denied);
  })
    ? 'reserved'
    : undefined;
}

function monthStart(now: number): number {
  const date = new Date(now * 1000);
  return Math.floor(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1) / 1000);
}

function isEvent(value: unknown): value is NostrEvent {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const record: Record<string, unknown> = { ...value };
  return (
    typeof record.id === 'string' &&
    typeof record.pubkey === 'string' &&
    typeof record.created_at === 'number' &&
    typeof record.kind === 'number' &&
    Array.isArray(record.tags) &&
    typeof record.content === 'string' &&
    typeof record.sig === 'string'
  );
}

/**
 * The storefront's state in the database (2, 3, 4.1): a store's schema memory (sticky
 * strict names and the last valid schema), its slug and QR codes.
 */
export class StorefrontDirectory {
  constructor(private readonly db: Db) {}

  /** The storefront numbers of a tier (Q1); undefined for an unknown tier. */
  async tierLimits(name: string): Promise<StorefrontLimits | undefined> {
    const [row] = await this.db.query<LimitsRow>(
      'select max_qr_codes, storefront_languages, job_budget_usd, media_bytes from tiers where name = $1',
      [name],
    );
    return row === undefined ? undefined : limitsOf(row);
  }

  /** The storefront numbers of the store's tier; undefined while it has none (pending). */
  async storeLimits(owner: string): Promise<StorefrontLimits | undefined> {
    const [row] = await this.db.query<LimitsRow>(
      `select t.max_qr_codes, t.storefront_languages, t.job_budget_usd, t.media_bytes
       from stores s join tiers t on t.name = s.tier where s.owner = $1`,
      [owner],
    );
    return row === undefined ? undefined : limitsOf(row);
  }

  /** Change the storefront numbers given; the rest stay. False for an unknown tier. */
  async setTierLimits(name: string, limits: Partial<StorefrontLimits>): Promise<boolean> {
    const rows = await this.db.query(
      `update tiers set
         max_qr_codes = coalesce($2, max_qr_codes),
         storefront_languages = coalesce($3, storefront_languages),
         job_budget_usd = coalesce($4::numeric, job_budget_usd),
         media_bytes = coalesce($5, media_bytes)
       where name = $1 returning 1`,
      [
        name,
        limits.maxQrCodes ?? null,
        limits.storefrontLanguages ?? null,
        limits.jobBudgetUsd ?? null,
        limits.mediaBytes ?? null,
      ],
    );
    return rows.length > 0;
  }

  /**
   * Run `work` holding the store's schema lock (4.5), in a short transaction its writes go
   * through (`tx`): the store's strict names change by one request at a time, on every
   * instance. Never waits: `busy` when another request holds it (409 `schema_busy`).
   */
  async withSchemaLock<Result>(
    owner: string,
    work: (tx: Queryable) => Promise<Result>,
  ): Promise<{ busy: true } | { busy: false; result: Result }> {
    return this.db.transaction(async (tx) => {
      const [lock] = await tx.query<{ locked: boolean }>(
        'select pg_try_advisory_xact_lock($1, $2) as locked',
        [SCHEMA_LOCK_CLASS, schemaLockKey(owner)],
      );
      if (lock?.locked !== true) {
        return { busy: true as const };
      }
      return { busy: false as const, result: await work(tx) };
    });
  }

  /** What the database remembers of a store's schema (4.1). */
  async storedSchema(owner: string, db: Queryable = this.db): Promise<StoredSchema> {
    const names = await db.query<{ name: string }>(
      'select name from schema_strict_names where owner = $1 order by name',
      [owner],
    );
    const [row] = await db.query<{ catalog_key: string; event: unknown }>(
      'select catalog_key, event from store_schema_last_valid where owner = $1',
      [owner],
    );
    const event: unknown = typeof row?.event === 'string' ? JSON.parse(row.event) : row?.event;
    return {
      stickyStrictNames: names.map((entry) => entry.name),
      ...(row !== undefined && isEvent(event)
        ? { lastValid: { catalogKey: row.catalog_key, event } }
        : {}),
    };
  }

  /**
   * Persist what a reload newly accepted (4.1): the newest valid schema, kept only when it is
   * newer than the stored one of the same key (or the key changed), and new strict names.
   */
  async recordSchema(owner: string, catalogKey: string, reading: SchemaReading): Promise<void> {
    await this.db.transaction(async (tx) => {
      const { accepted } = reading;
      if (accepted !== undefined) {
        await tx.query(
          `insert into store_schema_last_valid (owner, catalog_key, event, created_at)
           values ($1, $2, $3::jsonb, $4)
           on conflict (owner) do update set catalog_key = $2, event = $3::jsonb, created_at = $4
           where store_schema_last_valid.catalog_key <> $2
              or store_schema_last_valid.created_at < $4`,
          [owner, catalogKey, JSON.stringify(accepted), accepted.created_at],
        );
      }
      for (const name of reading.newStrictNames) {
        await tx.query(
          `insert into schema_strict_names (owner, name) values ($1, $2)
           on conflict do nothing`,
          [owner, name],
        );
      }
    });
  }

  async slugState(owner: string, now: number): Promise<SlugState> {
    const [row] = await this.db.query<{
      slug: string | null;
      slug_set_at: number | null;
      storefront_takedown_at: number | null;
    }>('select slug, slug_set_at, storefront_takedown_at from stores where owner = $1', [owner]);
    const held = await this.db.query<{
      slug: string;
      released_at: number;
      quarantined_until: number | null;
    }>(
      `select slug, released_at, quarantined_until from slug_history
       where owner = $1 and (released_at > $2 or quarantined_until > $3)
       order by released_at`,
      [owner, now - SLUG_HOLD_SECS, now],
    );
    return {
      slug: row?.slug ?? null,
      setAt: row?.slug_set_at ?? null,
      takenDown: (row?.storefront_takedown_at ?? null) !== null,
      held: held.map((entry) => ({
        slug: entry.slug,
        releasedAt: entry.released_at,
        quarantinedUntil: entry.quarantined_until,
      })),
    };
  }

  /** The operator's denied patterns (2.4). */
  async denylist(): Promise<string[]> {
    const rows = await this.db.query<{ pattern: string }>(
      'select pattern from slug_denylist order by pattern',
    );
    return rows.map((row) => row.pattern);
  }

  async denySlugPattern(pattern: string): Promise<void> {
    await this.db.query('insert into slug_denylist (pattern) values ($1) on conflict do nothing', [
      pattern,
    ]);
  }

  async allowSlugPattern(pattern: string): Promise<boolean> {
    const rows = await this.db.query('delete from slug_denylist where pattern = $1 returning 1', [
      pattern,
    ]);
    return rows.length > 0;
  }

  /**
   * Claim or change a store's slug (2.4). The merchant's way is limited per day and month
   * (`limited`); the operator's (`rename`) is not. A slug held for this store is taken back; a
   * slug held for another, quarantined, live elsewhere or a lookalike of one is refused.
   */
  async setSlug(
    owner: string,
    slug: string,
    now: number,
    options: { limited: boolean },
  ): Promise<{ ok: true; previous: string | null } | { ok: false; reason: SlugRefusal }> {
    const form = slugFormRefusal(slug, await this.denylist());
    if (form !== undefined) {
      return { ok: false, reason: form };
    }
    return this.db.transaction(async (tx) => {
      await tx.query('select pg_advisory_xact_lock($1)', [SLUG_LOCK_ID]);
      const [current] = await tx.query<{ slug: string | null; slug_set_at: number | null }>(
        'select slug, slug_set_at from stores where owner = $1 for update',
        [owner],
      );
      if (current === undefined) {
        return { ok: false as const, reason: 'invalid' as const };
      }
      if (current.slug === slug) {
        return { ok: true as const, previous: slug };
      }
      if (options.limited) {
        const refusal = await this.changeLimit(tx, owner, current.slug !== null, now);
        if (refusal !== undefined) {
          return { ok: false as const, reason: refusal };
        }
      }
      const conflict = await this.conflictOf(tx, owner, slug, now);
      if (conflict !== undefined) {
        return { ok: false as const, reason: conflict };
      }
      // Taken back from this store's own hold: the history row goes, and the slug keeps the time
      // it was first set, so a long-used slug renamed away again is held, not freed (R3).
      const [heldBack] = await tx.query<{ slug_set_at: number | null }>(
        'delete from slug_history where slug = $1 and owner = $2 returning slug_set_at',
        [slug, owner],
      );
      if (current.slug !== null) {
        await this.release(tx, owner, current.slug, current.slug_set_at, now, slug);
      }
      await tx.query(
        `update stores set slug = $2, slug_set_at = $4,
           storefront_active_at = greatest(coalesce(storefront_active_at, 0), $3)
         where owner = $1`,
        [owner, slug, now, heldBack?.slug_set_at ?? now],
      );
      // Only the merchant's own changes count against its caps: an operator rename does not.
      if (options.limited) {
        await tx.query('insert into slug_changes (owner, kind, changed_at) values ($1, $2, $3)', [
          owner,
          current.slug === null ? 'claim' : 'rename',
          now,
        ]);
      }
      return { ok: true as const, previous: current.slug };
    });
  }

  /**
   * The slug is let go (held as a rename would be): by the merchant (`limited`, counted like a
   * rename, so release and claim cannot cycle past the monthly cap) or by the idle sweep
   * (`idleBefore`: only while the store's last sign of life is still before it, read under the
   * lock, so a slug set or touched since the sweep picked the store stays). False when there was
   * none, the store is no longer idle, or the merchant's cap is reached.
   */
  async releaseSlug(
    owner: string,
    now: number,
    options: { limited: boolean; idleBefore?: number } = { limited: false },
  ): Promise<{ released: boolean; refusal?: 'daily_limit' | 'monthly_limit' }> {
    return this.db.transaction(async (tx) => {
      await tx.query('select pg_advisory_xact_lock($1)', [SLUG_LOCK_ID]);
      const [current] = await tx.query<{
        slug: string | null;
        slug_set_at: number | null;
        active_at: number;
      }>(
        `select slug, slug_set_at, coalesce(storefront_active_at, slug_set_at, 0) as active_at
         from stores where owner = $1 for update`,
        [owner],
      );
      if (current?.slug === null || current === undefined) {
        return { released: false };
      }
      if (options.idleBefore !== undefined && current.active_at >= options.idleBefore) {
        return { released: false };
      }
      if (options.limited) {
        const refusal = await this.changeLimit(tx, owner, true, now);
        if (refusal !== undefined) {
          return { released: false, refusal };
        }
      }
      await this.release(tx, owner, current.slug, current.slug_set_at, now, null);
      await tx.query('update stores set slug = null, slug_set_at = null where owner = $1', [owner]);
      // Only the merchant's own release counts against its caps: the idle sweep's does not.
      if (options.limited) {
        await tx.query('insert into slug_changes (owner, kind, changed_at) values ($1, $2, $3)', [
          owner,
          'release',
          now,
        ]);
      }
      return { released: true };
    });
  }

  /**
   * The operator frees a slug at once (2.4): out of hold or quarantine, or off the store using
   * it, never held. The store it was taken from, if any.
   */
  async operatorReleaseSlug(slug: string): Promise<{ freed: boolean; owner?: string }> {
    return this.db.transaction(async (tx) => {
      await tx.query('select pg_advisory_xact_lock($1)', [SLUG_LOCK_ID]);
      const history = await tx.query('delete from slug_history where slug = $1 returning 1', [
        slug,
      ]);
      const live = await tx.query<{ owner: string }>(
        'update stores set slug = null, slug_set_at = null where slug = $1 returning owner',
        [slug],
      );
      const [first] = live;
      return {
        freed: history.length > 0 || first !== undefined,
        ...(first === undefined ? {} : { owner: first.owner }),
      };
    });
  }

  async setTakedown(owner: string, takenDown: boolean, now: number): Promise<boolean> {
    const rows = await this.db.query(
      'update stores set storefront_takedown_at = $2 where owner = $1 returning 1',
      [owner, takenDown ? now : null],
    );
    return rows.length > 0;
  }

  /**
   * A sign that someone runs the store (S3): a storefront answer, a QR code open, an admin
   * action. Written at most once an hour per store.
   */
  async touchStorefront(owner: string, now: number): Promise<void> {
    await this.db.query(
      `update stores set storefront_active_at = $2
       where owner = $1 and slug is not null
         and (storefront_active_at is null or storefront_active_at <= $3)`,
      [owner, now, now - ACTIVE_THROTTLE_SECS],
    );
  }

  /** What a public slug names (2.5); undefined: nothing (unknown, freed or quarantined). */
  async lookupSlug(slug: string, now: number): Promise<SlugLookup | undefined> {
    const [live] = await this.db.query<{ owner: string; storefront_takedown_at: number | null }>(
      'select owner, storefront_takedown_at from stores where slug = $1',
      [slug],
    );
    if (live !== undefined) {
      return { state: 'live', owner: live.owner, takenDown: live.storefront_takedown_at !== null };
    }
    const [held] = await this.db.query<{ owner: string; current: string | null }>(
      `select h.owner, s.slug as current from slug_history h join stores s on s.owner = h.owner
       where h.slug = $1 and h.quarantined_until is null and h.released_at > $2`,
      [slug, now - SLUG_HOLD_SECS],
    );
    return held?.current === null || held?.current === undefined
      ? undefined
      : { state: 'moved', owner: held.owner, to: held.current };
  }

  /**
   * The storefront's periodic cleanup: slugs of idle stores are released (held for their
   * owner, S3), holds and quarantines past their year end, past days' QR open dedupe and
   * QR ask counters go. The owners whose slug was released.
   */
  async sweep(now: number): Promise<string[]> {
    const idleBefore = now - SLUG_IDLE_SECS;
    const idle = await this.db.query<{ owner: string }>(
      `select owner from stores
       where slug is not null and coalesce(storefront_active_at, slug_set_at, 0) < $1`,
      [idleBefore],
    );
    const released: string[] = [];
    for (const { owner } of idle) {
      // Idleness is read again under the lock: the store may have set or used its slug since.
      if ((await this.releaseSlug(owner, now, { limited: false, idleBefore })).released) {
        released.push(owner);
      }
    }
    await this.db.query('delete from slug_changes where changed_at <= $1', [
      now - SLUG_CHANGES_KEEP_SECS,
    ]);
    await this.db.query(
      `delete from slug_history
       where released_at <= $1 and (quarantined_until is null or quarantined_until <= $2)`,
      [now - SLUG_HOLD_SECS, now],
    );
    // Uploads no pending import holds, a day after they came (5.6): an applied, discarded,
    // expired or failed import lets its files go.
    await this.db.query(
      `delete from blobs b where b.kind = 'upload' and b.created_at <= $1
         and not exists (select 1 from imports i where b.id = any(i.uploads)
                         and i.status in ('queued', 'running', 'ready'))`,
      [now - UPLOAD_UNUSED_SECS],
    );
    const today = Math.floor(now / DAY_SECS);
    await this.db.query('delete from qr_code_open_ips where day < $1', [today - 1]);
    await this.db.query('delete from ip_store_days where day < $1', [today - 1]);
    await this.db.query('delete from storefront_reports where created_at <= $1', [
      now - REPORT_KEEP_SECS,
    ]);
    return released;
  }

  /**
   * Why the merchant may not change the slug now: the daily or monthly cap (2.4, R3). Renames
   * and releases count against the month; a first claim does not.
   */
  private async changeLimit(
    tx: Queryable,
    owner: string,
    countsMonthly: boolean,
    now: number,
  ): Promise<'daily_limit' | 'monthly_limit' | undefined> {
    const [counts] = await tx.query<{ today: number; month: number }>(
      `select
         count(*) filter (where changed_at >= $2)::int as today,
         count(*) filter (where kind in ('rename', 'release') and changed_at >= $3)::int as month
       from slug_changes where owner = $1`,
      [owner, Math.floor(now / DAY_SECS) * DAY_SECS, monthStart(now)],
    );
    if ((counts?.today ?? 0) >= SLUG_CHANGES_PER_DAY) {
      return 'daily_limit';
    }
    return countsMonthly && (counts?.month ?? 0) >= SLUG_RENAMES_PER_MONTH
      ? 'monthly_limit'
      : undefined;
  }

  /** Why `slug` is not free for `owner`: live elsewhere, held for another, quarantined, a lookalike. */
  private async conflictOf(
    tx: Queryable,
    owner: string,
    slug: string,
    now: number,
  ): Promise<'taken' | 'held' | 'confusable' | undefined> {
    const [live] = await tx.query('select 1 from stores where slug = $1', [slug]);
    if (live !== undefined) {
      return 'taken';
    }
    const [history] = await tx.query<{ owner: string; quarantined_until: number | null }>(
      `select owner, quarantined_until from slug_history
       where slug = $1 and (released_at > $2 or quarantined_until > $3)`,
      [slug, now - SLUG_HOLD_SECS, now],
    );
    if (history !== undefined && (history.owner !== owner || history.quarantined_until !== null)) {
      return 'held';
    }
    const skeleton = slugSkeleton(slug);
    const [lookalike] = await tx.query(
      `select 1 from stores where owner <> $1 and replace(slug, '-', '') = $2
       union all
       select 1 from slug_history where owner <> $1 and replace(slug, '-', '') = $2
         and (released_at > $3 or quarantined_until > $4)
       limit 1`,
      [owner, skeleton, now - SLUG_HOLD_SECS, now],
    );
    return lookalike === undefined ? undefined : 'confusable';
  }

  /**
   * A slug leaves its store (rename, release, idle): held for a year when it was live for 30
   * days, else freed at once (R3); past the hold cap the oldest hold is quarantined (N14).
   */
  private async release(
    tx: Queryable,
    owner: string,
    slug: string,
    setAt: number | null,
    now: number,
    movedTo: string | null,
  ): Promise<void> {
    if (setAt === null || now - setAt < SLUG_MIN_LIVE_SECS) {
      return;
    }
    // `moved_to` is kept for the operator's eyes only: `{moved}` answers the store's current slug
    // (`lookupSlug`), which follows later renames too, so nothing reads it.
    await tx.query(
      `insert into slug_history (slug, owner, released_at, moved_to, quarantined_until, slug_set_at)
       values ($1, $2, $3, $4, null, $5)
       on conflict (slug) do update set owner = $2, released_at = $3, moved_to = $4,
         quarantined_until = null, slug_set_at = $5`,
      [slug, owner, now, movedTo, setAt],
    );
    const held = await tx.query<{ slug: string; released_at: number }>(
      `select slug, released_at from slug_history
       where owner = $1 and quarantined_until is null and released_at > $2
       order by released_at, slug`,
      [owner, now - SLUG_HOLD_SECS],
    );
    for (const entry of held.slice(0, Math.max(0, held.length - MAX_HELD_SLUGS))) {
      await tx.query('update slug_history set quarantined_until = $2 where slug = $1', [
        entry.slug,
        entry.released_at + SLUG_HOLD_SECS,
      ]);
    }
  }

  /** A store's QR codes (3), each with its opens and conversations since `since`. */
  async qrCodes(owner: string, since: number): Promise<QrCodeView[]> {
    const rows = await this.db.query<{
      id: string;
      label: string;
      created_at: number;
      archived_at: number | null;
      opens: number;
      conversations: number;
    }>(
      `select c.id, c.label, c.created_at, c.archived_at,
         coalesce(sum(d.opens), 0)::int as opens,
         coalesce(sum(d.conversations), 0)::int as conversations
       from qr_codes c left join qr_code_days d on d.qr_code_id = c.id and d.day >= $2
       where c.owner = $1
       group by c.id order by c.created_at, c.id`,
      [owner, Math.floor(since / DAY_SECS)],
    );
    return rows.map((row) => ({
      id: row.id,
      label: row.label,
      createdAt: row.created_at,
      archivedAt: row.archived_at,
      opens: row.opens,
      conversations: row.conversations,
    }));
  }

  /** A new QR code, or `limit` when the plan's active codes are all taken (Q1). */
  async createQrCode(
    owner: string,
    label: string,
    max: number,
    now: number,
  ): Promise<{ id: string } | 'limit'> {
    return this.db.transaction(async (tx) => {
      // One store's creations queue up, so two at once cannot both pass the count.
      await tx.query('select 1 from stores where owner = $1 for update', [owner]);
      if ((await this.activeQrCodes(tx, owner)) >= max) {
        return 'limit' as const;
      }
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const id = qrCodeId();
        const inserted = await tx.query(
          `insert into qr_codes (id, owner, label, created_at) values ($1, $2, $3, $4)
           on conflict (id) do nothing returning 1`,
          [id, owner, label, now],
        );
        if (inserted.length > 0) {
          return { id };
        }
      }
      throw new Error('no free QR code id');
    });
  }

  async renameQrCode(owner: string, id: string, label: string): Promise<boolean> {
    const rows = await this.db.query(
      'update qr_codes set label = $3 where id = $1 and owner = $2 returning 1',
      [id, owner, label],
    );
    return rows.length > 0;
  }

  /**
   * Archive a code (its prints show "not active") or bring it back, within the plan's count.
   * `missing` for a code that is not the store's.
   */
  async setQrCodeArchived(
    owner: string,
    id: string,
    archived: boolean,
    max: number,
    now: number,
  ): Promise<'ok' | 'missing' | 'limit'> {
    return this.db.transaction(async (tx) => {
      await tx.query('select 1 from stores where owner = $1 for update', [owner]);
      const [code] = await tx.query<{ archived_at: number | null }>(
        'select archived_at from qr_codes where id = $1 and owner = $2',
        [id, owner],
      );
      if (code === undefined) {
        return 'missing' as const;
      }
      if (!archived && code.archived_at !== null && (await this.activeQrCodes(tx, owner)) >= max) {
        return 'limit' as const;
      }
      await tx.query('update qr_codes set archived_at = $3 where id = $1 and owner = $2', [
        id,
        owner,
        archived ? (code.archived_at ?? now) : null,
      ]);
      return 'ok' as const;
    });
  }

  /** The store a code belongs to while it is active; undefined for unknown or archived ids. */
  async activeQrCode(id: string): Promise<{ owner: string } | undefined> {
    const [row] = await this.db.query<{ owner: string }>(
      'select owner from qr_codes where id = $1 and archived_at is null',
      [id],
    );
    return row;
  }

  /**
   * Count an open at the redirect (3): once per IP hash per code per UTC day. True when it was
   * the first today, which is also a sign that someone runs the store (S3).
   */
  async recordQrOpen(owner: string, id: string, ipHash: string, now: number): Promise<boolean> {
    const day = Math.floor(now / DAY_SECS);
    return this.db.transaction(async (tx) => {
      const fresh = await tx.query(
        `insert into qr_code_open_ips (qr_code_id, day, ip_hash) values ($1, $2, $3)
         on conflict do nothing returning 1`,
        [id, day, ipHash],
      );
      if (fresh.length === 0) {
        return false;
      }
      await tx.query(
        `insert into qr_code_days (owner, qr_code_id, day, opens) values ($1, $2, $3, 1)
         on conflict (qr_code_id, day) do update set opens = qr_code_days.opens + 1`,
        [owner, id, day],
      );
      return true;
    });
  }

  /** The origins of a store whose site proof checked out (3), oldest proof first. */
  async verifiedOrigins(owner: string): Promise<string[]> {
    const rows = await this.db.query<{ origin: string }>(
      'select origin from verified_origins where owner = $1 order by verified_at, origin',
      [owner],
    );
    return rows.map((row) => row.origin);
  }

  /** A site proof checked out (3): the origin is a QR target from now on. */
  async markVerified(owner: string, origin: string, now: number): Promise<void> {
    await this.db.query(
      `insert into verified_origins (owner, origin, verified_at, last_checked_at, failures)
       values ($1, $2, $3, $3, 0)
       on conflict (owner, origin) do update set last_checked_at = $3, failures = 0`,
      [owner, origin, now],
    );
  }

  /**
   * Proofs of `owners` due for a re-check (N19): checked 7 days ago, or failed to read a day
   * ago. Oldest first, at most `limit`. Only the stores the caller serves, so rows it cannot
   * check never crowd out the ones it can.
   */
  async verifiedDue(
    now: number,
    limit: number,
    owners: readonly string[],
  ): Promise<{ owner: string; origin: string; failures: number }[]> {
    if (owners.length === 0) {
      return [];
    }
    return this.db.query<{ owner: string; origin: string; failures: number }>(
      `select owner, origin, failures from verified_origins
       where owner = any($4::text[])
         and ((failures = 0 and last_checked_at <= $1) or (failures > 0 and last_checked_at <= $2))
       order by last_checked_at, owner, origin limit $3`,
      [now - VERIFIED_RECHECK_SECS, now - VERIFIED_RETRY_SECS, limit, [...owners]],
    );
  }

  /**
   * A re-check's outcome (N19): passed keeps the proof; a removed proof (`not_found`,
   * `not_configured`) deletes it at once; a read failure counts, and the third in a row deletes it.
   */
  async recordRecheck(
    owner: string,
    origin: string,
    outcome: 'passed' | 'removed' | 'unreadable',
    now: number,
  ): Promise<void> {
    if (outcome === 'passed') {
      await this.db.query(
        'update verified_origins set last_checked_at = $3, failures = 0 where owner = $1 and origin = $2',
        [owner, origin, now],
      );
      return;
    }
    if (outcome === 'removed') {
      await this.db.query('delete from verified_origins where owner = $1 and origin = $2', [
        owner,
        origin,
      ]);
      return;
    }
    await this.db.query(
      `update verified_origins set last_checked_at = $3, failures = failures + 1
       where owner = $1 and origin = $2`,
      [owner, origin, now],
    );
    await this.db.query(
      'delete from verified_origins where owner = $1 and origin = $2 and failures >= $3',
      [owner, origin, MAX_VERIFIED_FAILURES],
    );
  }

  /** A proof goes the moment its origin leaves the store's config (3). */
  async pruneVerified(owner: string, origins: readonly string[]): Promise<void> {
    await this.db.query(
      'delete from verified_origins where owner = $1 and not (origin = any($2::text[]))',
      [owner, [...origins]],
    );
  }

  private async activeQrCodes(tx: Queryable, owner: string): Promise<number> {
    const [row] = await tx.query<{ count: number }>(
      'select count(*)::int as count from qr_codes where owner = $1 and archived_at is null',
      [owner],
    );
    return row?.count ?? 0;
  }

  /** "Report this page" (2.6): a reason and the reporter's IP hash, no content. */
  async report(owner: string, reason: string, ipHash: string, now: number): Promise<void> {
    await this.db.query(
      'insert into storefront_reports (owner, reason, ip_hash, created_at) values ($1, $2, $3, $4)',
      [owner, reason, ipHash, now],
    );
  }

  /** Reports per store since `since`, most reported first, distinct reporters counted (2.6). */
  async reports(
    since: number,
  ): Promise<{ owner: string; reports: number; reporters: number; reasons: string[] }[]> {
    const rows = await this.db.query<{
      owner: string;
      reports: number;
      reporters: number;
      reasons: string[];
    }>(
      `select owner, count(*)::int as reports, count(distinct ip_hash)::int as reporters,
         array_agg(distinct reason order by reason) as reasons
       from storefront_reports where created_at >= $1
       group by owner order by reporters desc, reports desc, owner`,
      [since],
    );
    return rows;
  }

  /** Drop names from the sticky strict set on the merchant's explicit request (4.5); the names removed. */
  async unstrict(
    owner: string,
    names: readonly string[],
    db: Queryable = this.db,
  ): Promise<string[]> {
    if (names.length === 0) {
      return [];
    }
    // Folded, as readers match names: an unstrict of "allergens" drops a sticky "Allergens" too.
    const wanted = new Set(names.map(foldFieldName));
    const stored = await db.query<{ name: string }>(
      'select name from schema_strict_names where owner = $1',
      [owner],
    );
    const matching = stored
      .map((row) => row.name)
      .filter((name) => wanted.has(foldFieldName(name)));
    if (matching.length === 0) {
      return [];
    }
    const removed = await db.query<{ name: string }>(
      'delete from schema_strict_names where owner = $1 and name = any($2::text[]) returning name',
      [owner, matching],
    );
    return removed.map((row) => row.name).sort();
  }
}
