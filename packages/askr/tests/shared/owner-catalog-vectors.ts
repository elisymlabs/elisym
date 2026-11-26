/**
 * The owner-catalog fixture vectors (`packages/commerce/tests/fixtures/owner-catalog.json`,
 * docs/plans/owner-catalog.md P0) as every Askr reader's tests run them, and
 * what an Askr reader shows for each. Shared by the reader packages' tests
 * through a relative import; it uses only the published `@elisym/commerce`
 * surface.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KIND_STORE_AUTH, activeAuthorizedKeys, sellingStore } from '@elisym/commerce';
import type { Filter, NostrEvent } from 'nostr-tools';
import { matchFilter } from 'nostr-tools/filter';

export interface OwnerCatalogVector {
  name: string;
  owner?: string;
  d?: string;
  events: NostrEvent[];
  expect: {
    writers: string[] | { refusal: 'too_many_writers' };
    listing?:
      | { status: 'listed'; id: string; author: string }
      | { status: 'removed'; reason: string; id: string }
      | null;
    payable?: true | string;
    sellingStore?: string | null;
    preferredStore?: string;
    catalogDs?: string[];
  };
}

interface VectorFile {
  now: number;
  owner: string;
  d: string;
  cases: OwnerCatalogVector[];
}

const HERE = dirname(fileURLToPath(import.meta.url));
const FILE: VectorFile = JSON.parse(
  readFileSync(
    join(HERE, '..', '..', '..', 'commerce', 'tests', 'fixtures', 'owner-catalog.json'),
    'utf8',
  ),
);

/** The vectors' clock. */
export const VECTOR_NOW = FILE.now;

/** One vector with its owner and `d` filled in. */
export interface ResolvedVector extends OwnerCatalogVector {
  owner: string;
  d: string;
}

export const OWNER_CATALOG_VECTORS: readonly ResolvedVector[] = FILE.cases.map((entry) => ({
  ...entry,
  owner: entry.owner ?? FILE.owner,
  d: entry.d ?? FILE.d,
}));

/** What an Askr reader shows for a vector's `d`: nothing, or an item by `author`, payable or not. */
export type ExpectedCard =
  | { shown: false }
  | {
      shown: true;
      author: string;
      /** Undefined when the vector says nothing about payability. */
      payable?: boolean;
      /** The store the item's address and naddr name, when one sells it. */
      seller?: string;
    };

/**
 * The card a vector's `d` makes: shown when the owner catalog lists it;
 * payable when the vector says PayCore can sell it and a store of the owner
 * sells it (the selling store, or with none the store key that wrote it).
 */
export function expectedCard(vector: ResolvedVector): ExpectedCard | undefined {
  const { listing } = vector.expect;
  if (listing === undefined || !Array.isArray(vector.expect.writers)) {
    return undefined;
  }
  if (listing === null || listing.status === 'removed') {
    return { shown: false };
  }
  const preferred = vector.expect.preferredStore;
  const capable = sellingStore(vector.events, vector.owner, VECTOR_NOW, preferred);
  const storeKeys = activeAuthorizedKeys(vector.events, vector.owner, VECTOR_NOW, KIND_STORE_AUTH);
  const seller = capable ?? (storeKeys.has(listing.author) ? listing.author : undefined);
  const card: ExpectedCard = { shown: true, author: listing.author };
  if (seller !== undefined) {
    card.seller = seller;
  }
  if (vector.expect.payable !== undefined) {
    card.payable = vector.expect.payable === true && seller !== undefined;
  }
  return card;
}

/** A relay over `events` that answers each filter as a relay would (`matchFilter`, tags included). */
export function vectorQuery(
  events: readonly NostrEvent[],
): (filters: Filter[]) => Promise<NostrEvent[]> {
  return async (filters) => {
    // By object, not id: a forged copy may share a genuine event's id.
    const matched = new Set<NostrEvent>();
    for (const filter of filters) {
      for (const event of events) {
        if (matchFilter(filter, event)) {
          matched.add(event);
        }
      }
    }
    return [...matched];
  };
}
