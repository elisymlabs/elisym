import {
  type CatalogAuthInput,
  type ConnectorPlatform,
  type ProductSourceKind,
  type StoreConfig,
  type StoreConfigInput,
  StoreConfigInputSchema,
  type StorePrivateConfig,
  buildCatalogAuth,
  buildConfigEventWith,
  normalizeShopUrl,
  type StorefrontHandoff,
} from '@elisym/askr';
import type { NostrEvent } from 'nostr-tools';
import { DEFAULT_CURRENCY, DEFAULT_LANGUAGE } from '../constants';
import { npubOf, parsePublicKey } from './signer';
import type { Signer } from './signer';

/** The settings form, as typed: every field a string so it can be edited freely. */
export interface StoreForm {
  name: string;
  language: string;
  currency: string;
  /** One origin per line (or comma separated). */
  origins: string;
  linkOrigins: string;
  displayName: string;
  greeting: string;
  launcherText: string;
  contact: string;
  source: ProductSourceKind;
  platform: ConnectorPlatform;
  /** Shopify / WooCommerce: the shop's address. */
  shopUrl: string;
  /** Google: the product feed's address (kept by the connector, not in the signed settings). */
  feedUrl: string;
  /** The connector's currency override, when the shop reports another than it sells in. */
  connectorCurrency: string;
  /** Shopify: import the shop's policy pages. */
  importPolicies: boolean;
  /** `catalog`: the merchant K (npub or hex). */
  merchantKey: string;
  voice: string;
  instructions: string;
  notes: string;
  /** The hosted storefront (2.4): on, how cards hand off, its languages and strict note. */
  storefront: boolean;
  handoff: StorefrontHandoff;
  /** Translated languages, comma separated. */
  storefrontLanguages: string;
  strictNote: string;
  listTotal: boolean;
  /** The logo's media id (sha256), from the storefront's media. */
  logo: string;
  /**
   * A policy key the read config names other than its source's default (one
   * signed elsewhere, such as with the SDK): kept as long as the source and
   * its key stay the same.
   */
  keptPolicy?: KeptPolicy;
}

export interface KeptPolicy {
  source: ProductSourceKind;
  catalogKey: string;
  policyKey: string;
}

/** The server's keys for this store, from `POST`/`GET /v1/admin/store`. */
export interface ServerKeys {
  /** A, or the next A while a rotation is under way. */
  assistant: string;
  /** The server catalog key K. */
  serverKey: string;
}

export const EMPTY_FORM: StoreForm = {
  name: '',
  language: DEFAULT_LANGUAGE,
  currency: DEFAULT_CURRENCY,
  origins: '',
  linkOrigins: '',
  displayName: '',
  greeting: '',
  launcherText: '',
  contact: '',
  source: 'admin',
  platform: 'shopify',
  shopUrl: '',
  feedUrl: '',
  connectorCurrency: '',
  importPolicies: true,
  merchantKey: '',
  voice: '',
  instructions: '',
  notes: '',
  storefront: false,
  handoff: 'link',
  storefrontLanguages: '',
  strictNote: '',
  listTotal: true,
  logo: '',
};

const LANGUAGE_TAG_RE = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/;

/** The storefront block the config signs (2.4), from the form. */
function storefrontInputOf(form: StoreForm): NonNullable<StoreConfigInput['storefront']> {
  const languages = form.storefrontLanguages
    .split(/[\s,]+/u)
    .map((lang) => lang.trim())
    .filter((lang) => lang.length > 0);
  const bad = languages.find((lang) => !LANGUAGE_TAG_RE.test(lang));
  if (bad !== undefined) {
    throw new FormError(`Storefront languages: ${bad} is not a language tag, like de or pt-BR.`);
  }
  const strictNote = form.strictNote.trim();
  const logo = form.logo.trim();
  return {
    handoff: form.handoff,
    languages: [...new Set(languages)],
    listTotal: form.listTotal,
    ...(strictNote === '' ? {} : { strictNote }),
    ...(logo === '' ? {} : { logo }),
  };
}

/** A form problem worded for the merchant. */
export class FormError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FormError';
  }
}

const FIELD_LABELS: Readonly<Record<string, string>> = {
  origins: 'Allowed origins',
  linkOrigins: 'Link origins',
  name: 'Store name',
  displayName: 'Assistant name',
  greeting: 'Greeting',
  launcherText: 'Chat button text',
  language: 'Language',
  currency: 'Currency',
  source: 'Product source',
  catalogKey: 'Catalog key',
  contact: 'Contact URL',
  private: 'Assistant instructions',
};

function optional(value: string): string | undefined {
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** A scheme already given: `https://`, `http://`, or any other `name://`. */
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//iu;
/** A host as people type it: at least one dot, as in `shop.example` or `www.shop.example/path`. */
const BARE_HOST_RE = /^[^\s/:]+\.[^\s/:]+(?::\d+)?(?:\/.*)?$/u;

/**
 * An address as typed, with `https://` put in front when it has no scheme and looks like a
 * host (`elisym.network`). Anything else is left as it is, for the caller to accept or refuse
 * (`http://` stays refused).
 */
export function withHttps(value: string): string {
  return !SCHEME_RE.test(value) && BARE_HOST_RE.test(value) ? `https://${value}` : value;
}

/** The entries of an origins field as `parseOrigins` reads them, empty ones left out. */
export function originEntries(text: string): string[] {
  return text.split(/[\s,]+/u).filter((entry) => entry !== '');
}

/**
 * Origins from free text: one per line or comma separated, each reduced to its origin. A bare
 * host (`shop.example`) is read as `https://shop.example`.
 */
export function parseOrigins(text: string, label: string): string[] {
  const origins: string[] = [];
  for (const entry of originEntries(text)) {
    let url: URL;
    try {
      url = new URL(withHttps(entry));
    } catch {
      throw new FormError(
        `${label}: "${entry}" is not a web address. Use the form shop.example or https://shop.example`,
      );
    }
    if (url.protocol !== 'https:') {
      throw new FormError(`${label}: "${entry}" must start with https://`);
    }
    if (!origins.includes(url.origin)) {
      origins.push(url.origin);
    }
  }
  return origins;
}

function keyOf(value: string, label: string): string {
  const key = parsePublicKey(value);
  if (key === undefined) {
    throw new FormError(`${label}: paste the key, it starts with npub1.`);
  }
  return key;
}

/** Which key holds the products and which the policies, for the chosen source (1.4). */
export function sourceKeysOf(
  form: Pick<StoreForm, 'source' | 'merchantKey' | 'keptPolicy'>,
  serverKey: string,
): { catalogKey: string; policyKey: string } {
  const defaults = defaultSourceKeysOf(form, serverKey);
  const kept = form.keptPolicy;
  return kept !== undefined &&
    kept.source === form.source &&
    kept.catalogKey === defaults.catalogKey
    ? { catalogKey: defaults.catalogKey, policyKey: kept.policyKey }
    : defaults;
}

function defaultSourceKeysOf(
  form: Pick<StoreForm, 'source' | 'merchantKey'>,
  serverKey: string,
): { catalogKey: string; policyKey: string } {
  if (form.source === 'catalog') {
    const merchantKey = keyOf(form.merchantKey, 'Merchant catalog key');
    return { catalogKey: merchantKey, policyKey: merchantKey };
  }
  return { catalogKey: serverKey, policyKey: serverKey };
}

/** The 30497 the source needs: `hosted` for the server K, `self-host` for a merchant K. */
export function authorizationOf(
  form: Pick<StoreForm, 'source' | 'merchantKey'>,
  serverKey: string,
): Pick<CatalogAuthInput, 'key' | 'mode'> {
  if (form.source === 'catalog') {
    return { key: defaultSourceKeysOf(form, serverKey).catalogKey, mode: 'self-host' };
  }
  return { key: serverKey, mode: 'hosted' };
}

/** The config input for `buildConfigEventWith`, checked field by field. */
export function configInputOf(
  form: StoreForm,
  keys: ServerKeys,
  createdAt: number,
): StoreConfigInput {
  const origins = parseOrigins(form.origins, 'Allowed origins');
  // A store with no site of its own lives on its storefront alone (2.4).
  if (origins.length === 0 && !form.storefront) {
    throw new FormError(
      'Allowed origins: add the address of at least one site the chat runs on, or turn the storefront on.',
    );
  }
  const { catalogKey, policyKey } = sourceKeysOf(form, keys.serverKey);
  const source: StoreConfigInput['source'] = { kind: form.source };
  if (form.source === 'connector') {
    source.platform = form.platform;
    if (form.platform !== 'google') {
      const shopUrl = normalizeShopUrl(withHttps(form.shopUrl.trim()));
      if (shopUrl === undefined) {
        throw new FormError(
          'Shop address: enter the https address of the shop, like https://shop.example',
        );
      }
      if (!origins.includes(new URL(shopUrl).origin)) {
        throw new FormError(
          `Shop address: add ${new URL(shopUrl).origin} to the allowed origins, so the chat can add to its cart.`,
        );
      }
      source.shopUrl = shopUrl;
    }
  }
  const displayName = optional(form.displayName);
  const greeting = optional(form.greeting);
  const launcherText = optional(form.launcherText);
  const contact = optional(form.contact);
  const input: StoreConfigInput = {
    assistant: keys.assistant,
    origins,
    linkOrigins: parseOrigins(form.linkOrigins, 'Link origins'),
    name: form.name.trim(),
    language: form.language.trim(),
    currency: form.currency.trim().toUpperCase(),
    source,
    catalogKey,
    ...(policyKey === catalogKey ? {} : { policyKey }),
    ...(displayName === undefined ? {} : { displayName }),
    ...(greeting === undefined ? {} : { greeting }),
    ...(launcherText === undefined ? {} : { launcherText }),
    ...(contact === undefined ? {} : { contact }),
    private: { voice: form.voice, instructions: form.instructions, notes: form.notes },
    ...(form.storefront ? { storefront: storefrontInputOf(form) } : {}),
    createdAt,
  };
  const checked = StoreConfigInputSchema.safeParse(input);
  if (!checked.success) {
    const [issue] = checked.error.issues;
    const field = String(issue?.path[0] ?? '');
    throw new FormError(`${FIELD_LABELS[field] ?? 'Settings'}: ${issue?.message ?? 'not valid'}`);
  }
  return input;
}

export interface SignOptions {
  form: StoreForm;
  keys: ServerKeys;
  signer: Signer;
  now: number;
  /** The stored config's date: a new one is dated after it (the server refuses an older one). */
  previousCreatedAt?: number;
  /** Catalog keys the owner already authorizes: their 30497 is not signed again. */
  authorized?: ReadonlySet<string>;
  /** The date of a 30497 signed here: after the key's newest one (default: the config's date). */
  authCreatedAt?: number;
}

/**
 * The O-signed events a save posts to `POST /v1/admin/store/events`: the
 * 30496 config (private part sealed to A with the signer's NIP-44) and,
 * unless already in force, the 30497 of the source's key.
 */
export async function signStoreEvents(options: SignOptions): Promise<NostrEvent[]> {
  const createdAt = Math.max(options.now, (options.previousCreatedAt ?? 0) + 1);
  const input = configInputOf(options.form, options.keys, createdAt);
  let template;
  try {
    template = await buildConfigEventWith(input, options.signer.encrypt);
  } catch (error) {
    throw new FormError(
      error instanceof Error ? error.message : 'The settings could not be sealed.',
    );
  }
  const events = [await options.signer.signEvent(template)];
  const authorization = authorizationOf(options.form, options.keys.serverKey);
  if (options.authorized?.has(authorization.key) !== true) {
    events.push(
      await options.signer.signEvent(
        buildCatalogAuth({ ...authorization, createdAt: options.authCreatedAt ?? createdAt }),
      ),
    );
  }
  return events;
}

/** The form for a config read back from the relay. */
export function formOfConfig(
  config: StoreConfig,
  privatePart: StorePrivateConfig | undefined,
): StoreForm {
  const platform = config.source.platform ?? EMPTY_FORM.platform;
  const form: StoreForm = {
    name: config.name,
    language: config.language,
    currency: config.currency,
    origins: config.origins.join('\n'),
    linkOrigins: config.linkOrigins.join('\n'),
    displayName: config.displayName ?? '',
    greeting: config.greeting ?? '',
    launcherText: config.launcherText ?? '',
    contact: config.contact ?? '',
    source: config.source.kind,
    platform,
    shopUrl: config.source.shopUrl ?? '',
    feedUrl: '',
    connectorCurrency: '',
    importPolicies: true,
    merchantKey: config.source.kind === 'catalog' ? npubOf(config.catalogKey) : '',
    voice: privatePart?.voice ?? '',
    instructions: privatePart?.instructions ?? '',
    notes: privatePart?.notes ?? '',
    storefront: config.storefront !== undefined,
    handoff: config.storefront?.handoff ?? 'link',
    storefrontLanguages: (config.storefront?.languages ?? []).join(', '),
    strictNote: config.storefront?.strictNote ?? '',
    listTotal: config.storefront?.listTotal ?? true,
    logo: config.storefront?.logo ?? '',
  };
  // The read config's policy key stays while the source and its key do: a key other than the
  // default (one signed elsewhere, such as with the SDK) is never rewritten by a save.
  form.keptPolicy = {
    source: config.source.kind,
    catalogKey: config.catalogKey,
    policyKey: config.policyKey,
  };
  return form;
}

/** The connector settings the server keeps beside the signed ones: feed, currency, policies. */
export interface ConnectorFields {
  platform: ConnectorPlatform;
  url: string;
  currency?: string;
  importPolicies: boolean;
}

/** The form with what the server's connector record adds to the signed settings. */
export function withConnector(form: StoreForm, connector: ConnectorFields | null): StoreForm {
  if (connector === null) {
    return form;
  }
  return {
    ...form,
    feedUrl: connector.platform === 'google' ? connector.url : '',
    connectorCurrency: connector.currency ?? '',
    importPolicies: connector.importPolicies,
  };
}

const CURRENCY_RE = /^[A-Z]{3}$/;

/**
 * The connector the form sets up, checked; undefined when the product source
 * is not a connector. The shop's address is the signed one, so the two never
 * disagree; a feed's lives only here.
 */
export function connectorOf(form: StoreForm): ConnectorFields | undefined {
  if (form.source !== 'connector') {
    return undefined;
  }
  let url: string | undefined;
  if (form.platform === 'google') {
    url = httpsUrl(form.feedUrl.trim());
    if (url === undefined) {
      throw new FormError('Feed address: paste the https address of your product feed.');
    }
  } else {
    url = normalizeShopUrl(withHttps(form.shopUrl.trim()));
    if (url === undefined) {
      throw new FormError("Shop address: paste your shop's https address.");
    }
  }
  const currency = form.connectorCurrency.trim().toUpperCase();
  if (currency !== '' && !CURRENCY_RE.test(currency)) {
    throw new FormError('Currency override: three letters, like USD or EUR.');
  }
  return {
    platform: form.platform,
    url,
    ...(currency === '' ? {} : { currency }),
    importPolicies: form.platform === 'shopify' ? form.importPolicies : false,
  };
}

/** The longest address the server keeps for a connector. */
const MAX_CONNECTOR_URL_CHARS = 2_048;

/** `value` when it is an https URL the server takes, else undefined. */
function httpsUrl(value: string): string | undefined {
  if (value.length > MAX_CONNECTOR_URL_CHARS) {
    return undefined;
  }
  try {
    return new URL(value).protocol === 'https:' ? value : undefined;
  } catch {
    return undefined;
  }
}
