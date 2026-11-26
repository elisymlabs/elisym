import {
  type CatalogItem,
  KIND_CATALOG_AUTH,
  KIND_CONFIG,
  KIND_CONFIG_DELEGATION,
  KIND_POLICY,
  type Policy,
  type StoreConfig,
  configAddress,
  configCandidates,
  decryptPrivateConfig,
  ownerCatalogItems,
  parseAddress,
  parsePolicy,
  policiesInUse,
  resolveStoreKeys,
  writerDeletionFilters,
  writerListingsFilters,
} from '@elisym/askr';
import { StoreCatalog } from '@elisym/askr-agent';
import {
  type CatalogWriters,
  KIND_DELETION,
  KIND_PAYTO,
  KIND_PRODUCT,
  KIND_STORE_AUTH,
  catalogWriters,
  newestDeletion,
  newestSigned,
} from '@elisym/commerce';
import type { Filter, NostrEvent } from 'nostr-tools';
import { getPublicKey } from 'nostr-tools/pure';

/** The owner's authority: catalog keys (30497), PayCore store keys (30490, Buy) and deletions. */
const AUTHORITY_KINDS: readonly number[] = [KIND_CATALOG_AUTH, KIND_STORE_AUTH, KIND_DELETION];

/**
 * The owner's events a store needs first: its config, authority (30497, 30490),
 * payout list (10133), config delegations (30498) and deletions. Active
 * delegates' configs and the authorities' deletions by chunked `#a`
 * (`authorityFollowUpFilters`) are a second read.
 */
export function ownerFilters(owner: string): Filter[] {
  return [
    {
      kinds: [KIND_CONFIG, ...AUTHORITY_KINDS, KIND_CONFIG_DELEGATION, KIND_PAYTO],
      authors: [owner],
    },
  ];
}

/** The keys that write the owner's catalog, from the owner's events and the authorities' deletions. */
export function writersOf(
  events: readonly NostrEvent[],
  owner: string,
  now: number,
): CatalogWriters {
  return catalogWriters(
    events.filter((event) => event.pubkey === owner),
    owner,
    now,
  );
}

/**
 * The third read: every writer's listings (owner catalog) and the policies of
 * the policy key. Their deletions are read apart (`deletionFilters`), for the
 * addresses in play only: a key's kind 5s only grow, and read whole they
 * would crowd listings out of the page cap.
 */
export function keyFilters(writers: Iterable<string>, policyKey: string | undefined): Filter[] {
  const filters = writerListingsFilters(writers);
  if (policyKey !== undefined) {
    filters.push({ kinds: [KIND_POLICY], authors: [policyKey] });
  }
  return filters;
}

/** Addresses per deletion filter: keeps each REQ well under the relay's message size limit. */
const DELETION_ADDRESSES_PER_FILTER = 100;

/**
 * The fourth read: each writer's deletions of its listing at every `d` any
 * writer lists (a tombstone counts even when the relay kept nothing of the
 * listing it removed), and the policy key's deletions of its policies.
 */
export function deletionFilters(
  events: readonly NostrEvent[],
  writers: ReadonlySet<string>,
  policyKey: string | undefined,
): Filter[] {
  const ds = new Set<string>();
  const slugs = new Set<string>();
  for (const event of events) {
    const d = tagValue(event, 'd');
    if (d === undefined) {
      continue;
    }
    if (event.kind === KIND_PRODUCT && writers.has(event.pubkey)) {
      ds.add(d);
    } else if (event.kind === KIND_POLICY && event.pubkey === policyKey) {
      slugs.add(d);
    }
  }
  const filters = ds.size === 0 ? [] : writerDeletionFilters(writers, ds);
  if (policyKey !== undefined) {
    const addresses = [...slugs].map((slug) => `${KIND_POLICY}:${policyKey}:${slug}`);
    for (let start = 0; start < addresses.length; start += DELETION_ADDRESSES_PER_FILTER) {
      filters.push({
        kinds: [KIND_DELETION],
        authors: [policyKey],
        '#a': addresses.slice(start, start + DELETION_ADDRESSES_PER_FILTER),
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

/**
 * Build a store's catalog from everything read for it (5.1): the config must
 * name this worker's assistant key; products are the owner catalog (per `d`,
 * the newest version across the keys the owner authorizes by 30497 or 30490),
 * policies come from the config's policy key while it is an authorized catalog
 * key (1.4), newest per address, minus deleted ones. Returns undefined when the
 * store is not servable.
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
  const config = storeConfig(events, owner, now);
  if (!config || config.assistant !== getPublicKey(assistantSecretKey)) {
    return undefined;
  }
  const authority = events.filter(
    (event) => event.pubkey === owner && AUTHORITY_KINDS.includes(event.kind),
  );
  const keys = resolveStoreKeys(config, authority, now);
  // The owner catalog: per `d`, the newest version across every key the owner authorizes to write
  // it; the config's catalog key is the selling store when it is a capable one (D1). More than
  // the writers a reader reads fails closed: no products.
  const owned = ownerCatalogItems(events, owner, now, config.catalogKey);
  const items: CatalogItem[] = owned.ok ? owned.items : [];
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
  const catalog = new StoreCatalog(
    config,
    decryptPrivateConfig(config, assistantSecretKey),
    indexed,
    usedPolicies,
  );
  if (owned.ok) {
    const sellingStore = owned.context.sellingStore;
    LISTING_KEYS.set(
      catalog,
      new Set([...owned.writers.writers, ...(sellingStore === undefined ? [] : [sellingStore])]),
    );
  }
  return catalog;
}

/**
 * The keys a click may name a cached catalog's listing by: the owner catalog's
 * writers when it was built, and the store that sells it. Kept beside the
 * catalog, never on the wire.
 */
const LISTING_KEYS = new WeakMap<StoreCatalog, ReadonlySet<string>>();

/**
 * The cached catalog's own address of the listing `address` (`30402:<key>:<d>`)
 * names, or undefined: `d` must be listed and the key one of the owner
 * catalog's writers or its selling store (whichever writer's version won, so
 * the key need not be the winner's). A click is counted under the returned
 * address, never the client's string, so made-up keys cannot grow the counters.
 */
export function listedAddress(
  catalog: StoreCatalog | undefined,
  address: string,
): string | undefined {
  const parsed = parseAddress(address);
  if (catalog === undefined || parsed === undefined || parsed.kind !== KIND_PRODUCT) {
    return undefined;
  }
  const item = catalog.items.get(parsed.d);
  if (item === undefined || LISTING_KEYS.get(catalog)?.has(parsed.author) !== true) {
    return undefined;
  }
  return item.address;
}
