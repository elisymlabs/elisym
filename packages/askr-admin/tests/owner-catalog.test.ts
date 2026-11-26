import { KIND_CATALOG_AUTH } from '@elisym/askr';
import { decodeProductNaddr } from '@elisym/commerce';
import { describe, expect, it } from 'vitest';
import {
  OWNER_CATALOG_VECTORS,
  VECTOR_NOW,
  expectedCard,
  vectorQuery,
} from '../../askr/tests/shared/owner-catalog-vectors';
import type { RelayReader } from '../src/lib/relay';
import { countOwnerListed, readAuthority, readOwnerCatalogItems } from '../src/lib/store-data';

function readerOf(vector: (typeof OWNER_CATALOG_VECTORS)[number]): RelayReader {
  const query = vectorQuery(vector.events);
  return {
    query: async (filter) => {
      // Never an unfiltered kind 5 read.
      if (filter.kinds?.includes(5) === true) {
        expect(filter['#a']?.length).toBeGreaterThan(0);
      }
      return query([filter]);
    },
  };
}

describe('askr-admin owner catalog reads: the shared fixture vectors', () => {
  it.each(OWNER_CATALOG_VECTORS.map((vector) => [vector.name, vector] as const))(
    '%s',
    async (_name, vector) => {
      const reader = readerOf(vector);
      const preferred = vector.expect.preferredStore;
      const catalog = await readOwnerCatalogItems(reader, vector.owner, VECTOR_NOW, preferred);
      const authority = await readAuthority(reader, vector.owner, VECTOR_NOW);
      if (!Array.isArray(vector.expect.writers)) {
        expect(catalog.ok).toBe(false);
        expect(authority.writers.ok).toBe(false);
        expect(await countOwnerListed(reader, vector.owner, 'USD', VECTOR_NOW)).toBe(0);
        return;
      }
      if (!catalog.ok || !authority.writers.ok) {
        throw new Error('expected writers');
      }
      expect([...catalog.writers.writers].sort()).toEqual(vector.expect.writers);
      expect([...authority.writers.writers].sort()).toEqual(vector.expect.writers);
      const card = expectedCard(vector);
      if (card === undefined) {
        return;
      }
      const item = catalog.items.find((entry) => entry.d === vector.d);
      if (!card.shown) {
        expect(item).toBeUndefined();
        return;
      }
      expect(item?.author).toBe(card.author);
      if (card.payable !== undefined) {
        expect(item?.payable !== undefined).toBe(card.payable);
      }
      if (item?.payable !== undefined) {
        expect(decodeProductNaddr(item.payable.naddr)?.storePubkey).toBe(card.seller);
      }
    },
  );

  it('authority events carry what assertNotRevoked needs', async () => {
    const revoked = OWNER_CATALOG_VECTORS.find((vector) => vector.name.includes('revoked'));
    if (revoked === undefined) {
      throw new Error('a revoked vector is expected');
    }
    const authority = await readAuthority(readerOf(revoked), revoked.owner, VECTOR_NOW);
    expect(authority.events.some((event) => event.kind === KIND_CATALOG_AUTH)).toBe(true);
  });
});
