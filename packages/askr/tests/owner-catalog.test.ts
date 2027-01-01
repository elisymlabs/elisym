import { decodeProductNaddr } from '@elisym/commerce';
import { describe, expect, it } from 'vitest';
import { ownerCatalogItem, ownerCatalogItems, readOwnerCatalog } from '../src/owner-catalog';
import {
  OWNER_CATALOG_VECTORS,
  VECTOR_NOW,
  expectedCard,
  vectorQuery,
} from './shared/owner-catalog-vectors';

describe('askr owner catalog: the shared fixture vectors', () => {
  it.each(OWNER_CATALOG_VECTORS.map((vector) => [vector.name, vector] as const))(
    '%s',
    async (_name, vector) => {
      const { owner, d } = vector;
      const preferred = vector.expect.preferredStore;
      const all = ownerCatalogItems(vector.events, owner, VECTOR_NOW, preferred);
      if (!Array.isArray(vector.expect.writers)) {
        expect(all.ok).toBe(false);
        const read = await readOwnerCatalog(vectorQuery(vector.events), owner, { now: VECTOR_NOW });
        expect(read.ok).toBe(false);
        expect(ownerCatalogItem(vector.events, owner, d, VECTOR_NOW)).toBeUndefined();
        return;
      }
      if (!all.ok) {
        throw new Error('expected writers');
      }
      expect([...all.writers.writers].sort()).toEqual(vector.expect.writers);

      // What the reads fetch is enough: the catalog over them equals the one over every event.
      const read = await readOwnerCatalog(vectorQuery(vector.events), owner, { now: VECTOR_NOW });
      const byD = await readOwnerCatalog(vectorQuery(vector.events), owner, {
        now: VECTOR_NOW,
        ds: [d],
      });
      if (!read.ok || !byD.ok) {
        throw new Error('expected a read');
      }
      const fromRead = ownerCatalogItems(read.events, owner, VECTOR_NOW, preferred);
      expect(fromRead.ok && fromRead.items).toEqual(all.items);
      expect(ownerCatalogItem(byD.events, owner, d, VECTOR_NOW, preferred)).toEqual(
        all.items.find((item) => item.d === d),
      );
      if (vector.expect.catalogDs !== undefined) {
        expect([...all.listings.keys()].sort()).toEqual([...vector.expect.catalogDs].sort());
      }

      const card = expectedCard(vector);
      if (card === undefined) {
        return;
      }
      const item = ownerCatalogItem(vector.events, owner, d, VECTOR_NOW, preferred);
      if (!card.shown) {
        expect(item).toBeUndefined();
        return;
      }
      expect(item?.author).toBe(card.author);
      expect(item?.address).toBe(`30402:${all.context.sellingStore ?? card.author}:${d}`);
      if (card.payable !== undefined) {
        expect(item?.payable !== undefined).toBe(card.payable);
      }
      if (item?.payable !== undefined) {
        expect(decodeProductNaddr(item.payable.naddr)?.storePubkey).toBe(card.seller);
      }
      if (vector.expect.sellingStore !== undefined) {
        expect(all.context.sellingStore ?? null).toBe(vector.expect.sellingStore);
      }
    },
  );
});
