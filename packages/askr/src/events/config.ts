import { HEX_PUBKEY_RE, nowSecs, tagValue, tagValues, tagsNamed } from '@elisym/commerce';
import type { EventTemplate, NostrEvent } from 'nostr-tools';
import * as nip44 from 'nostr-tools/nip44';
import * as z from 'zod';
import {
  CONFIG_D_TAG,
  CONNECTOR_PLATFORMS,
  type ConnectorPlatform,
  KIND_CONFIG,
  LIMITS,
  LONE_SURROGATE_RE,
  PRODUCT_SOURCES,
  type ProductSourceKind,
  STOREFRONT_HANDOFFS,
  STOREFRONT_ORIGIN,
  type StorefrontHandoff,
} from '../constants';

const CURRENCY_RE = /^[A-Z]{3}$/;
const LANGUAGE_RE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/** The hosted storefront's public settings (2.4). The slug lives on the server, never here. */
export interface StorefrontConfig {
  handoff: StorefrontHandoff;
  /** Extra display languages; the plan's cap is applied by the server. */
  languages: string[];
  /** Shown under strict fields; a default text when absent. */
  strictNote?: string;
  /** Whether a `list` shows its total. */
  listTotal: boolean;
  /** Media id (sha256 hex) of the logo. */
  logo?: string;
}

export interface ProductSource {
  kind: ProductSourceKind;
  /** Only for `connector`. */
  platform?: ConnectorPlatform;
  /**
   * Only for `connector`: the connected shop (`https://host` or `https://host/shop`),
   * in the form `normalizeShopUrl` gives. Its origin is one of the config's
   * `origin` entries. Without it the widget never adds to the cart natively.
   */
  shopUrl?: string;
}

export interface StoreConfig {
  /** The store's identity: the owner key O. */
  owner: string;
  /**
   * Who signed this config: the owner, or a delegate the owner authorizes with
   * a 30498. Its private part is encrypted from this key. Always set by
   * `parseConfig`; optional so a caller building one by hand need not name it.
   */
  signer?: string;
  assistant: string;
  /** Origins allowed to embed the widget and get tickets. */
  origins: string[];
  /** Extra origins allowed for `r` product links only. */
  linkOrigins: string[];
  name: string;
  displayName?: string;
  greeting?: string;
  /** Replaces the launcher button's default text, shown as written. */
  launcherText?: string;
  /** BCP 47 language of the catalog. */
  language: string;
  /** ISO 4217: the store's one currency. */
  currency: string;
  source: ProductSource;
  /** The catalog key K whose 30402 the store's products come from. */
  catalogKey: string;
  /** The key whose 30495 policies are read. */
  policyKey: string;
  contact?: string;
  /** Present when the hosted storefront is enabled. */
  storefront?: StorefrontConfig;
  /** Encrypted to the assistant key: voice, instructions, notes. */
  privateContent: string;
  createdAt: number;
}

export interface StorePrivateConfig {
  voice: string;
  instructions: string;
  notes: string;
}

// No .url(): zod 4 checks a trimmed copy with tabs and newlines removed, and the
// origin must equal the value as written, so the refine parses it itself.
const httpsOrigin = /* @__PURE__ */ z.string().refine((value) => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value;
  } catch {
    return false;
  }
}, 'an https origin without a path');

const hexKey = /* @__PURE__ */ z.string().regex(HEX_PUBKEY_RE);

const notStorefrontOrigin = (origin: string) => origin !== STOREFRONT_ORIGIN;
const STOREFRONT_ORIGIN_MESSAGE = 'the storefront origin is not a store site';

/**
 * A connected shop URL in its one canonical form: https, no credentials, query
 * or fragment, `{origin}{path}` with no trailing slash (`https://host/shop`).
 * Undefined when the value is not such a URL.
 */
export function normalizeShopUrl(value: string): string | undefined {
  if (value.length > LIMITS.TAG_VALUE_CHARS) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    value.includes('?') ||
    value.includes('#')
  ) {
    return undefined;
  }
  return `${url.origin}${url.pathname.replace(/\/+$/u, '')}`;
}

export const StoreConfigInputSchema = /* @__PURE__ */ z.object({
  assistant: hexKey,
  /** At least one, unless the storefront is enabled (a store with no site of its own). */
  origins: z
    .array(httpsOrigin.refine(notStorefrontOrigin, STOREFRONT_ORIGIN_MESSAGE))
    .max(LIMITS.MAX_ORIGINS),
  linkOrigins: z
    .array(httpsOrigin.refine(notStorefrontOrigin, STOREFRONT_ORIGIN_MESSAGE))
    .max(LIMITS.MAX_ORIGINS)
    .default([]),
  storefront: z
    .object({
      handoff: z.enum(STOREFRONT_HANDOFFS).default('link'),
      languages: z
        .array(z.string().regex(LANGUAGE_RE).max(LIMITS.LOCALE_CHARS))
        .max(LIMITS.MAX_SF_LANGS)
        .default([]),
      strictNote: z.string().min(1).max(LIMITS.SF_STRICT_NOTE_CHARS).optional(),
      listTotal: z.boolean().default(true),
      logo: z.string().regex(SHA256_HEX_RE).optional(),
    })
    .optional(),
  name: z.string().min(1).max(LIMITS.TITLE_CHARS),
  displayName: z.string().min(1).max(LIMITS.TITLE_CHARS).optional(),
  greeting: z.string().min(1).max(LIMITS.GREETING_CHARS).optional(),
  launcherText: z
    .string()
    .min(1)
    .max(LIMITS.LAUNCHER_TEXT_CHARS)
    .refine((value) => value.trim() !== '', 'not blank')
    .refine((value) => !LONE_SURROGATE_RE.test(value), 'well-formed text')
    .optional(),
  language: z.string().regex(LANGUAGE_RE).max(LIMITS.LOCALE_CHARS),
  currency: z.string().regex(CURRENCY_RE),
  source: z.object({
    kind: z.enum(PRODUCT_SOURCES),
    platform: z.enum(CONNECTOR_PLATFORMS).optional(),
    shopUrl: z
      .string()
      .refine((value) => normalizeShopUrl(value) !== undefined, 'an https shop URL')
      .optional(),
  }),
  catalogKey: hexKey,
  policyKey: hexKey.optional(),
  contact: z.string().startsWith('https://').url().max(LIMITS.TAG_VALUE_CHARS).optional(),
  private: z
    .object({
      voice: z.string().max(LIMITS.CONFIG_VOICE_CHARS).default(''),
      instructions: z.string().max(LIMITS.CONFIG_INSTRUCTIONS_CHARS).default(''),
      notes: z.string().max(LIMITS.CONFIG_NOTES_CHARS).default(''),
    })
    // Parsed like a given value, so a missing block gets the field defaults.
    .prefault({}),
  createdAt: z.number().int().positive().optional(),
});

export type StoreConfigInput = z.input<typeof StoreConfigInputSchema>;

/**
 * Encrypts the config's private part (JSON) from the owner to `assistant`
 * with NIP-44 v2: the owner's key, or a NIP-07 signer's `nip44.encrypt`.
 */
export type PrivateConfigEncrypt = (plaintext: string, assistant: string) => Promise<string>;

/**
 * Build the store's Askr config (2.3). The private part is NIP-44 encrypted
 * from the owner to the assistant key; the caller signs the template with the
 * same owner key.
 */
export function buildConfigEvent(
  input: StoreConfigInput,
  ownerSecretKey: Uint8Array,
): EventTemplate {
  const { template, privateJson, assistant } = configTemplate(input);
  const conversationKey = nip44.v2.utils.getConversationKey(ownerSecretKey, assistant);
  return { ...template, content: nip44.v2.encrypt(privateJson, conversationKey) };
}

/**
 * `buildConfigEvent` for a signer that does not hand out the owner's key (a
 * NIP-07 extension): `encrypt` seals the private part.
 */
export async function buildConfigEventWith(
  input: StoreConfigInput,
  encrypt: PrivateConfigEncrypt,
): Promise<EventTemplate> {
  const { template, privateJson, assistant } = configTemplate(input);
  return { ...template, content: await encrypt(privateJson, assistant) };
}

/** The config's tags and its private part, checked; the content is left to the caller. */
function configTemplate(input: StoreConfigInput): {
  template: EventTemplate;
  privateJson: string;
  assistant: string;
} {
  const config = StoreConfigInputSchema.parse(input);
  if ((config.source.kind === 'connector') !== (config.source.platform !== undefined)) {
    throw new Error('A connector source names its platform, and only a connector source does');
  }
  const shopUrl =
    config.source.shopUrl === undefined ? undefined : normalizeShopUrl(config.source.shopUrl);
  if (config.source.shopUrl !== undefined && config.source.kind !== 'connector') {
    throw new Error('Only a connector source names a shop URL');
  }
  // A feed is read from its own URL and has no cart: only Shopify and WooCommerce name a shop.
  if (config.source.shopUrl !== undefined && config.source.platform === 'google') {
    throw new Error('A google feed source names no shop URL');
  }
  if (shopUrl !== undefined && !config.origins.includes(new URL(shopUrl).origin)) {
    throw new Error("The shop URL's origin must be one of the config's origins");
  }
  if (config.origins.length === 0 && config.storefront === undefined) {
    throw new Error('A store needs a site origin or the storefront');
  }
  const privateJson = JSON.stringify(config.private);
  if (new TextEncoder().encode(privateJson).length > LIMITS.CONFIG_PRIVATE_BYTES) {
    throw new Error('The private part of the config is too large');
  }
  const tags: string[][] = [
    ['d', CONFIG_D_TAG],
    ['assistant', config.assistant],
    ['name', config.name],
    ['language', config.language],
    ['currency', config.currency],
    sourceTagOf(config.source.kind, config.source.platform, shopUrl),
    ['catalog-key', config.catalogKey],
    ['policy-key', config.policyKey ?? config.catalogKey],
  ];
  for (const origin of config.origins) {
    tags.push(['origin', origin]);
  }
  for (const origin of config.linkOrigins) {
    tags.push(['link-origin', origin]);
  }
  if (config.displayName !== undefined) {
    tags.push(['display-name', config.displayName]);
  }
  if (config.greeting !== undefined) {
    tags.push(['greeting', config.greeting]);
  }
  if (config.launcherText !== undefined) {
    tags.push(['launcher-text', config.launcherText]);
  }
  if (config.contact !== undefined) {
    tags.push(['contact', config.contact]);
  }
  if (config.storefront !== undefined) {
    tags.push(['storefront', '1'], ['sf-handoff', config.storefront.handoff]);
    for (const language of new Set(config.storefront.languages)) {
      tags.push(['sf-lang', language]);
    }
    if (config.storefront.strictNote !== undefined) {
      tags.push(['sf-strict-note', config.storefront.strictNote]);
    }
    tags.push(['sf-list-total', config.storefront.listTotal ? '1' : '0']);
    if (config.storefront.logo !== undefined) {
      tags.push(['sf-logo', config.storefront.logo]);
    }
  }
  return {
    template: { kind: KIND_CONFIG, created_at: config.createdAt ?? nowSecs(), tags, content: '' },
    privateJson,
    assistant: config.assistant,
  };
}

function sourceTagOf(
  kind: ProductSourceKind,
  platform: ConnectorPlatform | undefined,
  shopUrl: string | undefined,
): string[] {
  if (platform === undefined) {
    return ['source', kind];
  }
  return shopUrl === undefined ? ['source', kind, platform] : ['source', kind, platform, shopUrl];
}

function isProductSourceKind(value: string | undefined): value is ProductSourceKind {
  return PRODUCT_SOURCES.some((kind) => kind === value);
}

function isConnectorPlatform(value: string | undefined): value is ConnectorPlatform {
  return CONNECTOR_PLATFORMS.some((platform) => platform === value);
}

function single(tags: NostrEvent['tags'], name: string): string | undefined {
  const matches = tagsNamed(tags, name);
  return matches.length === 1 ? matches[0]?.[1] : undefined;
}

/**
 * A store's chat button text a reader accepts: non-blank, within the limit and
 * well formed (a lone surrogate would make `encodeURIComponent` throw).
 */
export function isLauncherText(value: string): boolean {
  return (
    value.trim() !== '' &&
    value.length <= LIMITS.LAUNCHER_TEXT_CHARS &&
    !LONE_SURROGATE_RE.test(value)
  );
}

/** The storefront origin is never a store site: dropped, not fatal (2.4). */
function originsFrom(values: string[]): string[] | undefined {
  const parsed = z
    .array(httpsOrigin)
    .max(LIMITS.MAX_ORIGINS)
    .safeParse(values.filter(notStorefrontOrigin));
  return parsed.success ? parsed.data : undefined;
}

/** The storefront block, or `undefined` when it is not enabled. Bad optional tags are ignored. */
function storefrontFrom(tags: NostrEvent['tags']): StorefrontConfig | undefined {
  if (single(tags, 'storefront') !== '1') {
    return undefined;
  }
  const handoff = single(tags, 'sf-handoff');
  const storefront: StorefrontConfig = {
    handoff: STOREFRONT_HANDOFFS.find((value) => value === handoff) ?? 'link',
    languages: [
      ...new Set(
        tagValues(tags, 'sf-lang').filter(
          (language) => LANGUAGE_RE.test(language) && language.length <= LIMITS.LOCALE_CHARS,
        ),
      ),
    ].slice(0, LIMITS.MAX_SF_LANGS),
    listTotal: single(tags, 'sf-list-total') !== '0',
  };
  const strictNote = single(tags, 'sf-strict-note');
  if (strictNote && strictNote.length <= LIMITS.SF_STRICT_NOTE_CHARS) {
    storefront.strictNote = strictNote;
  }
  const logo = single(tags, 'sf-logo');
  if (logo !== undefined && SHA256_HEX_RE.test(logo)) {
    storefront.logo = logo;
  }
  return storefront;
}

export interface ParseConfigOptions {
  /** The store's owner when the event is signed by a delegate (30498); defaults to the event's author. */
  owner?: string;
}

/**
 * Read a config's public part, or `undefined` when anything required is
 * missing, duplicated or malformed (fail closed: a store with an unreadable
 * config gets no assistant). The caller checked signature and that the author
 * is the store owner or one of its active delegates (`configCandidates`).
 */
export function parseConfig(
  event: Pick<NostrEvent, 'kind' | 'pubkey' | 'tags' | 'content' | 'created_at'>,
  options: ParseConfigOptions = {},
): StoreConfig | undefined {
  const tags = event.tags;
  if (event.kind !== KIND_CONFIG || tagValue(tags, 'd') !== CONFIG_D_TAG) {
    return undefined;
  }
  const assistant = single(tags, 'assistant');
  const name = single(tags, 'name');
  const language = single(tags, 'language');
  const currency = single(tags, 'currency');
  const catalogKey = single(tags, 'catalog-key');
  const policyKey = single(tags, 'policy-key');
  const sourceTags = tagsNamed(tags, 'source');
  const sourceTag =
    sourceTags.length === 1 && (sourceTags[0]?.length ?? 0) <= 4 ? sourceTags[0] : undefined;
  const sourceKind = sourceTag?.[1];
  const sourcePlatform = sourceTag?.[2];
  const sourceShopUrl = sourceTag?.[3];
  const origins = originsFrom(tagValues(tags, 'origin'));
  const linkOrigins = originsFrom(tagValues(tags, 'link-origin'));
  const storefront = storefrontFrom(tags);
  if (
    assistant === undefined ||
    !HEX_PUBKEY_RE.test(assistant) ||
    !name ||
    name.length > LIMITS.TITLE_CHARS ||
    language === undefined ||
    !LANGUAGE_RE.test(language) ||
    language.length > LIMITS.LOCALE_CHARS ||
    currency === undefined ||
    !CURRENCY_RE.test(currency) ||
    catalogKey === undefined ||
    !HEX_PUBKEY_RE.test(catalogKey) ||
    policyKey === undefined ||
    !HEX_PUBKEY_RE.test(policyKey) ||
    !isProductSourceKind(sourceKind) ||
    !origins ||
    (origins.length === 0 && storefront === undefined) ||
    !linkOrigins ||
    event.content.length > LIMITS.CONFIG_CONTENT_MAX_CHARS
  ) {
    return undefined;
  }
  const source: ProductSource = { kind: sourceKind };
  if (sourceKind === 'connector') {
    if (!isConnectorPlatform(sourcePlatform)) {
      return undefined;
    }
    source.platform = sourcePlatform;
    if (sourceShopUrl !== undefined) {
      // Fail closed: a shop URL that is not canonical, off the config's origins, or on a
      // google feed source (which names none), voids the config.
      if (
        sourcePlatform === 'google' ||
        normalizeShopUrl(sourceShopUrl) !== sourceShopUrl ||
        !origins.includes(new URL(sourceShopUrl).origin)
      ) {
        return undefined;
      }
      source.shopUrl = sourceShopUrl;
    }
  } else if (sourcePlatform !== undefined) {
    return undefined;
  }
  const config: StoreConfig = {
    owner: options.owner ?? event.pubkey,
    signer: event.pubkey,
    assistant,
    origins,
    linkOrigins,
    name,
    language,
    currency,
    source,
    catalogKey,
    policyKey,
    privateContent: event.content,
    createdAt: event.created_at,
  };
  const displayName = single(tags, 'display-name');
  if (displayName && displayName.length <= LIMITS.TITLE_CHARS) {
    config.displayName = displayName;
  }
  const greeting = single(tags, 'greeting');
  if (greeting && greeting.length <= LIMITS.GREETING_CHARS) {
    config.greeting = greeting;
  }
  const launcherText = single(tags, 'launcher-text');
  if (launcherText !== undefined && isLauncherText(launcherText)) {
    config.launcherText = launcherText;
  }
  const contact = single(tags, 'contact');
  if (contact?.startsWith('https://') && contact.length <= LIMITS.TAG_VALUE_CHARS) {
    config.contact = contact;
  }
  if (storefront !== undefined) {
    config.storefront = storefront;
  }
  return config;
}

const PrivateConfigSchema = /* @__PURE__ */ z.object({
  voice: z.string().max(LIMITS.CONFIG_VOICE_CHARS),
  instructions: z.string().max(LIMITS.CONFIG_INSTRUCTIONS_CHARS),
  notes: z.string().max(LIMITS.CONFIG_NOTES_CHARS),
});

/**
 * Decrypt the private part with the assistant key, or `undefined` when it does
 * not open. It is encrypted from the config's signer (the owner unless a
 * delegate signed it).
 */
export function decryptPrivateConfig(
  config: Pick<StoreConfig, 'owner' | 'signer' | 'privateContent'>,
  assistantSecretKey: Uint8Array,
): StorePrivateConfig | undefined {
  try {
    const conversationKey = nip44.v2.utils.getConversationKey(
      assistantSecretKey,
      config.signer ?? config.owner,
    );
    const parsed = PrivateConfigSchema.safeParse(
      JSON.parse(nip44.v2.decrypt(config.privateContent, conversationKey)),
    );
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The private part as its owner reads it back (the admin, 7.3): `decrypt` is
 * NIP-44 v2 from the owner's side with the config's assistant as the peer
 * (the owner's key, or a NIP-07 signer's `nip44.decrypt`). Undefined when it
 * does not decrypt or parse.
 */
export async function decryptPrivateConfigWith(
  config: Pick<StoreConfig, 'assistant' | 'privateContent'>,
  decrypt: (ciphertext: string, peer: string) => Promise<string>,
): Promise<StorePrivateConfig | undefined> {
  try {
    const parsed = PrivateConfigSchema.safeParse(
      JSON.parse(await decrypt(config.privateContent, config.assistant)),
    );
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** The display name the widget shows (K11). */
export function assistantDisplayName(config: Pick<StoreConfig, 'name' | 'displayName'>): string {
  return config.displayName ?? `${config.name} assistant`;
}
