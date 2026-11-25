import {
  ASKR_RELAYS,
  type CatalogItem,
  D_TAG_RE,
  type SyncRelayClient,
  parseCatalogItem,
} from '@elisym/askr';
import { KIND_PRODUCT } from '@elisym/commerce';
import type { NostrEvent } from 'nostr-tools';
import { verifyEvent } from 'nostr-tools/pure';

const KIND_DELETION = 5;

function dOf(event: NostrEvent): string | undefined {
  return event.tags.find((tag) => tag[0] === 'd')?.[1];
}

/** K's listings as Askr reads them, by `d`; `hidden` names those K hid (read as if on sale). */
export interface CatalogListings {
  items: Map<string, CatalogItem>;
  hidden: Set<string>;
}

function isHidden(event: NostrEvent): boolean {
  return event.tags.some((tag) => tag[0] === 'visibility' && tag[1] === 'hidden');
}

/** A listing as Askr reads it, a hidden one included: read as if it were on sale. */
function readListing(event: NostrEvent): CatalogItem | undefined {
  const shown = isHidden(event)
    ? {
        ...event,
        tags: event.tags.map((tag) => (tag[0] === 'visibility' ? ['visibility', 'on-sale'] : tag)),
      }
    : event;
  // `now: 0`: an expired listing is still the merchant's data, never overwritten as a new one.
  return parseCatalogItem(shown, { now: 0 });
}

/**
 * Every product K lists on the relay (5.4, 5.6), hidden, expired and other-currency ones
 * included, unlike the loaded catalog: its newest genuine version per `d` (a tie goes to the lower
 * id, NIP-01), unless deleted (NIP-09) at or after it. An import plans and merges against these,
 * so a hidden product is updated in place, never republished as a new one; a media file one of
 * them shows is in use.
 */
export async function catalogListings(
  client: SyncRelayClient,
  key: string,
): Promise<CatalogListings> {
  const events = await client.query(ASKR_RELAYS, {
    kinds: [KIND_PRODUCT, KIND_DELETION],
    authors: [key],
  });
  const genuine = events.filter((event) => event.pubkey === key && verifyEvent(event));
  const newest = new Map<string, NostrEvent>();
  for (const event of genuine) {
    const d = dOf(event);
    if (event.kind !== KIND_PRODUCT || d === undefined || !D_TAG_RE.test(d)) {
      continue;
    }
    const current = newest.get(d);
    if (
      current === undefined ||
      event.created_at > current.created_at ||
      (event.created_at === current.created_at && event.id < current.id)
    ) {
      newest.set(d, event);
    }
  }
  const deletedAt = new Map<string, number>();
  const prefix = `${KIND_PRODUCT}:${key}:`;
  for (const event of genuine) {
    if (event.kind !== KIND_DELETION) {
      continue;
    }
    for (const tag of event.tags) {
      if (tag[0] === 'a' && tag[1]?.startsWith(prefix)) {
        const d = tag[1].slice(prefix.length);
        deletedAt.set(d, Math.max(deletedAt.get(d) ?? -1, event.created_at));
      }
    }
  }
  const listings: CatalogListings = { items: new Map(), hidden: new Set() };
  for (const [d, event] of newest) {
    if ((deletedAt.get(d) ?? -1) >= event.created_at) {
      continue;
    }
    const item = readListing(event);
    if (item !== undefined) {
      listings.items.set(d, item);
      if (isHidden(event)) {
        listings.hidden.add(d);
      }
    }
  }
  return listings;
}
