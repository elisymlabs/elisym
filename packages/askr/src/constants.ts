/**
 * Askr event kinds. Every number except 30402 (NIP-99) is PROVISIONAL: not
 * registered anywhere yet, and named only here so that changing one is a
 * one-line change.
 */
export const KIND_POLICY = 30495;
export const KIND_CONFIG = 30496;
export const KIND_CATALOG_AUTH = 30497;
/** The owner's authorization of a delegate key that may sign the store's config (30496) only. */
export const KIND_CONFIG_DELEGATION = 30498;
/** Active config delegates a reader takes configs from, newest grants first. */
export const MAX_CONFIG_DELEGATES = 4;
/** The store's field schema (typed product fields, `strict` flags): addressable, signed by K. */
export const KIND_FIELD_SCHEMA = 30499;
/** The chat rumor inside a gift wrap: not kind 14, so DM clients never show it as a human DM. */
export const KIND_CHAT_MESSAGE = 4495;
/** A gateway session ticket: signed, never published. */
export const KIND_SESSION_TICKET = 27495;

/** The only relay Askr writes to and reads from (K20). Compiled in, never taken from a message. */
export const ASKR_RELAYS: readonly string[] = ['wss://relay.elisym.network'];

/** The public API host: gateway, `widget.js`, admin. NIP-98 `u` is checked against it. */
export const ASKR_API_BASE = 'https://app.askr.elisym.network';

/** `d` of the store's Askr config event (30496). */
export const CONFIG_D_TAG = 'askr';

/** `d` of the store's field schema event (30499). */
export const FIELD_SCHEMA_D_TAG = 'schema';

/**
 * The hosted storefront's origin. Shared by every store's storefront, so it is never a
 * store's own site: a config that lists it in `origin` or `link-origin` has it dropped.
 */
export const STOREFRONT_ORIGIN = 'https://askr.elisym.network';

/** A session ends this long after its first message; every wrap of it expires then (4.4). */
export const SESSION_TTL_SECS = 24 * 60 * 60;
/** An ask arriving this close to the session end starts the next session instead. */
export const SESSION_END_MARGIN_SECS = 5 * 60;
/** A rumor older than this (by its own, un-backdated `created_at`) is dropped silently. */
export const MAX_RUMOR_AGE_SECS = 5 * 60;
/** A status wrap's own lifetime. */
export const STATUS_TTL_SECS = 60;
/** Gateway tickets live this long; a renewal continues the same session. */
export const TICKET_TTL_SECS = 30 * 60;
/** Slack the relay admission grants over a session end when checking a wrap's `expiration`. */
export const EXPIRATION_ADMISSION_SLACK_SECS = 10 * 60;
/** Wraps to an assistant key are backdated at most this far: the worker reads them with a 10-minute `since` (2.4). */
export const ASSISTANT_WRAP_BACKDATE_SECS = 2 * 60;

export const LIMITS = {
  /** Senders keep a serialized rumor event within this. */
  RUMOR_WORKING_BYTES: 32_000,
  /** Receivers reject a serialized rumor event above this (largest padded size whose seal fits NIP-44). */
  RUMOR_CEILING_BYTES: 40_960,
  /** A wrap's `content` derived from the ceiling: checked before any decrypt. */
  WRAP_CONTENT_MAX_CHARS: 76_548,
  ASK_TEXT_CHARS: 2_000,
  ANSWER_TEXT_CHARS: 4_000,
  PAGE_URL_BYTES: 2_048,
  LOCALE_CHARS: 35,
  STATUS_TEXT_CHARS: 80,
  REASON_CHARS: 140,
  CHIP_CHARS: 40,
  MAX_CHIPS: 4,
  MAX_PRODUCT_PICKS: 8,
  MIN_COMPARISON: 2,
  MAX_COMPARISON: 4,
  MAX_COMPARISON_ROWS: 6,
  MAX_PLAN_STEPS: 6,
  MAX_PLAN_STEP_ADDRESSES: 4,
  MAX_GUIDE_SECTIONS: 6,
  TITLE_CHARS: 80,
  GUIDE_BODY_CHARS: 600,
  PLAN_DETAIL_CHARS: 240,
  /** Catalog listing caps (2.1), in characters as zod counts them. */
  TAG_VALUE_CHARS: 1_024,
  DESCRIPTION_CHARS: 64 * 1024,
  MAX_IMAGES: 8,
  MAX_TOPICS: 20,
  TOPIC_CHARS: 64,
  MAX_ATTRS: 30,
  /**
   * Attr tags a reader keeps in `rawAttrs`: the 30 free ones plus room for strict schema
   * fields, whose values must never be cut first-come.
   */
  MAX_ATTR_TAGS: 90,
  ATTR_NAME_CHARS: 32,
  ATTR_VALUE_CHARS: 128,
  MAX_OPTIONS: 5,
  MAX_OPTION_VALUES: 10,
  MAX_VARIANTS: 100,
  /** Policies (2.2). */
  POLICY_CONTENT_CHARS: 16 * 1024,
  MAX_POLICIES: 50,
  /** Config private part (2.3): the plaintext JSON, in UTF-8 bytes. */
  CONFIG_PRIVATE_BYTES: 16 * 1024,
  /**
   * The config `content` bound the reader derives from CONFIG_PRIVATE_BYTES with
   * NIP-44 sizing: 16 384 bytes pad to 16 384, plus version, nonce, length and
   * MAC (67 bytes), base64 of 16 451 bytes = 21 936 chars.
   */
  CONFIG_CONTENT_MAX_CHARS: 21_936,
  CONFIG_VOICE_CHARS: 4_000,
  CONFIG_INSTRUCTIONS_CHARS: 8_000,
  CONFIG_NOTES_CHARS: 4_000,
  MAX_ORIGINS: 20,
  GREETING_CHARS: 280,
  /** The store's chat button text, in UTF-16 code units like every other limit. */
  LAUNCHER_TEXT_CHARS: 24,
  PLAN_STEP_LABEL_CHARS: 120,
  MAX_COMPONENTS: 4,
  /** Field schema (30499). */
  MAX_SCHEMA_FIELDS: 30,
  SCHEMA_BYTES: 32 * 1024,
  FIELD_LABEL_CHARS: 64,
  MAX_FIELD_VALUES: 40,
  FIELD_VALUE_ID_CHARS: 32,
  MAX_FIELD_ALIASES: 5,
  FIELD_UNIT_CHARS: 16,
  MAX_RETIRED_VALUES: 200,
  /** Storefront config tags. */
  MAX_SF_LANGS: 8,
  SF_STRICT_NOTE_CHARS: 200,
} as const;

/**
 * An unpaired UTF-16 surrogate. With the `u` flag a valid pair is one astral code
 * point and does not match, so a text is well formed when this does not match it.
 */
export const LONE_SURROGATE_RE = /[\uD800-\uDFFF]/u;

/** Visibilities an Askr reader knows; anything else is absent. */
export const VISIBILITIES = ['on-sale', 'pre-order', 'sold-out', 'hidden'] as const;
export type Visibility = (typeof VISIBILITIES)[number];

/** Reserved `attr` names: never search filters or top attrs (2.1). */
export const RESERVED_ATTRS: readonly string[] = ['sku', 'source-id'];

/** Field types a schema can declare (4.1); a reader takes any other type as `text`. */
export const FIELD_TYPES = ['text', 'enum', 'multi-enum', 'number', 'bool', 'date'] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

/** Reserved value id of an enum field: the product explicitly has none of the values. */
export const FIELD_VALUE_NONE = 'none';
/**
 * Reserved value id of a multi-enum field: the listed values are the complete list.
 * Written only by a merchant action, never by an import or a connector.
 */
export const FIELD_VALUE_ALL_LISTED = 'all-listed';
export const RESERVED_FIELD_VALUE_IDS: readonly string[] = [
  FIELD_VALUE_NONE,
  FIELD_VALUE_ALL_LISTED,
];

/** What a card or the storefront does with a product (6). */
export const STOREFRONT_HANDOFFS = ['link', 'cart', 'list'] as const;
export type StorefrontHandoff = (typeof STOREFRONT_HANDOFFS)[number];

/** The wildcard a variant carries for an option it accepts any value of (a Woo "Any" variation). */
export const ANY_OPTION_VALUE = '*';

export const PRODUCT_SOURCES = ['catalog', 'admin', 'connector'] as const;
export type ProductSourceKind = (typeof PRODUCT_SOURCES)[number];

export const CONNECTOR_PLATFORMS = ['shopify', 'woocommerce', 'google'] as const;
export type ConnectorPlatform = (typeof CONNECTOR_PLATFORMS)[number];

/**
 * Shopify policy pages a connector imports as 30495 (7.4), by their public
 * handle. While a Shopify connector imports policies, these slugs are its own:
 * each sync puts back the shop's version, so they are changed in Shopify.
 */
export const SHOPIFY_POLICY_SLUGS: ReadonlyArray<{
  handle: string;
  slug: string;
}> = [
  { handle: 'refund-policy', slug: 'returns' },
  { handle: 'shipping-policy', slug: 'shipping' },
  { handle: 'privacy-policy', slug: 'privacy' },
  { handle: 'terms-of-service', slug: 'terms' },
];
