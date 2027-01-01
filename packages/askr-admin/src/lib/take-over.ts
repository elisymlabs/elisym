import {
  type CatalogItemInput,
  KIND_CATALOG_AUTH,
  type Visibility,
  parseCatalogItem,
} from '@elisym/askr';
import {
  type CatalogWriters,
  KIND_PRODUCT,
  type OwnerListing,
  ownerCatalog,
  ownerListing,
  tagValue,
} from '@elisym/commerce';
import type { NostrEvent } from 'nostr-tools';
import { verifyEvent } from 'nostr-tools/pure';
import { type CatalogApi, writeCatalog } from './catalog-writer';
import { npubOf } from './signer';
import { inputOfListing } from './store-data';

/**
 * How a writer leaves the owner catalog (D5). `retire`: every product whose
 * word is the departing key's is re-signed by a remaining writer (the server K)
 * as it stands. `compromised`: the departing key's events are discarded, so
 * each such product falls back to the remaining writers' newest version, or to
 * the one the owner picks.
 */
export type TakeOverMode = 'retire' | 'compromised';

/** One version as the review shows it: price, visibility and author. */
export interface ReviewVersion {
  author: string;
  title: string;
  price: { amount: string; currency: string };
  /** `deleted`: a tombstone, nothing shown. */
  visibility: Visibility | 'deleted';
  createdAt: number;
}

/** What the owner picks per product: the fallback, the departing key's version, or no version. */
export type TakeOverChoice = 'fallback' | 'keep' | 'drop';

/** One product whose word is the departing key's. */
export interface TakeOverEntry {
  d: string;
  /** The departing key's word on it now. */
  departing: ReviewVersion;
  /** What the product falls back to once the departing key's events no longer count. */
  fallback: ReviewVersion | undefined;
  /**
   * The departing key's word re-signed as the server K: its version as it is,
   * a hidden or removed one as `hidden`. Undefined when nothing of it parses.
   */
  keep: CatalogItemInput | undefined;
  /** A `hidden` version, for a product the owner takes off sale whatever the others say. */
  drop: CatalogItemInput | undefined;
}

function versionOf(listing: OwnerListing, now: number): ReviewVersion {
  const item = parseCatalogItem(readable(listing.event), { now });
  let visibility: ReviewVersion['visibility'] = item?.visibility ?? 'hidden';
  if (listing.status === 'removed') {
    visibility = listing.reason === 'deleted' ? 'deleted' : 'hidden';
  }
  return {
    author: listing.author,
    title: item?.title ?? listing.d,
    price: { amount: item?.price.amount ?? '', currency: item?.price.currency ?? '' },
    visibility,
    createdAt: listing.event.created_at,
  };
}

/** A hidden version read as on sale, so its fields parse (the reader drops hidden listings). */
function readable(event: NostrEvent): NostrEvent {
  return {
    ...event,
    tags: event.tags.map((tag) => (tag[0] === 'visibility' ? ['visibility', 'on-sale'] : tag)),
  };
}

function inputOf(event: NostrEvent | undefined, now: number, hidden: boolean) {
  if (event === undefined || event.kind !== KIND_PRODUCT) {
    return undefined;
  }
  const item = parseCatalogItem(readable(event), { now });
  return item === undefined ? undefined : inputOfListing(item, hidden);
}

/** The newest genuine version `author` signed of `d`, whatever removed it since. */
function newestOwnVersion(
  events: readonly NostrEvent[],
  author: string,
  d: string,
): NostrEvent | undefined {
  let newest: NostrEvent | undefined;
  for (const event of events) {
    if (
      event.kind !== KIND_PRODUCT ||
      event.pubkey !== author ||
      tagValue(event.tags, 'd') !== d ||
      (newest !== undefined && newest.created_at >= event.created_at) ||
      !verifyEvent(event)
    ) {
      continue;
    }
    newest = event;
  }
  return newest;
}

/**
 * The products whose word is `departing`'s (versions, `hidden` versions and
 * tombstones alike), with what each falls back to without it. `writers` are
 * the keys that write the catalog with the departing one among them.
 */
export function takeOverEntries(
  events: readonly NostrEvent[],
  writers: ReadonlySet<string>,
  departing: string,
  now: number,
): TakeOverEntry[] {
  const all = new Set([...writers, departing]);
  const remaining = new Set([...writers].filter((writer) => writer !== departing));
  const entries: TakeOverEntry[] = [];
  for (const [d, word] of ownerCatalog(events, all, now)) {
    if (word.author !== departing) {
      continue;
    }
    const fallbackWord = ownerListing(events, remaining, d, now);
    const fallback = fallbackWord === undefined ? undefined : versionOf(fallbackWord, now);
    // A tombstone has no fields: the departing key's last version, else the fallback's, hidden.
    const source =
      word.status === 'listed' || word.event.kind === KIND_PRODUCT
        ? word.event
        : (newestOwnVersion(events, departing, d) ?? fallbackWord?.event);
    const keep = inputOf(source, now, word.status !== 'listed');
    const drop = inputOf(source, now, true);
    entries.push({ d, departing: versionOf(word, now), fallback, keep, drop });
  }
  return entries.sort((left, right) => left.d.localeCompare(right.d));
}

/** The choice a review starts from: Retire keeps the departing word, Compromised drops it. */
export function defaultChoice(mode: TakeOverMode): TakeOverChoice {
  return mode === 'retire' ? 'keep' : 'fallback';
}

/**
 * The products the server K signs for a review: `keep` re-signs the departing
 * word, `drop` a hidden version (only where a fallback would show something),
 * `fallback` nothing.
 */
export function takeOverItems(
  entries: readonly TakeOverEntry[],
  choices: ReadonlyMap<string, TakeOverChoice>,
  mode: TakeOverMode,
): CatalogItemInput[] {
  const items: CatalogItemInput[] = [];
  for (const entry of entries) {
    const choice = choices.get(entry.d) ?? defaultChoice(mode);
    if (choice === 'keep' && entry.keep !== undefined) {
      items.push(entry.keep);
    } else if (choice === 'drop' && entry.drop !== undefined && entry.fallback !== undefined) {
      items.push(entry.drop);
    }
  }
  return items;
}

/** One key that writes the owner catalog, as the rollout inventory lists it (D5). */
export interface WriterEntry {
  key: string;
  /** An active 30497: Askr's server K, a self-host or agent key. */
  catalogKey: boolean;
  /** An active 30490: a PayCore store, a writer through PayCore. */
  storeKey: boolean;
  /** Products whose shown version is this key's. */
  listed: number;
  /** Products this key has any version of. */
  versions: number;
  /** When its 30497 lapses (NIP-40), unix seconds. */
  expiresAt?: number;
}

/** When the newest 30497 for `key` lapses, if it carries an expiration. */
export function catalogAuthExpiry(
  events: readonly NostrEvent[],
  owner: string,
  key: string,
): number | undefined {
  let newest: NostrEvent | undefined;
  for (const event of events) {
    if (
      event.kind === KIND_CATALOG_AUTH &&
      event.pubkey === owner &&
      tagValue(event.tags, 'd') === key &&
      (newest === undefined || event.created_at > newest.created_at)
    ) {
      newest = event;
    }
  }
  const expiration = newest === undefined ? undefined : tagValue(newest.tags, 'expiration');
  const at = expiration === undefined ? Number.NaN : Number(expiration);
  return Number.isSafeInteger(at) ? at : undefined;
}

/** Every key that writes the owner catalog now, with what it wrote: the rollout inventory (D5). */
export function writerInventory(
  events: readonly NostrEvent[],
  owner: string,
  writers: Extract<CatalogWriters, { ok: true }>,
  now: number,
): WriterEntry[] {
  const listed = new Map<string, number>();
  for (const word of ownerCatalog(events, writers.writers, now).values()) {
    if (word.status === 'listed') {
      listed.set(word.author, (listed.get(word.author) ?? 0) + 1);
    }
  }
  const versions = new Map<string, Set<string>>();
  for (const event of events) {
    const d = tagValue(event.tags, 'd');
    if (event.kind === KIND_PRODUCT && writers.writers.has(event.pubkey) && d !== undefined) {
      versions.set(event.pubkey, (versions.get(event.pubkey) ?? new Set()).add(d));
    }
  }
  return [...writers.writers].sort().map((key) => {
    const expiresAt = writers.catalogKeys.has(key)
      ? catalogAuthExpiry(events, owner, key)
      : undefined;
    return {
      key,
      catalogKey: writers.catalogKeys.has(key),
      storeKey: writers.storeKeys.has(key),
      listed: listed.get(key) ?? 0,
      versions: versions.get(key)?.size ?? 0,
      ...(expiresAt === undefined ? {} : { expiresAt }),
    };
  });
}

/** A key's name for a review: one of the labels given, else its npub. */
export function keyName(names: ReadonlyMap<string, string>, key: string): string {
  return names.get(key) ?? npubOf(key);
}

/**
 * Publish the take-over products as the server K and wait for its sync to end:
 * true only once every one reached the required relay (the server's paced sync
 * finished). Nothing to publish is done at once.
 */
export async function publishTakeOver(
  api: CatalogApi,
  items: readonly CatalogItemInput[],
  options: { pollMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<{ ok: true } | { ok: false; message: string }> {
  if (items.length === 0) {
    return { ok: true };
  }
  const sleep =
    options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const outcome = await writeCatalog({
    api,
    build: async () => ({ kind: 'send', change: { items, hide: [] } }),
    sleep,
    cancelled: () => false,
    onState: () => undefined,
    ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
  });
  if (outcome.kind === 'ok') {
    return { ok: true };
  }
  return {
    ok: false,
    message:
      outcome.kind === 'failed'
        ? outcome.message
        : 'Whether every product was taken over could not be read.',
  };
}
