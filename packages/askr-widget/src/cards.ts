import {
  type CatalogItem,
  type StoreConfig,
  catalogContext,
  catalogItemOf,
  parseAddress,
  writerDeletionFilters,
  writerListingsFilters,
} from '@elisym/askr';
import type { Component } from '@elisym/askr/chat';
import { catalogWriters, isEventShaped, ownerListing } from '@elisym/commerce';
import type { NostrEvent } from 'nostr-tools';
import {
  CARD_CACHE_PREFIX,
  CARD_CACHE_TTL_SECS,
  KIND_PRODUCT,
  MAX_CARD_ADDRESSES,
} from './constants';
import { type KeyValueStorage, readItem, writeItem } from './storage';
import type { RelayQuery } from './store-data';

/** Every product address an answer's components name, in order of first mention. */
export function componentAddresses(components: readonly Component[]): string[] {
  const addresses: string[] = [];
  for (const component of components) {
    if (component.type === 'products') {
      addresses.push(...component.picks.map((pick) => pick.address));
    } else if (component.type === 'comparison') {
      addresses.push(...component.addresses);
    } else if (component.type === 'plan') {
      for (const step of component.steps) {
        addresses.push(...step.addresses);
      }
    }
  }
  return [...new Set(addresses)];
}

interface CachedCard {
  /** When it was fetched, unix seconds. */
  at: number;
  /**
   * The owner catalog's winning version of the `d` as fetched, or null for a
   * `d` no writer lists (missing, deleted or hidden).
   */
  event: NostrEvent | null;
}

/**
 * Resolved listings in sessionStorage (4.3), keyed by the owner and `d` (one
 * owner catalog, whichever writer an address names), re-read through the same
 * parser on every use.
 */
export class CardCache {
  constructor(private readonly storage: KeyValueStorage | undefined) {}

  get(owner: string, d: string, now: number): CachedCard | undefined {
    const raw = readItem(this.storage, `${CARD_CACHE_PREFIX}${owner}:${d}`);
    if (raw === undefined) {
      return undefined;
    }
    try {
      const value: unknown = JSON.parse(raw);
      if (typeof value !== 'object' || value === null) {
        return undefined;
      }
      const at: unknown = Reflect.get(value, 'at');
      const event: unknown = Reflect.get(value, 'event');
      if (typeof at !== 'number' || now - at > CARD_CACHE_TTL_SECS || now < at) {
        return undefined;
      }
      if (event === null) {
        return { at, event: null };
      }
      return isEventShaped(event) ? { at, event } : undefined;
    } catch {
      return undefined;
    }
  }

  set(owner: string, d: string, card: CachedCard): void {
    writeItem(this.storage, `${CARD_CACHE_PREFIX}${owner}:${d}`, JSON.stringify(card));
  }
}

export interface ResolveCardsOptions {
  config: StoreConfig;
  /** `StoreData.authorityEvents`: what the writers, the selling store and the coins are read from. */
  authorityEvents: readonly NostrEvent[];
  query: RelayQuery;
  cache: CardCache;
  /** Gateway-corrected unix seconds. */
  now: number;
}

/**
 * Resolve an answer's addresses into cards (4.3): never from message text,
 * always from the widget's own fetch of the owner catalog. At most 50
 * distinct addresses per answer; an address is resolved by the owner and its
 * `d`, and only when it names a key that writes the owner's catalog now
 * (anything else is dropped without a fetch). One batched REQ (the writers'
 * listings by `#d`, plus their kind 5 deletions naming those `d`s) covers the
 * `d`s not cached; per `d` the newest version across the writers wins.
 * Removed, expired, hidden, unknown-visibility and unresolvable listings are
 * absent from the result, which is keyed by the addresses asked for.
 */
export async function resolveCards(
  addresses: readonly string[],
  options: ResolveCardsOptions,
): Promise<Map<string, CatalogItem>> {
  const { config, now } = options;
  const { owner } = config;
  const writers = catalogWriters(options.authorityEvents, owner, now);
  if (!writers.ok) {
    return new Map();
  }
  const budgeted = [...new Set(addresses)].slice(0, MAX_CARD_ADDRESSES);
  const wanted = new Map<string, string>();
  for (const address of budgeted) {
    const parsed = parseAddress(address);
    if (
      parsed !== undefined &&
      parsed.kind === KIND_PRODUCT &&
      writers.writers.has(parsed.author)
    ) {
      wanted.set(address, parsed.d);
    }
  }
  const winners = new Map<string, NostrEvent | null>();
  const missing: string[] = [];
  for (const d of new Set(wanted.values())) {
    const cached = options.cache.get(owner, d, now);
    // A cached version by a key that no longer writes the catalog is read again.
    if (cached && (cached.event === null || writers.writers.has(cached.event.pubkey))) {
      winners.set(d, cached.event);
    } else {
      missing.push(d);
    }
  }
  if (missing.length > 0) {
    const events = await options.query([
      ...writerListingsFilters(writers.writers, missing),
      ...writerDeletionFilters(writers.writers, missing),
    ]);
    for (const d of missing) {
      const word = ownerListing(events, writers.writers, d, now);
      const winner = word?.status === 'listed' ? word.event : null;
      winners.set(d, winner);
      options.cache.set(owner, d, { at: now, event: winner });
    }
  }
  const context = catalogContext(options.authorityEvents, owner, writers, now, config.catalogKey);
  const cards = new Map<string, CatalogItem>();
  for (const [address, d] of wanted) {
    const winner = winners.get(d);
    if (!winner) {
      continue;
    }
    // The winner was signature checked when it won; a cached copy is re-read by the same rules.
    const item = catalogItemOf(ownerListing([winner], writers.writers, d, now), context);
    if (item && item.d === d) {
      cards.set(address, item);
    }
  }
  return cards;
}
