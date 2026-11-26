import {
  KIND_STORE_AUTH,
  MAX_FUTURE_SKEW_SECS,
  buildStoreAuthEvent,
  ownerListing,
} from '@elisym/commerce';
import type { NostrEvent } from 'nostr-tools';
import { describe, expect, it } from 'vitest';
import { buildCatalogAuth } from '../src/events/catalog-auth';
import { buildCatalogItemEvent } from '../src/events/catalog-item';
import { RATE_LIMIT_RE, RelayMirror } from '../src/mirror';
import { type SyncRelayClient, syncCatalog } from '../src/sync';
import { MemoryRelay, NOW, type TestKey, sign, testKey } from './fixtures';

const owner = testKey();
const catalog = testKey();
const store = testKey();
const noSleep = async () => {};

function item(d: string, amount = '10') {
  return { d, title: `Item ${d}`, price: { amount, currency: 'USD' } };
}

function storeVersion(d: string, createdAt: number, amount = '20', key: TestKey = store) {
  return sign(buildCatalogItemEvent({ ...item(d, amount), title: `Store ${d}`, createdAt }), key);
}

function tombstone(d: string, createdAt: number, key: TestKey = store): NostrEvent {
  return sign(
    {
      kind: 5,
      created_at: createdAt,
      content: '',
      tags: [
        ['a', `30402:${key.pubkey}:${d}`],
        ['k', '30402'],
      ],
    },
    key,
  );
}

/** K by 30497 and S by 30490: two writers of one owner catalog. */
function twoWriters(): MemoryRelay {
  const relay = new MemoryRelay();
  relay.events.push(
    sign(buildCatalogAuth({ key: catalog.pubkey, mode: 'self-host', createdAt: NOW - 100 }), owner),
    sign(
      buildStoreAuthEvent({ storePubkey: store.pubkey, mode: 'self-host', createdAt: NOW - 100 }),
      owner,
    ),
  );
  return relay;
}

const base = { signer: catalog.secretKey, store: owner.pubkey, sleep: noSleep };

/** The writers `twoWriters` authorizes. */
const WRITERS: ReadonlySet<string> = new Set([catalog.pubkey, store.pubkey]);

describe('syncCatalog over the owner catalog', () => {
  it('dates a new version after a foreign version of the d within the clock skew', async () => {
    const relay = twoWriters();
    relay.events.push(storeVersion('mug', NOW + 100));
    const diff = await syncCatalog({ ...base, client: relay, items: [item('mug')], now: NOW });
    expect(diff.created).toEqual(['mug']);
    const [written] = relay.published;
    expect(written?.created_at).toBe(NOW + 101);
    expect(ownerListing(relay.events, WRITERS, 'mug', NOW)?.author).toBe(catalog.pubkey);
    expect(diff.pending).toBeUndefined();
  });

  it('dates after a foreign tombstone within the skew', async () => {
    const relay = twoWriters();
    relay.events.push(tombstone('mug', NOW + 50));
    await syncCatalog({ ...base, client: relay, items: [item('mug')], now: NOW });
    expect(relay.published[0]?.created_at).toBe(NOW + 51);
    expect(ownerListing(relay.events, WRITERS, 'mug', NOW + 60)?.status).toBe('listed');
  });

  it('ignores a foreign version dated beyond the skew for dating and reports it pending', async () => {
    const relay = twoWriters();
    const farAhead = NOW + MAX_FUTURE_SKEW_SECS + 1000;
    relay.events.push(storeVersion('mug', farAhead), tombstone('cup', farAhead + 1));
    const diff = await syncCatalog({
      ...base,
      client: relay,
      items: [item('mug'), item('cup'), item('plate')],
      now: NOW,
    });
    expect(relay.published.map((event) => event.created_at)).toEqual([NOW, NOW, NOW]);
    expect(diff.pending).toEqual([
      { d: 'mug', key: store.pubkey, createdAt: farAhead, kind: 'version' },
      { d: 'cup', key: store.pubkey, createdAt: farAhead + 1, kind: 'deletion' },
    ]);
  });

  it('a pending foreign version older than the new date is no warning', async () => {
    const relay = twoWriters();
    // Own version far ahead: the new one is dated after it, past the foreign one.
    const ownAhead = NOW + MAX_FUTURE_SKEW_SECS + 5000;
    relay.events.push(
      sign(buildCatalogItemEvent({ ...item('mug', '9'), createdAt: ownAhead }), catalog),
      storeVersion('mug', NOW + MAX_FUTURE_SKEW_SECS + 100),
    );
    const diff = await syncCatalog({ ...base, client: relay, items: [item('mug')], now: NOW });
    expect(diff.updated).toEqual(['mug']);
    expect(relay.published[0]?.created_at).toBe(ownAhead + 1);
    expect(diff.pending).toBeUndefined();
  });

  it('a replace leaves a product another writer edited since, and says so', async () => {
    const relay = twoWriters();
    await syncCatalog({ ...base, client: relay, items: [item('a'), item('b')], now: NOW });
    relay.events.push(storeVersion('b', NOW + 5));
    const before = relay.published.length;
    const diff = await syncCatalog({ ...base, client: relay, items: [item('a')], now: NOW + 10 });
    expect(diff).toEqual({
      created: [],
      updated: [],
      hidden: [],
      unchanged: ['a'],
      foreign: ['b'],
    });
    expect(relay.published.length).toBe(before);
    expect(ownerListing(relay.events, WRITERS, 'b', NOW + 10)?.author).toBe(store.pubkey);
  });

  it('a replace still hides a product whose newest version is K', async () => {
    const relay = twoWriters();
    relay.events.push(storeVersion('b', NOW - 50));
    await syncCatalog({ ...base, client: relay, items: [item('a'), item('b')], now: NOW });
    const diff = await syncCatalog({ ...base, client: relay, items: [item('a')], now: NOW + 10 });
    expect(diff.hidden).toEqual(['b']);
    expect(diff.foreign).toBeUndefined();
    expect(ownerListing(relay.events, WRITERS, 'b', NOW + 20)?.status).toBe('removed');
  });

  it('an unchanged input never flips a foreign edit back; a changed one wins after it', async () => {
    const relay = twoWriters();
    await syncCatalog({ ...base, client: relay, items: [item('mug')], now: NOW });
    relay.events.push(storeVersion('mug', NOW + 5, '30'));
    const again = await syncCatalog({
      ...base,
      client: relay,
      items: [item('mug')],
      now: NOW + 10,
    });
    expect(again.unchanged).toEqual(['mug']);
    expect(again.foreign).toEqual(['mug']);
    const word = ownerListing(relay.events, WRITERS, 'mug', NOW + 10);
    expect(word?.status === 'listed' && word.listing.price.amount).toBe('30');

    const changed = await syncCatalog({
      ...base,
      client: relay,
      items: [item('mug', '11')],
      now: NOW + 3,
    });
    expect(changed.updated).toEqual(['mug']);
    const after = ownerListing(relay.events, WRITERS, 'mug', NOW + 10);
    expect(after?.author).toBe(catalog.pubkey);
    expect(after?.event.created_at).toBe(NOW + 6);
  });

  it('an explicit upsert hide removes the d even over a foreign version', async () => {
    const relay = twoWriters();
    await syncCatalog({ ...base, client: relay, items: [item('mug')], now: NOW });
    relay.events.push(storeVersion('mug', NOW + 5));
    const diff = await syncCatalog({
      ...base,
      client: relay,
      items: [],
      mode: 'upsert',
      hide: ['mug'],
      now: NOW + 10,
    });
    expect(diff.hidden).toEqual(['mug']);
    expect(ownerListing(relay.events, WRITERS, 'mug', NOW + 20)?.status).toBe('removed');
  });

  it('a 30490 alone does not let a key sync, and more than 32 writers fail closed', async () => {
    const relay = twoWriters();
    await expect(
      syncCatalog({
        ...base,
        signer: store.secretKey,
        client: relay,
        items: [item('a')],
        now: NOW,
      }),
    ).rejects.toThrow(/not authorized/);
    for (let index = 0; index < 32; index += 1) {
      relay.events.push(
        sign(
          buildStoreAuthEvent({
            storePubkey: testKey().pubkey,
            mode: 'self-host',
            createdAt: NOW - 100,
          }),
          owner,
        ),
      );
    }
    expect(relay.events.filter((event) => event.kind === KIND_STORE_AUTH).length).toBe(33);
    await expect(
      syncCatalog({ ...base, client: relay, items: [item('a')], now: NOW }),
    ).rejects.toThrow(/more than the 32/);
  });
});

/** A relay that records publishes per relay and can refuse some. */
class MirroredRelay extends MemoryRelay implements SyncRelayClient {
  readonly order: string[] = [];
  readonly copies = new Map<string, NostrEvent[]>();
  constructor(
    relays: readonly string[],
    private readonly refuse: (relay: string, attempt: number) => string | undefined = () =>
      undefined,
  ) {
    super();
    const attempts = new Map<string, number>();
    this.mirror = {
      relays,
      publish: async (relay, event) => {
        const attempt = (attempts.get(`${relay}|${event.id}`) ?? 0) + 1;
        attempts.set(`${relay}|${event.id}`, attempt);
        const refusal = this.refuse(relay, attempt);
        if (refusal !== undefined) {
          throw new Error(refusal);
        }
        this.order.push(`${relay}:${event.id}`);
        const list = this.copies.get(relay) ?? [];
        list.push(event);
        this.copies.set(relay, list);
      },
    };
  }

  mirror: NonNullable<SyncRelayClient['mirror']>;

  override async publish(relays: readonly string[], event: NostrEvent): Promise<void> {
    this.order.push(`required:${event.id}`);
    await super.publish(relays, event);
  }
}

function withGrant(relay: MemoryRelay): void {
  relay.events.push(
    sign(buildCatalogAuth({ key: catalog.pubkey, mode: 'self-host', createdAt: NOW - 100 }), owner),
  );
}

describe('syncCatalog copies to the offer relays', () => {
  const MIRRORS = ['wss://relay.damus.io', 'wss://nos.lol'];

  it('publishes a large connector catalog to the required relay first, then every offer relay, paced on each', async () => {
    const relay = new MirroredRelay(MIRRORS);
    withGrant(relay);
    const sleeps: number[] = [];
    const items = Array.from({ length: 300 }, (_, index) => item(`p${index}`));
    const diff = await syncCatalog({
      ...base,
      client: relay,
      items,
      now: NOW,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(diff.created.length).toBe(300);
    expect(diff.mirrorShortfalls).toBeUndefined();
    for (const mirror of MIRRORS) {
      expect(relay.copies.get(mirror)?.map((event) => event.id)).toEqual(
        relay.published.map((event) => event.id),
      );
    }
    // Every copy only after the required relay took the event.
    for (const event of relay.published) {
      const required = relay.order.indexOf(`required:${event.id}`);
      for (const mirror of MIRRORS) {
        expect(relay.order.indexOf(`${mirror}:${event.id}`)).toBeGreaterThan(required);
      }
    }
    // 10 a second on the required relay and on each mirror: 299 gaps each.
    expect(sleeps.filter((ms) => ms === 100).length).toBe(299 * 3);
  });

  it('waits out a rate limit with a growing backoff and still delivers', async () => {
    const relay = new MirroredRelay(['wss://nos.lol'], (_relay, attempt) =>
      attempt <= 2 ? 'rate-limited: slow down there chief' : undefined,
    );
    withGrant(relay);
    const sleeps: number[] = [];
    const diff = await syncCatalog({
      ...base,
      client: relay,
      items: [item('a')],
      now: NOW,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(diff.mirrorShortfalls).toBeUndefined();
    expect(relay.copies.get('wss://nos.lol')?.length).toBe(1);
    expect(sleeps).toEqual([2_000, 4_000]);
  });

  it('a relay that keeps failing is given up and reported, never thrown', async () => {
    const relay = new MirroredRelay(MIRRORS, (mirror) =>
      mirror === 'wss://relay.damus.io' ? 'connection refused' : undefined,
    );
    withGrant(relay);
    const diff = await syncCatalog({
      ...base,
      client: relay,
      items: [item('a'), item('b'), item('c'), item('d'), item('e')],
      now: NOW,
    });
    expect(diff.created.length).toBe(5);
    expect(diff.mirrorShortfalls).toEqual([
      { relay: 'wss://relay.damus.io', events: 5, error: 'connection refused' },
    ]);
    expect(relay.copies.get('wss://nos.lol')?.length).toBe(5);
  });

  it('a dry run copies nothing', async () => {
    const relay = new MirroredRelay(MIRRORS);
    withGrant(relay);
    await syncCatalog({ ...base, client: relay, items: [item('a')], now: NOW, dryRun: true });
    expect(relay.copies.size).toBe(0);
  });
});

describe('RelayMirror', () => {
  it('tells a rate limit from other refusals', () => {
    for (const message of [
      'rate-limited: slow down',
      'rate limited',
      'blocked: noting too much',
      'error: too many requests',
    ]) {
      expect(RATE_LIMIT_RE.test(message)).toBe(true);
    }
    expect(RATE_LIMIT_RE.test('blocked: pubkey not admitted')).toBe(false);
  });

  it('gives up a rate-limited event after its retries, and counts it', async () => {
    const sleeps: number[] = [];
    const mirror = new RelayMirror({
      relays: ['wss://nos.lol'],
      publish: async () => {
        throw new Error('rate-limited');
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    mirror.add(sign({ kind: 1, created_at: NOW, tags: [], content: '' }, owner));
    expect(await mirror.drain()).toEqual([
      { relay: 'wss://nos.lol', events: 1, error: 'rate-limited' },
    ]);
    expect(sleeps).toEqual([2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000]);
  });

  it('retries another failure once before counting it', async () => {
    let calls = 0;
    const mirror = new RelayMirror({
      relays: ['wss://nos.lol'],
      publish: async () => {
        calls += 1;
        if (calls === 1) {
          throw new Error('timeout');
        }
      },
      sleep: noSleep,
    });
    mirror.add(sign({ kind: 1, created_at: NOW, tags: [], content: '' }, owner));
    expect(await mirror.drain()).toEqual([]);
    expect(calls).toBe(2);
  });
});
