import {
  type CatalogItem,
  FIELD_SCHEMA_D_TAG,
  KIND_CATALOG_AUTH,
  KIND_FIELD_SCHEMA,
  KIND_CONFIG,
  KIND_CONFIG_DELEGATION,
  KIND_POLICY,
  type Policy,
  type StoreConfig,
  configAddress,
  configCandidates,
  decryptPrivateConfig,
  parseAddress,
  parseCatalogItem,
  parsePolicy,
  policiesInUse,
  resolveStoreKeys,
} from '@elisym/askr';
import { StoreCatalog } from '@elisym/askr-agent';
import { KIND_DELETION, KIND_PRODUCT, newestDeletion, newestSigned } from '@elisym/commerce';
import type { Filter, NostrEvent } from 'nostr-tools';
import { getPublicKey } from 'nostr-tools/pure';
import { type SchemaReading, type StoredSchema, readSchema } from './schema';

const AUTHORITY_KINDS: readonly number[] = [KIND_CATALOG_AUTH, KIND_DELETION];

/**
 * The owner's events a store needs first: its config, authority (30497),
 * config delegations (30498) and deletions. Active delegates' configs are a
 * second read (`delegateConfigFilters`).
 */
export function ownerFilters(owner: string): Filter[] {
  return [
    {
      kinds: [KIND_CONFIG, KIND_CATALOG_AUTH, KIND_CONFIG_DELEGATION, KIND_DELETION],
      authors: [owner],
    },
  ];
}

/**
 * The keys' events once the config names them: listings, the field schema (4.1) and policies. Their
 * deletions are read apart, for the addresses read here only
 * (`deletionFilters`): a key's kind 5s only grow, and read whole they would
 * crowd listings out of the page cap.
 */
export function keyFilters(
  productKey: string | undefined,
  policyKey: string | undefined,
): Filter[] {
  const filters: Filter[] = [];
  if (productKey !== undefined) {
    filters.push({ kinds: [KIND_PRODUCT], authors: [productKey] });
    filters.push({ kinds: [KIND_FIELD_SCHEMA], authors: [productKey], '#d': [FIELD_SCHEMA_D_TAG] });
  }
  if (policyKey !== undefined) {
    filters.push({ kinds: [KIND_POLICY], authors: [policyKey] });
  }
  return filters;
}

/** Addresses per deletion filter: keeps each REQ well under the relay's message size limit. */
const DELETION_ADDRESSES_PER_FILTER = 100;

/** The deletions of the listings, the schema and policies in `events`, by their own authors only. */
export function deletionFilters(
  events: readonly NostrEvent[],
  productKey: string | undefined,
  policyKey: string | undefined,
): Filter[] {
  const byAuthor = new Map<string, Set<string>>();
  for (const event of events) {
    const kindOk =
      ((event.kind === KIND_PRODUCT || event.kind === KIND_FIELD_SCHEMA) &&
        event.pubkey === productKey) ||
      (event.kind === KIND_POLICY && event.pubkey === policyKey);
    const d = tagValue(event, 'd');
    if (!kindOk || d === undefined) {
      continue;
    }
    const addresses = byAuthor.get(event.pubkey) ?? new Set<string>();
    addresses.add(`${event.kind}:${event.pubkey}:${d}`);
    byAuthor.set(event.pubkey, addresses);
  }
  const filters: Filter[] = [];
  for (const [author, addresses] of byAuthor) {
    const list = [...addresses];
    for (let start = 0; start < list.length; start += DELETION_ADDRESSES_PER_FILTER) {
      filters.push({
        kinds: [KIND_DELETION],
        authors: [author],
        '#a': list.slice(start, start + DELETION_ADDRESSES_PER_FILTER),
      });
    }
  }
  return filters;
}

function tagValue(event: NostrEvent, name: string): string | undefined {
  return event.tags.find((tag) => tag[0] === name)?.[1];
}

/** The newest genuine event per `d` of a kind by an author, unless a newer deletion names it. */
function newestPerAddress(
  events: readonly NostrEvent[],
  kind: number,
  author: string,
  now: number,
): NostrEvent[] {
  const ds = new Set(
    events
      .filter((event) => event.kind === kind && event.pubkey === author)
      .map((event) => tagValue(event, 'd'))
      .filter((d): d is string => d !== undefined),
  );
  const kept: NostrEvent[] = [];
  for (const d of ds) {
    const newest = newestSigned(events, kind, author, now, d);
    if (!newest) {
      continue;
    }
    const deletion = newestDeletion(events, `${kind}:${author}:${d}`, author, now);
    if (deletion && deletion.created_at >= newest.created_at) {
      continue;
    }
    kept.push(newest);
  }
  return kept;
}

/**
 * The store's config (30496): the newest candidate of the owner and its active
 * config delegates (1.3), when genuine, parseable and not deleted (NIP-09).
 */
export function storeConfig(
  events: readonly NostrEvent[],
  owner: string,
  now: number,
): StoreConfig | undefined {
  const newest = configCandidates(events, owner, { now })[0];
  if (!newest) {
    return undefined;
  }
  if (newest.event.pubkey !== owner) {
    return newest.config;
  }
  // A deletion dated past the clock skew is ignored, like the config versions and the listings'
  // deletions: one rule for the server, the admin and the widget.
  const deletion = newestDeletion(events, configAddress(owner), owner, now);
  return deletion && deletion.created_at >= newest.event.created_at ? undefined : newest.config;
}

/** Whether a config is signed by the store's owner itself, not by a delegate: only those note origins (1.5). */
export function isOwnerSigned(config: Pick<StoreConfig, 'owner' | 'signer'>): boolean {
  return (config.signer ?? config.owner) === config.owner;
}

/** What the server knows about a store beyond its events: its schema state and storefront. */
export interface StoreExtras {
  /** The schema state the database holds (4.1); none reads as nothing stored yet. */
  storedSchema?: StoredSchema;
  /** `https://askr.elisym.network/s/<slug>` when the storefront is live (2.3). */
  storefrontBase?: string;
}

/** A store's catalog with its effective schema (4.1). */
export interface BuiltStore {
  catalog: StoreCatalog;
  schema: SchemaReading;
  /** The catalog key the owner authorizes now: the only one whose schema counts. */
  productKey: string | undefined;
}

/**
 * Build a store's catalog from everything read for it (5.1): the config must
 * name this worker's assistant key; listings and policies come only from keys
 * the owner currently authorizes (1.2, 1.4), newest per address, minus deleted
 * ones. Returns undefined when the store is not servable.
 */
export function buildStoreCatalog(
  events: readonly NostrEvent[],
  owner: string,
  assistantSecretKey: Uint8Array,
  now: number,
  /**
   * The tier's products indexed at most (9). The admin, CSV and connectors
   * refuse a larger catalog; one published with the store's own catalog key
   * reaches the relay anyway, so only the first this many
   * in the store's currency by product ID (character order) are used.
   */
  maxProducts?: number,
): StoreCatalog | undefined {
  return buildStore(events, owner, assistantSecretKey, now, maxProducts)?.catalog;
}

/** `buildStoreCatalog` with the effective schema read too, for the server's state (4.1). */
export function buildStore(
  events: readonly NostrEvent[],
  owner: string,
  assistantSecretKey: Uint8Array,
  now: number,
  maxProducts?: number,
  extras: StoreExtras = {},
): BuiltStore | undefined {
  const config = storeConfig(events, owner, now);
  if (!config || config.assistant !== getPublicKey(assistantSecretKey)) {
    return undefined;
  }
  const authority = events.filter(
    (event) => event.pubkey === owner && AUTHORITY_KINDS.includes(event.kind),
  );
  const keys = resolveStoreKeys(config, authority, now);
  const items: CatalogItem[] = [];
  if (keys.productKey !== undefined) {
    for (const event of newestPerAddress(events, KIND_PRODUCT, keys.productKey, now)) {
      const item = parseCatalogItem(event, { now });
      if (item) {
        items.push(item);
      }
    }
  }
  // The cap counts only products in the store's currency: the catalog leaves the others out
  // anyway (and names them), so they must not take a place on the plan.
  const inCurrency = items.filter((item) => item.price.currency === config.currency);
  const indexed =
    maxProducts === undefined || inCurrency.length <= maxProducts
      ? items
      : [
          ...[...inCurrency]
            .sort((left, right) => (left.d < right.d ? -1 : 1))
            .slice(0, maxProducts),
          ...items.filter((item) => item.price.currency !== config.currency),
        ];
  const policies: Policy[] = [];
  if (keys.policyKey !== undefined) {
    for (const event of newestPerAddress(events, KIND_POLICY, keys.policyKey, now)) {
      const policy = parsePolicy(event);
      if (policy) {
        policies.push(policy);
      }
    }
  }
  // The admin refuses a policy past the cap; one published with the store's own key or by a
  // connector reaches the relay anyway, so only the ones `policiesInUse` keeps are used.
  const usedPolicies = policiesInUse(policies);
  const schema = readSchema(
    events,
    keys.productKey,
    extras.storedSchema ?? { stickyStrictNames: [] },
    now,
  );
  const catalog = new StoreCatalog(
    config,
    decryptPrivateConfig(config, assistantSecretKey),
    indexed,
    usedPolicies,
    {
      schema: schema.schema,
      // A storefront link only while the config turns the storefront on (2.3).
      ...(extras.storefrontBase === undefined || config.storefront === undefined
        ? {}
        : { storefrontBase: extras.storefrontBase }),
    },
  );
  return { catalog, schema, productKey: keys.productKey };
}

/** Whether `address` (`30402:<key>:<d>`) is a listing in this cached catalog. */
export function isListed(catalog: StoreCatalog | undefined, address: string): boolean {
  const parsed = parseAddress(address);
  return (
    catalog !== undefined &&
    parsed !== undefined &&
    parsed.kind === KIND_PRODUCT &&
    parsed.author === catalog.config.catalogKey &&
    catalog.items.has(parsed.d)
  );
}
