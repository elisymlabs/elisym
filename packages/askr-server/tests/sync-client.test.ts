import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure';
import { describe, expect, it } from 'vitest';
import { StoreEventPublisher } from '../src/publisher';
import { poolSyncClient } from '../src/relay/sync-client';
import { FakePool } from './fake-pool';
import { NOW, stateWith, storeRecord, syntheticStore } from './fixtures';

const RELAY = 'wss://relay.test';

describe('the sync client publishes only what the relay accepted (7.1)', () => {
  const event = finalizeEvent(
    { kind: 30402, created_at: NOW, tags: [['d', 'mug']], content: '' },
    generateSecretKey(),
  );

  it('resolves once the relay accepted the event', async () => {
    const pool = new FakePool();
    await poolSyncClient(pool, RELAY).publish([], event);
    expect(pool.relay(RELAY).events.map((stored) => stored.id)).toEqual([event.id]);
  });

  it('throws when the relay cannot be reached, so a sync never counts it as published', async () => {
    const pool = new FakePool();
    pool.unreachable.add(RELAY);
    await expect(poolSyncClient(pool, RELAY).publish([], event)).rejects.toThrow(
      `The relay did not accept ${event.id}`,
    );
  });

  it('throws when the relay refuses the event', async () => {
    const pool = new FakePool();
    const relay = pool.relay(RELAY);
    relay.publish = async () => {
      throw new Error('blocked: not allowed');
    };
    await expect(poolSyncClient(pool, RELAY).publish([], event)).rejects.toThrow(
      'blocked: not allowed',
    );
  });
});

describe('copies to the other offer relays (owner catalog)', () => {
  const MIRRORS = ['wss://mirror-a.test', 'wss://mirror-b.test'];

  it('the sync client offers its mirror relays, and a copy counts only on the relay OK', async () => {
    const pool = new FakePool();
    const event = finalizeEvent(
      { kind: 30402, created_at: NOW, tags: [['d', 'mug']], content: '' },
      generateSecretKey(),
    );
    expect(poolSyncClient(pool, RELAY).mirror).toBeUndefined();
    const client = poolSyncClient(pool, RELAY, { mirrorRelays: [RELAY, ...MIRRORS] });
    expect(client.mirror?.relays).toEqual(MIRRORS);
    await client.mirror?.publish('wss://mirror-a.test', event);
    expect(pool.relay('wss://mirror-a.test').events.map((stored) => stored.id)).toEqual([event.id]);
    pool.unreachable.add('wss://mirror-b.test');
    await expect(client.mirror?.publish('wss://mirror-b.test', event)).rejects.toThrow(
      'wss://mirror-b.test did not accept',
    );
  });

  it('the publisher copies the owner catalog authority, not the config, once the Askr relay took it', async () => {
    const store = syntheticStore();
    const { directory } = await stateWith([storeRecord(store)]);
    const [config, auth] = store.events;
    if (!config || !auth) {
      throw new Error('fixture events missing');
    }
    await directory.addEvents(store.owner, [config, auth]);
    const pool = new FakePool();
    const logs: string[] = [];
    pool.unreachable.add('wss://mirror-b.test');
    const publisher = new StoreEventPublisher({
      directory,
      pool,
      relayUrl: RELAY,
      mirrorRelays: MIRRORS,
      log: (message) => logs.push(message),
      now: () => NOW,
      sleep: async () => undefined,
    });
    await publisher.run();
    expect((await directory.eventStatus(store.owner)).pending).toBe(0);
    expect(
      pool
        .relay(RELAY)
        .events.map((event) => event.id)
        .sort(),
    ).toEqual([config.id, auth.id].sort());
    await expect
      .poll(() => pool.relay('wss://mirror-a.test').events.map((event) => event.id))
      .toEqual([auth.id]);
    await expect
      .poll(() => logs.some((line) => line.startsWith('wss://mirror-b.test did not take 1')))
      .toBe(true);
  });
});
