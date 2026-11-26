import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHAINS } from '@elisym/pay-core';
import type { NostrEvent } from 'nostr-tools';
import { describe, expect, it } from 'vitest';
import {
  CATALOG_FILTER_CHUNK,
  CHAIN_NETWORKS,
  assertNotRevoked,
  authorityDeletionFilters,
  catalogWriters,
  listingPayability,
  ownerCatalog,
  ownerCatalogFilters,
  ownerListing,
  paytoAssets,
  sellingStore,
  writerListingFilters,
} from '../src/catalog';
import {
  KIND_CATALOG_AUTH,
  KIND_PAYTO,
  KIND_STORE_AUTH,
  MAX_CATALOG_WRITERS,
} from '../src/constants';
import { parsePayto } from '../src/events/payto';
import { buildStoreAuthEvent, buildStoreRevocationEvent } from '../src/events/store-auth';
import { newestSigned } from '../src/newest';
import { nostrKey, sign } from './fixtures';

interface FixtureCase {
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
    paytoAssets?: { caip19: string; network: string }[];
    catalogDs?: string[];
  };
}

interface Fixture {
  now: number;
  owner: string;
  d: string;
  cases: FixtureCase[];
}

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE: Fixture = JSON.parse(
  readFileSync(join(HERE, 'fixtures', 'owner-catalog.json'), 'utf8'),
);

describe('owner-catalog fixture vectors', () => {
  it.each(FIXTURE.cases.map((entry) => [entry.name, entry] as const))('%s', (_name, entry) => {
    const owner = entry.owner ?? FIXTURE.owner;
    const d = entry.d ?? FIXTURE.d;
    const { now } = FIXTURE;
    const writers = catalogWriters(entry.events, owner, now);
    if (!Array.isArray(entry.expect.writers)) {
      expect(writers.ok).toBe(false);
      expect(writers.ok ? undefined : writers.refusal).toBe(entry.expect.writers.refusal);
      return;
    }
    if (!writers.ok) {
      throw new Error(`expected writers, got ${writers.refusal}`);
    }
    expect([...writers.writers].sort()).toEqual(entry.expect.writers);

    const resolved = ownerListing(entry.events, writers.writers, d, now);
    if (entry.expect.listing !== undefined) {
      const expected = entry.expect.listing;
      if (expected === null) {
        expect(resolved).toBeUndefined();
      } else if (expected.status === 'listed') {
        expect(resolved?.status).toBe('listed');
        expect(resolved?.event.id).toBe(expected.id);
        expect(resolved?.author).toBe(expected.author);
      } else {
        expect(resolved?.status).toBe('removed');
        expect(resolved?.status === 'removed' ? resolved.reason : undefined).toBe(expected.reason);
        expect(resolved?.event.id).toBe(expected.id);
      }
    }

    const paytoEvent = newestSigned(entry.events, KIND_PAYTO, owner, now);
    const assets = paytoEvent === undefined ? [] : paytoAssets(paytoEvent);
    if (entry.expect.paytoAssets !== undefined) {
      expect(assets).toEqual(entry.expect.paytoAssets);
    }
    if (entry.expect.payable !== undefined) {
      if (resolved?.status !== 'listed') {
        throw new Error('payable is only asked of a listed d');
      }
      const payability = listingPayability(resolved.listing, assets, now);
      expect(payability.payable ? true : payability.reason).toBe(entry.expect.payable);
    }
    if (entry.expect.sellingStore !== undefined) {
      expect(sellingStore(entry.events, owner, now, entry.expect.preferredStore) ?? null).toBe(
        entry.expect.sellingStore,
      );
    }
    if (entry.expect.catalogDs !== undefined) {
      expect([...ownerCatalog(entry.events, writers.writers, now).keys()].sort()).toEqual(
        [...entry.expect.catalogDs].sort(),
      );
    }
  });

  it('covers every case the plan lists', () => {
    const names = FIXTURE.cases.map((entry) => entry.name).join('\n');
    for (const topic of [
      'tie',
      'beyond now + skew',
      'tombstone',
      'far-future',
      'no own version',
      'own version is far-future',
      'hidden',
      'expired newest',
      'unparseable',
      'revoked',
      'expired 30497',
      'two capable S stores',
      'not payable',
      '. or ..',
      'parsePayto drops',
      'more than 32 writers',
    ]) {
      expect(names).toContain(topic);
    }
  });

  it('really holds a payto target that parsePayto drops', () => {
    const entry = FIXTURE.cases.find((candidate) => candidate.name.includes('parsePayto drops'));
    const paytoEvent = entry?.events.find((event) => event.kind === KIND_PAYTO);
    if (paytoEvent === undefined) {
      throw new Error('no 10133 in the case');
    }
    expect(parsePayto(paytoEvent).targets).toEqual([]);
    expect(paytoAssets(paytoEvent)).toHaveLength(1);
  });
});

describe('CHAIN_NETWORKS', () => {
  it("equals pay-core's chain table", () => {
    const registry = Object.fromEntries(
      Object.values(CHAINS).map((chain) => [chain.caip2, chain.network]),
    );
    expect(CHAIN_NETWORKS).toEqual(registry);
  });
});

describe('catalog.ts is a leaf', () => {
  const SRC = resolve(HERE, '..', 'src');
  const FORBIDDEN = [
    /^@elisym\/pay-core/,
    /^@noble\//,
    /^@scure\//,
    /\/buyer\//,
    /\/caip$/,
    /\/payto$/,
  ];

  function importsOf(file: string): string[] {
    const text = readFileSync(file, 'utf8');
    return [...text.matchAll(/^(?:import|export)[^'"]*from\s+'([^']+)'/gm)].map(
      (match) => match[1] ?? '',
    );
  }

  it('reaches no buyer code, no payment registry and no @noble', () => {
    const seen = new Set<string>();
    const pending = [join(SRC, 'catalog.ts')];
    const reached: string[] = [];
    while (pending.length > 0) {
      const file = pending.pop();
      if (file === undefined || seen.has(file)) {
        continue;
      }
      seen.add(file);
      for (const specifier of importsOf(file)) {
        reached.push(specifier);
        if (specifier.startsWith('.')) {
          pending.push(`${resolve(dirname(file), specifier)}.ts`);
        }
      }
    }
    const offending = reached.filter((specifier) =>
      FORBIDDEN.some((pattern) => pattern.test(specifier)),
    );
    expect(offending).toEqual([]);
    expect(seen.size).toBeGreaterThan(3);
  });
});

describe('ownerCatalogFilters', () => {
  const owner = 'a'.repeat(64);
  const keyOf = (index: number) => index.toString(16).padStart(64, '0');

  it('reads authority deletions only by #a, chunked, for both kinds', () => {
    const keys = Array.from({ length: 10 }, (_unused, index) => keyOf(index));
    const filters = authorityDeletionFilters(owner, keys);
    expect(filters.every((filter) => filter['#a'] !== undefined)).toBe(true);
    expect(filters.every((filter) => (filter['#a']?.length ?? 0) <= CATALOG_FILTER_CHUNK)).toBe(
      true,
    );
    const addresses = filters.flatMap((filter) => filter['#a'] ?? []);
    expect(addresses).toHaveLength(20);
    expect(addresses).toContain(`${KIND_CATALOG_AUTH}:${owner}:${keyOf(3)}`);
    expect(addresses).toContain(`${KIND_STORE_AUTH}:${owner}:${keyOf(3)}`);
  });

  it('reads the writers listings and deletions for ds, chunked by author', () => {
    const writers = Array.from({ length: 20 }, (_unused, index) => keyOf(index));
    const filters = writerListingFilters(writers, ['mug']);
    const authors = new Set(filters.flatMap((filter) => filter.authors ?? []));
    expect(authors.size).toBe(20);
    expect(filters.every((filter) => (filter.authors?.length ?? 0) <= CATALOG_FILTER_CHUNK)).toBe(
      true,
    );
    const deletions = filters.filter((filter) => filter.kinds?.includes(5));
    expect(deletions.every((filter) => filter['#a'] !== undefined)).toBe(true);
    expect(deletions.flatMap((filter) => filter['#a'] ?? [])).toContain(`30402:${keyOf(19)}:mug`);
  });

  it('includes the authority read and fails closed past the writer cap', () => {
    const ok = ownerCatalogFilters(owner, [keyOf(1), keyOf(2)]);
    if (!ok.ok) {
      throw new Error('expected filters');
    }
    expect(ok.filters[0]).toEqual({
      kinds: [KIND_CATALOG_AUTH, KIND_STORE_AUTH],
      authors: [owner],
    });
    const tooMany = ownerCatalogFilters(
      owner,
      Array.from({ length: MAX_CATALOG_WRITERS + 1 }, (_unused, index) => keyOf(index)),
    );
    expect(tooMany).toEqual({ ok: false, refusal: 'too_many_writers', count: 33 });
  });
});

describe('assertNotRevoked', () => {
  it('refuses a key the owner revoked or deleted, allows a fresh or an active one', () => {
    const owner = nostrKey();
    const revokedKey = nostrKey().pubkey;
    const deletedKey = nostrKey().pubkey;
    const activeKey = nostrKey().pubkey;
    const events = [
      sign(
        buildStoreAuthEvent({
          storePubkey: revokedKey,
          mode: 'hosted',
          kind: KIND_CATALOG_AUTH,
          createdAt: 10,
        }),
        owner,
      ),
      sign(buildStoreRevocationEvent(revokedKey, 20, KIND_CATALOG_AUTH), owner),
      sign(
        buildStoreAuthEvent({ storePubkey: deletedKey, mode: 'self-host', createdAt: 10 }),
        owner,
      ),
      sign(
        {
          kind: 5,
          created_at: 20,
          tags: [['a', `${KIND_STORE_AUTH}:${owner.pubkey}:${deletedKey}`]],
          content: '',
        },
        owner,
      ),
      sign(
        buildStoreAuthEvent({ storePubkey: activeKey, mode: 'self-host', createdAt: 10 }),
        owner,
      ),
    ];
    expect(() => assertNotRevoked(events, owner.pubkey, revokedKey, KIND_CATALOG_AUTH)).toThrow(
      /revoked/,
    );
    expect(() => assertNotRevoked(events, owner.pubkey, deletedKey, KIND_STORE_AUTH)).toThrow(
      /revoked/,
    );
    // The kinds are separate: revoking a 30497 says nothing about a 30490 of the same key.
    expect(() => assertNotRevoked(events, owner.pubkey, revokedKey, KIND_STORE_AUTH)).not.toThrow();
    expect(() => assertNotRevoked(events, owner.pubkey, activeKey, KIND_STORE_AUTH)).not.toThrow();
    expect(() =>
      assertNotRevoked(events, owner.pubkey, nostrKey().pubkey, KIND_CATALOG_AUTH),
    ).not.toThrow();
  });
});
