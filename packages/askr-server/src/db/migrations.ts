import type { Db } from './db';

/**
 * The schema (9), as plain SQL applied in order at startup and recorded in
 * `migrations`. Kept in a module rather than `.sql` files so the bundle carries
 * them. A migration is never edited once released; a change is a new entry.
 */
export const MIGRATIONS: readonly { id: string; sql: string }[] = [
  {
    id: '0001_init',
    sql: `
create table tiers (
  name text primary key,
  messages_per_session_per_day integer not null check (messages_per_session_per_day > 0),
  daily_budget_usd numeric(20, 9) not null check (daily_budget_usd > 0),
  monthly_budget_usd numeric(20, 9) not null check (monthly_budget_usd > 0),
  tickets_per_store_per_minute integer not null check (tickets_per_store_per_minute > 0),
  max_products integer not null check (max_products > 0),
  sync_interval_minutes integer not null check (sync_interval_minutes > 0),
  branding boolean not null
);

create table stores (
  owner text primary key,
  status text not null check (status in ('pending', 'active', 'suspended')),
  tier text references tiers (name),
  assistant text not null unique,
  assistant_key bytea not null,
  catalog_key text not null unique,
  catalog_key_secret bytea not null,
  -- A rotation in progress (1.5): the new A, used once O signs a config naming it.
  next_assistant text unique,
  next_assistant_key bytea,
  created_at bigint not null,
  check (status = 'pending' or tier is not null)
);

-- O-signed events (30497, 30496, kind 5) stored by the admin and published once the store is active.
create table store_events (
  id text primary key,
  owner text not null references stores (owner) on delete cascade,
  event jsonb not null,
  published boolean not null default false,
  -- Publishes the relay explicitly refused (OK false); past the limit the event is no longer retried.
  publish_failures integer not null default 0,
  -- Failed publishes of any kind, the relay unreachable included: they set the backoff, never the stop.
  publish_attempts integer not null default 0,
  -- Unix seconds before which a failed event is not retried (backoff).
  next_attempt_at bigint not null default 0
);
create index store_events_unpublished on store_events (owner) where not published;

create table leases (
  owner text primary key references stores (owner) on delete cascade,
  holder text not null,
  epoch bigint not null,
  expires_at bigint not null
);

create table sessions (
  -- The store (O): a session keeps it when A rotates, so its attempts stay resolvable (1.5, 5.8).
  owner text not null,
  assistant text not null,
  visitor text not null,
  id text not null unique,
  session_end bigint not null,
  data jsonb not null,
  primary key (assistant, visitor)
);
create index sessions_end on sessions (session_end);

create table asks (
  session_id text not null references sessions (id) on delete cascade,
  ask_id text not null,
  state text not null check (state in ('queued', 'running', 'answered', 'failed')),
  attempt_id text not null,
  lease_epoch bigint not null,
  deadline bigint not null,
  answer_wrap jsonb,
  primary key (session_id, ask_id)
);
create index asks_attempt on asks (attempt_id);

create table store_days (
  owner text not null,
  day integer not null,
  spent numeric(20, 9) not null default 0,
  reserved numeric(20, 9) not null default 0,
  primary key (owner, day)
);

create table reservations (
  attempt_id text primary key,
  owner text not null,
  day integer not null,
  amount numeric(20, 9) not null,
  -- Unix seconds: a reservation no ask references past the turn deadline plus a margin is resolved by the sweep.
  created_at bigint not null,
  -- Set when the attempt's session ended while it was running: unix ms after which it is charged in full.
  orphan_deadline bigint
);
create index reservations_orphans on reservations (orphan_deadline) where orphan_deadline is not null;

create table session_days (
  assistant text not null,
  visitor text not null,
  day integer not null,
  used integer not null,
  primary key (assistant, visitor, day)
);

create table rumors (
  id text primary key,
  expires_at bigint not null
);
create index rumors_expiry on rumors (expires_at);

create table clicks (
  owner text not null,
  address text not null,
  count bigint not null,
  primary key (owner, address)
);

-- One platform connector per store (7.4); synced on the tier's interval once enabled after the preview.
create table connectors (
  owner text primary key references stores (owner) on delete cascade,
  platform text not null check (platform in ('shopify', 'woocommerce', 'google')),
  url text not null,
  currency text,
  import_policies boolean not null,
  enabled boolean not null default false,
  last_status jsonb,
  last_run_at bigint,
  next_run_at bigint
);

-- The admin's catalog sync and connector preview of a store, one at a time across instances (7.3, 7.4):
-- held while holder is set and expires_at (unix seconds, renewed while it runs) is ahead; the last
-- catalog sync's status for GET /store on any instance.
create table catalog_syncs (
  owner text primary key references stores (owner) on delete cascade,
  holder text,
  expires_at bigint not null default 0,
  state text check (state in ('running', 'done', 'failed')),
  diff jsonb,
  error text,
  started_at bigint
);

create table admin_auth_ids (
  id text primary key,
  expires_at bigint not null
);
create index admin_auth_ids_expiry on admin_auth_ids (expires_at);
`,
  },
  {
    id: '0002_conversations',
    sql: `
-- A store's conversations so far (7.3). A conversation is one session (a visitor's chat with the store,
-- up to 24 h from its first message, 5.8) that got at least one answered turn. A session is counted when
-- its first ask is answered, in the transaction that marks it answered: the conditional transition
-- happens once per ask, and the counted flag once per session, so a retried turn or a moved lease never counts twice.
alter table sessions add column counted boolean not null default false;

create table store_totals (
  owner text primary key,
  conversations bigint not null default 0 check (conversations >= 0)
);

-- Sessions still held that already got an answer are counted from the start; ones already swept are
-- gone, so the count starts around this upgrade. An instance still on the old code answers without
-- counting, so the upgrade should not run old and new instances side by side (v1 runs one).
update sessions set counted = true
where exists (select 1 from asks a where a.session_id = sessions.id and a.state = 'answered');
insert into store_totals (owner, conversations)
select owner, count(*) from sessions where counted group by owner;
`,
  },
  {
    id: '0003_widget_versions',
    sql: `
-- Every widget bundle a server has served (6): a pinned snippet's content-addressed path keeps
-- working after a release, on any instance.
create table widget_versions (
  -- The first 32 lowercase hex characters of the bundle's SHA-384: its path is /widget/<id>.js.
  id text primary key,
  script text not null,
  first_served_at bigint not null
);
`,
  },
  {
    id: '0004_owner_moves',
    sql: `
-- A store moves to a new owner key O' (K21, 1.6): the rows that reference its owner follow it.
alter table store_events drop constraint store_events_owner_fkey,
  add constraint store_events_owner_fkey foreign key (owner) references stores (owner)
  on delete cascade on update cascade;
alter table leases drop constraint leases_owner_fkey,
  add constraint leases_owner_fkey foreign key (owner) references stores (owner)
  on delete cascade on update cascade;
alter table connectors drop constraint connectors_owner_fkey,
  add constraint connectors_owner_fkey foreign key (owner) references stores (owner)
  on delete cascade on update cascade;
alter table catalog_syncs drop constraint catalog_syncs_owner_fkey,
  add constraint catalog_syncs_owner_fkey foreign key (owner) references stores (owner)
  on delete cascade on update cascade;

-- Every origin a store's config has listed, from when the server first saw it to when it last did:
-- a site proves a key replacement only once the store has had it a while, and for a while after a
-- config drops it, never long after (a dropped domain may change hands).
create table store_origins (
  owner text not null references stores (owner) on delete cascade on update cascade,
  origin text not null,
  first_seen bigint not null,
  last_seen bigint not null,
  primary key (owner, origin)
);

-- Each replacement of an owner key: a widget embedded with the old one is pointed at the new one.
create table store_moves (
  from_owner text primary key,
  to_owner text not null,
  moved_at bigint not null,
  -- The newest settings the old key signed: the new owner signs them again, even ones the relay
  -- never had (a store not active yet keeps them only here, and the move drops them).
  config jsonb
);
create index store_moves_to on store_moves (to_owner);
`,
  },
  {
    id: '0005_cart_clicks',
    sql: `
-- Presses of a card's add to cart button, beside the product link opens in count (advisory, 3).
alter table clicks add column carts bigint not null default 0;
`,
  },
  {
    id: '0006_contact_activity',
    sql: `
-- Where the operator reaches the store's owner (a plan running out, an offer): private, never
-- in the published config.
alter table stores add column contact_email text;

-- What the widget did each UTC day: conversations started (first answer), questions answered,
-- product pages opened and add to cart presses from its cards (advisory, as the browser reports).
create table activity_days (
  owner text not null references stores (owner) on delete cascade on update cascade,
  day integer not null,
  conversations integer not null default 0,
  answers integer not null default 0,
  links integer not null default 0,
  carts integer not null default 0,
  primary key (owner, day)
);
`,
  },
  {
    id: '0007_auto_activation',
    sql: `
-- When a store's first settings activated it on the auto tier (ASKR_AUTO_TIER, 6.1), unix seconds;
-- null for a store the operator activated. The caps count by it: per rolling day, and active.
alter table stores add column auto_activated_at bigint;
create index stores_auto_activated_at on stores (auto_activated_at)
  where auto_activated_at is not null;
`,
  },
  {
    id: '0008_monthly_budget_ip_days',
    sql: `
-- A plan's only spend limit is its monthly budget: the daily one is no longer read. The column
-- stays so the previous release still runs against this schema (a rollback): the server writes
-- it as the monthly budget, which that release reads as no extra daily limit. Not null is dropped
-- so a later migration can drop the column without a release that still writes it.
alter table tiers alter column daily_budget_usd drop not null;

-- Asks per client per UTC day across every session and store (anti-abuse per person, not per
-- store): the client is a keyed hash of the visitor's IPv4 address (or IPv6 /56) the gateway put
-- in the ticket, never the address, counted under the day the ticket was issued. Days before
-- yesterday are deleted by the sweep.
create table ip_days (
  client text not null,
  day integer not null,
  used integer not null,
  primary key (client, day)
);
`,
  },
  {
    id: '0009_catalog_sync_times',
    sql: `
-- When the last catalog sync ended (unix seconds; null while running, when interrupted, or for a
-- sync recorded before this migration) and the id its 202 answered with, so the admin can tell
-- its own sync from a later one (7.3).
alter table catalog_syncs add column finished_at bigint, add column sync_id text;
`,
  },
  {
    id: '0010_billing',
    sql: `
-- Who set a store's tier: the operator CLI (operator), the owner's Free choice (free) or a paid
-- subscription (billing). Billing never changes an operator's store. Null (a store with no plan, or
-- one an earlier release wrote) with a tier reads as the operator's.
alter table stores add column plan_source text
  check (plan_source in ('operator', 'free', 'billing'));
update stores set plan_source = 'free' where auto_activated_at is not null and tier is not null;
update stores set plan_source = 'operator' where plan_source is null and tier is not null;

-- A store's Stripe customer, reused by its next checkout and opened by the billing portal.
create table billing_customers (
  owner text primary key references stores (owner) on delete cascade on update cascade,
  customer_id text not null unique,
  created_at bigint not null
);

-- Each Stripe subscription of a store as last read from Stripe (never from the client): its status,
-- the plan its price names, and when the period ends.
create table billing_subscriptions (
  subscription_id text primary key,
  owner text not null references stores (owner) on delete cascade on update cascade,
  customer_id text not null,
  status text not null,
  plan text,
  interval text check (interval in ('month', 'year')),
  current_period_end bigint,
  cancel_at_period_end boolean not null default false,
  -- When Stripe created it (unix seconds): of two live subscriptions (two checkouts paid at once)
  -- the earliest is the store's plan, whatever order their events come in.
  stripe_created bigint not null,
  updated_at bigint not null,
  -- When the snapshot stored was read from Stripe (unix ms): one read earlier never replaces it, so
  -- two instances applying events about the same subscription keep the newest read.
  snapshot_fetched_at bigint not null
);
create index billing_subscriptions_owner on billing_subscriptions (owner);

-- The last Checkout Session a store opened: the next one expires it, so two tabs (or two
-- \`askr plan\` runs) cannot both be paid.
create table billing_checkouts (
  owner text primary key references stores (owner) on delete cascade on update cascade,
  session_id text not null,
  created_at bigint not null
);

-- Stripe events already applied: a redelivery is answered without applying it again.
create table stripe_events (
  id text primary key,
  type text not null,
  received_at bigint not null
);
`,
  },
  {
    id: '0011_billing_schedule',
    sql: `
-- The change a subscription's schedule makes later (a downgrade or a shorter interval put off to
-- the period end), as last read from Stripe: the plan and interval of its next phase (null when that
-- phase is not on one price of ours) and when it starts. All null with nothing scheduled.
alter table billing_subscriptions add column scheduled_plan text;
alter table billing_subscriptions add column scheduled_interval text
  check (scheduled_interval in ('month', 'year'));
alter table billing_subscriptions add column scheduled_at bigint;
`,
  },
  {
    id: '0012_billing_cycle_anchor',
    sql: `
-- The subscription's billing cycle anchor (unix seconds), as last read from Stripe: a paid plan's
-- monthly budget is counted from it, one calendar month at a time. Null on rows read before this
-- column existed: such a store counts the calendar month until its next event.
alter table billing_subscriptions add column billing_cycle_anchor bigint;
`,
  },
  {
    id: '0013_shopify',
    sql: `
-- The Shopify app (askr-shopify plan 3.1). Every column is null or false for a store without a
-- linked shop, so nothing changes for one.
-- The config delegate D: its key (sealed like the catalog key, context = owner), and a D' minted
-- for a give-back until the owner's grant promotes it. delegate_active: D is the owner's active
-- delegate, from onboarding until the owner revokes it.
alter table stores add column config_delegate text unique;
alter table stores add column config_delegate_secret bytea;
alter table stores add column pending_delegate text unique;
alter table stores add column pending_delegate_secret bytea;
alter table stores add column delegate_active boolean not null default false;
-- Set while a Shopify onboarding is unfinished (unix seconds it expires at): such a store is
-- refused by every admin route and deleted once expired.
alter table stores add column shopify_onboarding_until bigint;
alter table stores drop constraint stores_plan_source_check;
alter table stores add constraint stores_plan_source_check
  check (plan_source in ('operator', 'free', 'billing', 'shopify'));

-- One row per shop that installed the app. Tokens sealed with the shop as context.
create table shopify_shops (
  shop text primary key,
  owner text unique references stores (owner) on delete set null on update cascade,
  onboarded boolean not null default false,
  access_token bytea,
  refresh_token bytea,
  token_expires_at bigint,
  needs_reauth boolean not null default false,
  needs_relink boolean not null default false,
  scopes text,
  shop_id text,
  primary_origin text,
  installed_at bigint,
  uninstalled_at bigint
);

-- Webhook deliveries recorded on receipt (deduped by Shopify's webhook id) and worked off later.
create table shopify_webhooks (
  id text primary key,
  shop text not null,
  topic text not null,
  payload jsonb not null,
  received_at bigint not null,
  -- Until when one instance works on it (unix seconds); another takes it over after that.
  claimed_until bigint not null default 0,
  done_at bigint
);
create index shopify_webhooks_open on shopify_webhooks (received_at) where done_at is null;

-- A connector the Shopify app manages (read through the Admin API, not public pages), and a
-- request to run it at once (the first import after activation).
alter table connectors add column via text check (via in ('shopify_app'));
alter table connectors add column run_requested boolean not null default false;
`,
  },
  {
    id: '0014_storefront',
    sql: `
-- Per-plan storefront numbers (Q1): QR codes, extra storefront languages, the import and
-- translation job budget (USD per month, apart from the chat budget) and media storage (bytes).
-- The defaults are Free's; the paid plans get theirs here, Enterprise is set by the operator.
alter table tiers
  add column max_qr_codes integer not null default 3 check (max_qr_codes >= 0),
  add column storefront_languages integer not null default 1 check (storefront_languages >= 0),
  add column job_budget_usd numeric(20, 9) not null default 0.5 check (job_budget_usd >= 0),
  add column media_bytes bigint not null default 52428800 check (media_bytes >= 0);
update tiers set max_qr_codes = 10, storefront_languages = 3, job_budget_usd = 3,
  media_bytes = 262144000 where name = 'starter';
update tiers set max_qr_codes = 50, storefront_languages = 5, job_budget_usd = 10,
  media_bytes = 1073741824 where name = 'growth';
update tiers set max_qr_codes = 200, storefront_languages = 8, job_budget_usd = 25,
  media_bytes = 5368709120 where name = 'pro';
update tiers set max_qr_codes = 1000, storefront_languages = 8, job_budget_usd = 75,
  media_bytes = 21474836480 where name = 'scale';

-- Every field name ever declared strict for a store (4.1): it stays strict, whatever a later
-- schema says, until the merchant removes it on purpose (deletes the field, or unstricts it).
create table schema_strict_names (
  owner text not null references stores (owner) on delete cascade on update cascade,
  name text not null,
  primary key (owner, name)
);

-- The last valid field schema (30499) the worker accepted, so a broken or deleted newest one
-- falls back to it across restarts and lease handovers (N12). Ignored when catalog_key is not
-- the store's current one (a source switch).
create table store_schema_last_valid (
  owner text primary key references stores (owner) on delete cascade on update cascade,
  catalog_key text not null,
  event jsonb not null,
  created_at bigint not null
);

-- The storefront slug (2.4) lives only here, never in a Nostr event.
alter table stores
  add column slug text unique,
  -- When the current slug was set (unix seconds): only a slug live for 30 days is held (R3).
  add column slug_set_at bigint,
  -- Throttled signals that someone runs the store (S3): a storefront answer, a QR open, an
  -- admin action. 90 days without one releases the slug.
  add column storefront_active_at bigint,
  -- The operator's takedown (2.6): the storefront and its QR codes stop answering.
  add column storefront_takedown_at bigint;

-- Slugs a store let go (N6, N14, R3): held for their last owner for a year, or quarantined
-- (nobody may take them) until quarantined_until.
create table slug_history (
  slug text primary key,
  owner text not null references stores (owner) on delete cascade on update cascade,
  released_at bigint not null,
  -- The slug the store moved to by a rename, answered as {moved} while held.
  moved_to text,
  quarantined_until bigint
);
create index slug_history_owner on slug_history (owner);

-- Operator patterns no slug may contain (2.4).
create table slug_denylist (
  pattern text primary key
);

-- Slug claims and changes, for the per-store daily and monthly caps (2.4, R3).
create table slug_changes (
  owner text not null references stores (owner) on delete cascade on update cascade,
  kind text not null check (kind in ('claim', 'rename', 'release')),
  changed_at bigint not null
);
create index slug_changes_owner on slug_changes (owner, changed_at);

-- QR codes (3): stable ids printed on paper; the target is chosen at scan time.
create table qr_codes (
  id text primary key,
  owner text not null references stores (owner) on delete cascade on update cascade,
  label text not null,
  created_at bigint not null,
  archived_at bigint
);
create index qr_codes_owner on qr_codes (owner);

-- Opens (at the redirect, one per IP hash per code per day) and conversations per QR code.
create table qr_code_days (
  owner text not null references stores (owner) on delete cascade on update cascade,
  qr_code_id text not null references qr_codes (id) on delete cascade,
  day integer not null,
  opens integer not null default 0,
  conversations integer not null default 0,
  primary key (qr_code_id, day)
);
create index qr_code_days_owner on qr_code_days (owner, day);

-- Which IP hashes opened a code today: the open dedupe; days before yesterday are swept.
create table qr_code_open_ips (
  qr_code_id text not null references qr_codes (id) on delete cascade,
  day integer not null,
  ip_hash text not null,
  primary key (qr_code_id, day, ip_hash)
);

-- Asks per client per store per day on tickets carrying a QR code (M13): counted against the
-- per-store allowance instead of the cross-store cap.
create table ip_store_days (
  client text not null,
  owner text not null references stores (owner) on delete cascade on update cascade,
  day integer not null,
  asks integer not null,
  primary key (client, owner, day)
);
-- The global ceiling for QR-code asks per client per day (M13).
alter table ip_days add column src_asks integer not null default 0;

-- Origins whose site proof checked out (3): a QR code of a store without a storefront may send
-- visitors there. Failures count consecutive fetch_failed / blocked re-checks (N19).
create table verified_origins (
  owner text not null references stores (owner) on delete cascade on update cascade,
  origin text not null,
  verified_at bigint not null,
  last_checked_at bigint not null,
  failures integer not null default 0,
  primary key (owner, origin)
);

-- "Report this page" (2.6): a reason and an IP hash, no content.
create table storefront_reports (
  owner text not null references stores (owner) on delete cascade on update cascade,
  reason text not null,
  ip_hash text not null,
  created_at bigint not null
);
create index storefront_reports_owner on storefront_reports (owner, created_at);

-- A store's id in media URLs (5.6, M12): random, never changes, so links survive an owner move.
-- Given on the first media upload.
alter table stores add column public_id text unique;

-- Files kept in Postgres as 1 MiB chunks (5.6): import uploads and encoded media. A store's
-- delete or owner move cascades to them.
create table blobs (
  id text primary key,
  owner text not null references stores (owner) on delete cascade on update cascade,
  kind text not null check (kind in ('upload', 'media')),
  size bigint not null,
  sha256 text not null,
  -- An upload's declared type, sniffed from its first bytes; null for media (always WebP).
  content_type text,
  created_at bigint not null
);
create index blobs_owner on blobs (owner, kind);
create table blob_chunks (
  blob_id text not null references blobs (id) on delete cascade,
  seq integer not null,
  data bytea not null,
  primary key (blob_id, seq)
);

-- Product images and logos the server encoded itself (5.6): one blob per store and hash, no
-- sharing between stores, so a store's storage is the sum of its rows.
create table media (
  owner text not null references stores (owner) on delete cascade on update cascade,
  sha256 text not null,
  blob_id text not null references blobs (id) on delete cascade,
  bytes bigint not null,
  width integer not null,
  height integer not null,
  created_at bigint not null,
  primary key (owner, sha256)
);

-- Import jobs (5.3): leased on their own row, fenced by holder and attempt.
create table imports (
  id text primary key,
  owner text not null references stores (owner) on delete cascade on update cascade,
  status text not null check (status in
    ('queued', 'running', 'ready', 'failed', 'applied', 'discarded', 'expired')),
  uploads text[] not null,
  lease_holder text,
  lease_until bigint,
  attempt integer not null default 0,
  error text,
  created_at bigint not null,
  expires_at bigint not null,
  draft jsonb,
  cost numeric(20, 9) not null default 0
);
create index imports_owner on imports (owner, created_at);
create index imports_claim on imports (status, created_at);

-- The job budget (5.8), apart from the chat budget: what jobs spent and hold per store per day.
create table job_days (
  owner text not null references stores (owner) on delete cascade on update cascade,
  day integer not null,
  spent numeric(20, 9) not null default 0,
  reserved numeric(20, 9) not null default 0,
  primary key (owner, day)
);
-- One reservation per job attempt (N20); the sweep settles it in full past its deadline.
create table job_reservations (
  job_id text not null,
  attempt integer not null,
  owner text not null references stores (owner) on delete cascade on update cascade,
  kind text not null check (kind in ('import', 'translation')),
  amount numeric(20, 9) not null,
  day integer not null,
  deadline bigint not null,
  primary key (job_id, attempt)
);

-- Translation jobs (7): one pending per store and language.
create table translation_jobs (
  id text primary key,
  owner text not null references stores (owner) on delete cascade on update cascade,
  lang text not null,
  status text not null check (status in ('queued', 'running', 'done', 'failed')),
  lease_holder text,
  lease_until bigint,
  attempt integer not null default 0,
  cost numeric(20, 9) not null default 0,
  created_at bigint not null
);
create unique index translation_jobs_pending on translation_jobs (owner, lang)
  where status in ('queued', 'running');
-- Machine translations by content hash; swept when no item uses the hash any more.
create table translations (
  owner text not null references stores (owner) on delete cascade on update cascade,
  lang text not null,
  content_hash text not null,
  text text not null,
  created_at bigint not null,
  primary key (owner, lang, content_hash)
);
-- The merchant's own translations and reviews: never swept (m7).
create table translation_overrides (
  owner text not null references stores (owner) on delete cascade on update cascade,
  lang text not null,
  content_hash text not null,
  text text not null,
  reviewed_at bigint not null,
  primary key (owner, lang, content_hash)
);
`,
  },
  {
    id: '0015_slug_history_set_at',
    sql: `
-- When a held slug was first set (R3): a store taking it back keeps that time, so a long-used
-- slug renamed away again is held, not freed. Null on rows from before this column: taken back,
-- such a slug counts from the take-back.
alter table slug_history add column slug_set_at bigint;
`,
  },
  {
    id: '0016_import_apply_sync',
    sql: `
-- The catalog sync the last Apply of a draft started (5.4): the admin reads from that sync's state
-- whether the Apply still runs or failed, an interrupted one included.
alter table imports add column apply_sync_id text;
`,
  },
  {
    id: '0017_translation_kept_source',
    sql: `
-- A machine translation refused for a changed number or unit keeps the source text (7): marked so
-- the admin says so instead of offering it for approval as a translation.
alter table translations add column kept_source boolean not null default false;
`,
  },
  {
    id: '0018_translation_strikes',
    sql: `
-- A string held back for 20 hours (5.8): the row is its strike, at unix seconds last_strike_at.
-- failed_alone: a failed answer of its own struck it (unusable, dropped or cut alone with a usable
-- answer after it, or an answer that changed a number); false for a strike of the progress rule
-- or of a string with nothing to check it against, which shows no failure of that string. A
-- string struck less than 20 hours ago is not asked; one whose own answer fails again later keeps
-- its source text only after a failed_alone strike. The row goes once a translation, a kept
-- source text or the merchant's own text is stored, when the store stops using the string or the
-- language (prune), and with the store (cascade).
create table translation_strikes (
  owner text not null references stores (owner) on delete cascade on update cascade,
  lang text not null,
  content_hash text not null,
  last_strike_at bigint not null,
  failed_alone boolean not null default false,
  primary key (owner, lang, content_hash)
);
`,
  },
];

const LOCK_ID = 7_301_995;

/** Apply every migration not applied yet, under an advisory lock so two starting servers do not race. */
export async function migrate(db: Db): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.query('select pg_advisory_xact_lock($1)', [LOCK_ID]);
    await tx.query(
      'create table if not exists migrations (id text primary key, applied_at timestamptz not null default now())',
    );
    const applied = new Set(
      (await tx.query<{ id: string }>('select id from migrations')).map((row) => row.id),
    );
    for (const migration of MIGRATIONS) {
      if (applied.has(migration.id)) {
        continue;
      }
      await tx.script(migration.sql);
      await tx.query('insert into migrations (id) values ($1)', [migration.id]);
    }
  });
}
