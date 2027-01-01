import { type StoreConfig, parseConfig, buildConfigEvent } from '@elisym/askr';
import { decodeProductNaddr } from '@elisym/commerce';
import type { NostrEvent } from 'nostr-tools';
import type { Filter } from 'nostr-tools/filter';
import { describe, expect, it } from 'vitest';
import {
  OWNER_CATALOG_VECTORS,
  type ResolvedVector,
  VECTOR_NOW,
  expectedCard,
  vectorQuery,
} from '../../askr/tests/shared/owner-catalog-vectors';
import { CardCache, resolveCards } from '../src/cards';
import { CARD_CACHE_PREFIX } from '../src/constants';
import { readStoreEvents } from '../src/store-data';
import { MemoryStorage, makeStore, sign } from './fixtures';

/** A config for the vector's owner: the vectors carry none, and their owner key is not in them. */
function configFor(vector: ResolvedVector, catalogKey: string): StoreConfig {
  const store = makeStore();
  const parsed = parseConfig(
    sign(buildConfigEvent(store.configInput, store.owner.secretKey), store.owner),
  );
  if (parsed === undefined) {
    throw new Error('config did not parse');
  }
  return { ...parsed, owner: vector.owner, catalogKey };
}

/** The writers a vector expects, as an address can name them. */
function writersOf(vector: ResolvedVector): string[] {
  return Array.isArray(vector.expect.writers) ? vector.expect.writers : [];
}

describe('widget cards: the shared owner-catalog vectors', () => {
  it.each(OWNER_CATALOG_VECTORS.map((vector) => [vector.name, vector] as const))(
    '%s',
    async (_name, vector) => {
      const card = expectedCard(vector);
      const query = vectorQuery(vector.events);
      // The widget's own store reads (storeFilters, then the authorities' #a deletions and the
      // store profiles), over a relay that answers filters as a relay would.
      const authorityEvents = await readStoreEvents(vector.owner, query, VECTOR_NOW);
      const named = card?.shown === true ? card.author : (writersOf(vector)[0] ?? vector.owner);
      const address = `30402:${named}:${vector.d}`;
      const queries: Filter[][] = [];
      const cards = await resolveCards([address], {
        config: configFor(vector, vector.expect.preferredStore ?? named),
        authorityEvents,
        query: async (filters) => {
          queries.push(filters);
          return query(filters);
        },
        cache: new CardCache(new MemoryStorage()),
        now: VECTOR_NOW,
      });
      if (!Array.isArray(vector.expect.writers)) {
        // More than 32 writers: no cards, nothing fetched.
        expect(cards.size).toBe(0);
        expect(queries).toHaveLength(0);
        return;
      }
      if (card === undefined) {
        return;
      }
      const item = cards.get(address);
      if (!card.shown) {
        expect(item).toBeUndefined();
        return;
      }
      expect(item?.author).toBe(card.author);
      expect(item?.d).toBe(vector.d);
      const sellingStore = vector.expect.sellingStore ?? undefined;
      if (sellingStore !== undefined) {
        expect(item?.address).toBe(`30402:${sellingStore}:${vector.d}`);
      }
      if (card.payable !== undefined) {
        expect(item?.payable !== undefined).toBe(card.payable);
      }
      if (item?.payable !== undefined) {
        expect(decodeProductNaddr(item.payable.naddr)?.storePubkey).toBe(card.seller);
      }
    },
  );
});

describe('widget cards by owner and d', () => {
  const vector = OWNER_CATALOG_VECTORS[0];
  if (vector === undefined) {
    throw new Error('no vectors');
  }
  const [store, catalogKey] = writersOf(vector);
  if (store === undefined || catalogKey === undefined) {
    throw new Error('the first vector has two writers');
  }

  it('resolves an address naming K into the card sold by S, and one naming S into the same card from the O:d cache', async () => {
    const query = vectorQuery(vector.events);
    const authorityEvents = await readStoreEvents(vector.owner, query, VECTOR_NOW);
    const storage = new MemoryStorage();
    const queries: Filter[][] = [];
    const options = {
      config: configFor(vector, catalogKey),
      authorityEvents,
      query: async (filters: Filter[]) => {
        queries.push(filters);
        return query(filters);
      },
      cache: new CardCache(storage),
      now: VECTOR_NOW,
    };
    const byK = `30402:${catalogKey}:${vector.d}`;
    const byS = `30402:${store}:${vector.d}`;
    const first = await resolveCards([byK], options);
    expect(first.get(byK)?.address).toBe(byS);
    expect(first.get(byK)?.author).toBe(catalogKey);
    expect(decodeProductNaddr(first.get(byK)?.payable?.naddr ?? '')?.storePubkey).toBe(store);
    const second = await resolveCards([byS], options);
    expect(second.get(byS)).toEqual(first.get(byK));
    expect(queries).toHaveLength(1);
    const cached = storage.getItem(`${CARD_CACHE_PREFIX}${vector.owner}:${vector.d}`);
    expect(cached === null ? undefined : JSON.parse(cached).event?.pubkey).toBe(catalogKey);
  });

  it('an address by a key that writes nothing for the owner is dropped without a fetch', async () => {
    const query = vectorQuery(vector.events);
    const authorityEvents = await readStoreEvents(vector.owner, query, VECTOR_NOW);
    const queries: Filter[][] = [];
    const cards = await resolveCards([`30402:${'ab'.repeat(32)}:${vector.d}`], {
      config: configFor(vector, catalogKey),
      authorityEvents,
      query: async (filters: Filter[]) => {
        queries.push(filters);
        return [] as NostrEvent[];
      },
      cache: new CardCache(new MemoryStorage()),
      now: VECTOR_NOW,
    });
    expect(cards.size).toBe(0);
    expect(queries).toHaveLength(0);
  });

  it('a cached version by a key no longer writing the catalog is read again', async () => {
    const query = vectorQuery(vector.events);
    const authorityEvents = await readStoreEvents(vector.owner, query, VECTOR_NOW);
    const cache = new CardCache(new MemoryStorage());
    const winner = vector.events.find((event) => event.kind === 30402);
    if (winner === undefined) {
      throw new Error('no listing');
    }
    cache.set(vector.owner, vector.d, {
      at: VECTOR_NOW,
      event: { ...winner, pubkey: 'cd'.repeat(32) },
    });
    let fetched = 0;
    const cards = await resolveCards([`30402:${catalogKey}:${vector.d}`], {
      config: configFor(vector, catalogKey),
      authorityEvents,
      query: async (filters) => {
        fetched += 1;
        return query(filters);
      },
      cache,
      now: VECTOR_NOW,
    });
    expect(fetched).toBe(1);
    expect(cards.size).toBe(1);
  });
});
