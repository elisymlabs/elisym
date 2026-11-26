/**
 * The owner catalog as the hosted admin shows it (P4 "admin views = owner
 * catalog"): per `d`, the effective version across the owner's writers
 * (commerce `ownerCatalog`, the only resolution rule), read from the offer
 * relays through the EOSE gate (merchant-node `readOwnerCatalog`) with a
 * short-lived pool. While the server does not sell the owner catalog (D11)
 * only the store's own listings count, as buyers then read them. Fields
 * PayCore does not edit (images, topics, attributes, options, variants) are
 * shown read-only: the setup pass copies them from the effective version.
 */
import {
  KIND_DELETION,
  KIND_PAYTO,
  KIND_PRODUCT,
  MAX_FUTURE_SKEW_SECS,
  type ListingAttr,
  listingPayability,
  newestSigned,
  ownerCatalog,
  paytoAssets,
} from '@elisym/commerce';
import { readOwnerCatalog } from '@merchant-node/catalog-reads';
import { OFFER_RELAYS } from '@merchant-node/constants';
import { listeningPool } from '@merchant-node/relay-pool';
import { nodeWriters } from '@merchant-node/setup-ledger';
import type { NostrEvent } from 'nostr-tools';
import type { AuthorityReadPool } from './authority';

/** One `d` of the owner catalog: its effective version (or what removes it). */
export interface CatalogEntry {
  d: string;
  /** The effective event (a version or a tombstone). */
  id: string;
  author: string;
  createdAt: number;
  /** The store's own version: its row is what it says. */
  own: boolean;
  status: 'listed' | 'removed';
  /** Why the newest word removes `d` (`deleted`, `hidden`, `expired`, `unparseable`). */
  removal?: string;
  /** The PayCore fields of a listed version. */
  title?: string;
  summary?: string;
  description?: string;
  price?: { amount: string; currency: string };
  visibility?: string;
  payable?: boolean;
  /** Read-only here, kept by every edit (copied from this version). */
  readOnly?: {
    images: string[];
    topics: string[];
    links: string[];
    attrs: ListingAttr[];
    sku?: string;
    sourceId?: string;
    options: number;
    variants: number;
    priceFrom: boolean;
  };
}

/**
 * A version (or own-listing deletion) of `d` by another writer dated beyond
 * the skew window: once its date comes into the window it replaces whatever
 * the store publishes now ("a pending version by <key> dated <t> will replace
 * this").
 */
export interface PendingVersion {
  d: string;
  author: string;
  createdAt: number;
}

export type StoreCatalogRead =
  | { ok: true; entries: CatalogEntry[]; pending: PendingVersion[] }
  | { ok: false; problem: string };

/** The `d`s a 30402 or an own-listing deletion by `author` speaks of. */
function dsOf(event: NostrEvent): string[] {
  if (event.kind === KIND_PRODUCT) {
    const d = event.tags.find((tag) => tag[0] === 'd')?.[1];
    return d === undefined ? [] : [d];
  }
  if (event.kind !== KIND_DELETION) {
    return [];
  }
  const prefix = `${KIND_PRODUCT}:${event.pubkey}:`;
  return event.tags.flatMap((tag) =>
    tag[0] === 'a' && typeof tag[1] === 'string' && tag[1].startsWith(prefix)
      ? [tag[1].slice(prefix.length)]
      : [],
  );
}

/** Other writers' versions dated beyond the skew window, each (d, author, date) once, sorted. */
export function pendingForeignVersions(
  events: readonly NostrEvent[],
  writers: ReadonlySet<string>,
  storePubkey: string,
  now: number,
): PendingVersion[] {
  const horizon = now + MAX_FUTURE_SKEW_SECS;
  const seen = new Map<string, PendingVersion>();
  for (const event of events) {
    if (!writers.has(event.pubkey) || event.pubkey === storePubkey || event.created_at <= horizon) {
      continue;
    }
    for (const d of dsOf(event)) {
      const key = `${d}\n${event.pubkey}\n${event.created_at}`;
      seen.set(key, { d, author: event.pubkey, createdAt: event.created_at });
    }
  }
  return [...seen.values()].sort(
    (left, right) => left.d.localeCompare(right.d, 'en') || left.createdAt - right.createdAt,
  );
}

export interface StoreCatalogOptions {
  relays?: readonly string[];
  makePool?: () => AuthorityReadPool;
  /** D11: off, only the store's own listings count. */
  catalogEnabled?: boolean;
  /** Seconds. */
  now?: () => number;
}

/** The owner catalog `owner` (the owner buyers anchor the store on) offers through `storePubkey`. */
export async function readStoreCatalog(
  owner: string,
  storePubkey: string,
  options: StoreCatalogOptions = {},
): Promise<StoreCatalogRead> {
  const now = (options.now ?? (() => Math.floor(Date.now() / 1000)))();
  const pool = (options.makePool ?? listeningPool)();
  try {
    const read = await readOwnerCatalog(pool, options.relays ?? OFFER_RELAYS, owner, now);
    if (!read.ok) {
      return read;
    }
    const writers = nodeWriters(read.writers, storePubkey, options.catalogEnabled === true);
    const payto = newestSigned(read.events, KIND_PAYTO, owner, now);
    const assets = payto === undefined ? [] : paytoAssets(payto);
    const entries = [...ownerCatalog(read.events, writers, now).values()].map(
      (effective): CatalogEntry => {
        const base = {
          d: effective.d,
          id: effective.event.id,
          author: effective.author,
          createdAt: effective.event.created_at,
          own: effective.author === storePubkey,
        };
        if (effective.status === 'removed') {
          return { ...base, status: 'removed', removal: effective.reason };
        }
        const { listing } = effective;
        return {
          ...base,
          status: 'listed',
          title: listing.title,
          ...(listing.summary === undefined ? {} : { summary: listing.summary }),
          description: listing.description,
          price: { amount: listing.price.amount, currency: listing.price.currency },
          visibility: listing.visibility,
          payable: listingPayability(listing, assets, now).payable,
          readOnly: {
            images: listing.images,
            topics: listing.topics,
            links: listing.links,
            attrs: listing.attrs,
            ...(listing.sku === undefined ? {} : { sku: listing.sku }),
            ...(listing.sourceId === undefined ? {} : { sourceId: listing.sourceId }),
            options: listing.options.length,
            variants: listing.variants.length,
            priceFrom: listing.priceFrom,
          },
        };
      },
    );
    return {
      ok: true,
      entries: entries.sort((left, right) => (left.d < right.d ? -1 : 1)),
      pending: pendingForeignVersions(read.events, writers, storePubkey, now),
    };
  } finally {
    pool.destroy();
  }
}
