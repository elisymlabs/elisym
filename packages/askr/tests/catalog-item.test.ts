import { buildProductEvent } from '@elisym/commerce';
import { describe, expect, it } from 'vitest';
import {
  buildCatalogItemEvent,
  catalogAddress,
  determinedVariant,
  parseAddress,
  parseCatalogItem,
  productPageUrl,
} from '../src/events/catalog-item';
import { CatalogItemInputSchema } from '../src/index';
import { NOW, sign, testKey } from './fixtures';

const key = testKey();

function shirt() {
  return buildCatalogItemEvent({
    d: 'shopify:123',
    title: 'Linen shirt',
    summary: 'Breathable',
    description: 'A shirt.',
    price: { amount: '49.90', currency: 'USD' },
    images: ['https://cdn.example.com/a.jpg'],
    topics: ['shirts'],
    url: 'https://shop.example.com/products/linen-shirt',
    sku: 'LS-1',
    sourceId: '123',
    attrs: [{ name: 'material', value: 'linen' }],
    options: [
      { name: 'size', values: ['S', 'M'] },
      { name: 'color', values: ['white', 'blue'] },
    ],
    variants: [
      { id: 'v1', price: '49.90', available: true, values: ['S', 'white'] },
      { id: 'v2', price: '54.90', available: false, values: ['M', 'blue'] },
      { id: 'v3', price: '59.90', available: true, values: ['M', '*'] },
    ],
    createdAt: NOW - 10,
  });
}

describe('catalog item input, malformed prices', () => {
  it('reports a malformed price on a product with variants, never throws', () => {
    const base = {
      d: 'p1',
      title: 'Shirt',
      price: { amount: '10', currency: 'USD' },
      options: [{ name: 'size', values: ['S'] }],
      variants: [{ id: 'v1', price: '10', available: true, values: ['S'] }],
    };
    for (const bad of ['x', '', 'en', '1e3']) {
      const listing = { ...base, price: { amount: bad, currency: 'USD' } };
      expect(() => CatalogItemInputSchema.safeParse(listing)).not.toThrow();
      expect(CatalogItemInputSchema.safeParse(listing).success).toBe(false);
      const variant = { ...base, variants: [{ ...base.variants[0], price: bad }] };
      expect(() => CatalogItemInputSchema.safeParse(variant)).not.toThrow();
      expect(CatalogItemInputSchema.safeParse(variant).success).toBe(false);
    }
    // The cross-field rules still run next to a malformed price.
    const twice = {
      ...base,
      price: { amount: 'x', currency: 'USD' },
      variants: [base.variants[0], base.variants[0]],
    };
    const parsed = CatalogItemInputSchema.safeParse(twice);
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((issue) => issue.message)).toContain(
      'variant ids must be unique',
    );
    expect(CatalogItemInputSchema.safeParse(base).success).toBe(true);
  });
});

describe('catalog items', () => {
  it('round-trips through the builder and the reader', () => {
    const event = sign(shirt(), key);
    const item = parseCatalogItem(event, { now: NOW });
    expect(item).toMatchObject({
      author: key.pubkey,
      d: 'shopify:123',
      address: catalogAddress(key.pubkey, 'shopify:123'),
      title: 'Linen shirt',
      price: { amount: '49.90', currency: 'USD' },
      priceFrom: true,
      sku: 'LS-1',
      sourceId: '123',
      attrs: [{ name: 'material', value: 'linen' }],
      visibility: 'on-sale',
    });
    expect(item?.variants.map((variant) => variant.id)).toEqual(['v1', 'v2', 'v3']);
  });

  it('never writes payment tags', () => {
    const tags = shirt().tags.map((tag) => tag[0]);
    expect(tags).not.toContain('accept');
    expect(tags).not.toContain('endpoint');
  });

  it('refuses a reserved attr name in the builder', () => {
    expect(() =>
      buildCatalogItemEvent({
        d: 'x',
        title: 'X',
        price: { amount: '1', currency: 'USD' },
        attrs: [{ name: 'sku', value: 'a' }],
      }),
    ).toThrow();
  });

  it('refuses a variant inconsistent with its options in the builder', () => {
    expect(() =>
      buildCatalogItemEvent({
        d: 'x',
        title: 'X',
        price: { amount: '1', currency: 'USD' },
        options: [{ name: 'size', values: ['S'] }],
        variants: [{ id: 'v', price: '1', available: true, values: ['XL'] }],
      }),
    ).toThrow();
  });

  it('drops variants that break the invariant on read', () => {
    const template = shirt();
    template.tags.push(['variant', 'bad', '1', '1', 'XXL', 'white']);
    template.tags.push(['variant', 'short', '1', '1', 'S']);
    const item = parseCatalogItem(sign(template, key), { now: NOW });
    expect(item?.variants.map((variant) => variant.id)).toEqual(['v1', 'v2', 'v3']);
  });

  it('treats hidden, unknown visibility and expired listings as absent', () => {
    const hidden = shirt();
    hidden.tags = hidden.tags.map((tag) =>
      tag[0] === 'visibility' ? ['visibility', 'hidden'] : tag,
    );
    expect(parseCatalogItem(sign(hidden, key), { now: NOW })).toBeUndefined();
    const odd = shirt();
    odd.tags = odd.tags.map((tag) => (tag[0] === 'visibility' ? ['visibility', 'archived'] : tag));
    expect(parseCatalogItem(sign(odd, key), { now: NOW })).toBeUndefined();
    const expired = shirt();
    expired.tags.push(['expiration', String(NOW - 1)]);
    expect(parseCatalogItem(sign(expired, key), { now: NOW })).toBeUndefined();
  });

  it('reads pre-order and sold-out as shown', () => {
    const soldOut = shirt();
    soldOut.tags = soldOut.tags.map((tag) =>
      tag[0] === 'visibility' ? ['visibility', 'sold-out'] : tag,
    );
    expect(parseCatalogItem(sign(soldOut, key), { now: NOW })?.visibility).toBe('sold-out');
  });

  it('picks the product page only on an allowed origin', () => {
    const item = parseCatalogItem(sign(shirt(), key), { now: NOW });
    expect(item && productPageUrl(item, ['https://shop.example.com'])).toBe(
      'https://shop.example.com/products/linen-shirt',
    );
    expect(item && productPageUrl(item, ['https://evil.example.com'])).toBeUndefined();
  });

  it('splits an address on the first two colons only', () => {
    expect(parseAddress(catalogAddress(key.pubkey, 'google:habc'))).toEqual({
      kind: 30402,
      author: key.pubkey,
      d: 'google:habc',
    });
    expect(parseAddress('30402:nothex:x')).toBeUndefined();
  });
});

describe('determinedVariant', () => {
  const item = parseCatalogItem(sign(shirt(), key), { now: NOW });

  it('finds the one variant a full pick matches', () => {
    expect(item && determinedVariant(item, { size: 'S', color: 'white' })?.id).toBe('v1');
  });

  it('never determines a variant with *', () => {
    expect(item && determinedVariant(item, { size: 'M', color: 'white' })).toBeUndefined();
  });

  it('refuses a pick that matches several variants', () => {
    // M + blue matches v2 exactly and v3 through *.
    expect(item && determinedVariant(item, { size: 'M', color: 'blue' })).toBeUndefined();
  });

  it('needs no pick for a single-variant product', () => {
    const single = parseCatalogItem(
      sign(
        buildCatalogItemEvent({
          d: 'mug',
          title: 'Mug',
          price: { amount: '9', currency: 'USD' },
          variants: [{ id: 'only', price: '9', available: true, values: [] }],
        }),
        key,
      ),
      { now: NOW },
    );
    expect(single && determinedVariant(single, {})?.id).toBe('only');
  });
});

describe('the owner catalog listing schema', () => {
  it("buildCatalogItemEvent is commerce's buildProductEvent within Askr's caps", () => {
    const input = {
      d: 'tee:blue',
      title: 'Tee',
      summary: 'A tee',
      description: 'Soft.',
      price: { amount: '12', currency: 'USD' },
      images: ['https://shop.example/tee.png'],
      topics: ['tees'],
      url: 'https://shop.example/tee',
      sku: 'T-1',
      sourceId: 'gid://1',
      attrs: [{ name: 'material', value: 'cotton' }],
      options: [{ name: 'size', values: ['S', 'M'] }],
      variants: [
        { id: 's', price: '12', available: true, values: ['S'] },
        { id: 'm', price: '14', available: true, values: ['M'] },
      ],
      createdAt: NOW,
    };
    expect(buildCatalogItemEvent(input)).toEqual(buildProductEvent(input));
  });

  it('refuses a d the owner catalog never takes, and a reader drops one', () => {
    for (const d of ['.', '..']) {
      expect(() =>
        buildCatalogItemEvent({ d, title: 'X', price: { amount: '1', currency: 'USD' } }),
      ).toThrow(/cannot be \. or \.\./);
      const listing = sign(
        {
          kind: 30402,
          created_at: NOW - 1,
          content: '',
          tags: [
            ['d', d],
            ['title', 'X'],
            ['price', '1', 'USD'],
          ],
        },
        testKey(),
      );
      expect(parseCatalogItem(listing, { now: NOW })).toBeUndefined();
    }
  });
});
