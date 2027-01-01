// cspell:ignore EtWTRABZaYq6iMfeYKouRu166VU2xqa1 4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU
import {
  CONFIG_D_TAG,
  KIND_CATALOG_AUTH,
  KIND_CONFIG,
  buildCatalogAuth,
  buildCatalogItemEvent,
  buildConfigDelegation,
  buildConfigDelegationRevocation,
  buildConfigEvent,
  unwrapChatMessage,
} from '@elisym/askr';
import {
  DEFAULT_MAX_TOKENS,
  LlmError,
  type LlmProvider,
  StopReasonError,
  TurnError,
  type TurnRequest,
  type TurnResponse,
  type Usage,
  costOf,
} from '@elisym/askr-agent';
import {
  KIND_DELETION,
  buildProductEvent,
  buildStoreAuthEvent,
  buildStoreRevocationEvent,
} from '@elisym/commerce';
import type { NostrEvent } from 'nostr-tools';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLIENT_TAG, ORIGINS_NOTE_EVERY_SECS, SUBSCRIPTION_BUDGET } from '../src/constants';
import type { Db } from '../src/db/db';
import { KeyVault } from '../src/db/keys';
import { passesWrapPreCheck } from '../src/relay/pool';
import { PgState, utcDay } from '../src/state/pg-state';
import { StoreDirectory } from '../src/state/stores';
import type { LeasedStore, StoreStatus } from '../src/state/types';
import { Worker, failureKind } from '../src/worker/worker';
import { FakePool } from './fake-pool';
import {
  HOLDER,
  NOW,
  MASTER_KEY,
  ORIGIN,
  type StoreSpec,
  type SyntheticStore,
  askWrap,
  issueTicket,
  scriptedProvider,
  seedHistory,
  TIER,
  stateWith,
  storeRecord,
  syntheticStore,
} from './fixtures';

const RELAY = 'wss://relay.test';
const SECS_PER_DAY = 86_400;
const PRICE = { input: '1', cachedInput: '0.1', cacheWrite: '1.25', output: '5' };
const SMALL_USAGE: Usage = {
  inputTokens: 100,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 20,
};

const running: Worker[] = [];

afterEach(() => {
  for (const worker of running.splice(0)) {
    worker.stop();
  }
});

async function waitUntil(check: () => boolean | Promise<boolean>, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) {
      throw new Error('condition not reached');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** A provider whose every turn waits until the test releases it. */
function heldProvider(): LlmProvider & { requests: TurnRequest[]; release: () => void } {
  const requests: TurnRequest[] = [];
  const waiting: (() => void)[] = [];
  return {
    model: 'held',
    requests,
    release: () => {
      for (const resolve of waiting.splice(0)) {
        resolve();
      }
    },
    async turn(request: TurnRequest): Promise<TurnResponse> {
      requests.push(request);
      await new Promise<void>((resolve) => waiting.push(resolve));
      return { text: 'Here.', toolCalls: [], stopReason: 'end_turn', usage: SMALL_USAGE };
    },
  };
}

class CountingState extends PgState {
  leaseCalls = 0;
  sweepCalls = 0;
  /** The last sweep the timer started, so a test can wait for it. */
  lastSweep: Promise<void> = Promise.resolve();
  override sweep(now: number): Promise<void> {
    this.sweepCalls += 1;
    this.lastSweep = super.sweep(now);
    return this.lastSweep;
  }
  /** Delays of the next `rumorSeen` calls, in order, so a test can slow one intake down. */
  rumorSeenDelaysMs: number[] = [];
  override async rumorSeen(rumorId: string, now: number): Promise<boolean> {
    const delay = this.rumorSeenDelaysMs.shift();
    if (delay !== undefined) {
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
    return super.rumorSeen(rumorId, now);
  }
  /** When set, lease reads wait for it before they reach the database. */
  leaseGate: Promise<void> | undefined;
  leaseGateEntered = false;
  override async acquireLeases(
    holder: string,
    now: number,
    ttlSecs: number,
  ): Promise<LeasedStore[]> {
    this.leaseCalls += 1;
    if (this.leaseGate !== undefined) {
      this.leaseGateEntered = true;
      await this.leaseGate;
    }
    return super.acquireLeases(holder, now, ttlSecs);
  }
  /** When set, the answer's step fails as a database error would. */
  answerFails = false;
  override answerAsk(...args: Parameters<PgState['answerAsk']>): Promise<boolean> {
    if (this.answerFails) {
      return Promise.reject(new Error('connection lost'));
    }
    return super.answerAsk(...args);
  }
}

interface Harness {
  db: Db;
  pool: FakePool;
  state: CountingState;
  worker: Worker;
  gatewaySecret: Uint8Array;
  logs: string[];
  clock: { now: number };
}

async function harness(input: {
  stores: SyntheticStore[];
  provider?: LlmProvider;
  records?: StoreSpec[];
  reserveUsd?: string;
  messagesPerIpPerDay?: number;
  maxTokens?: number;
  historyTimeoutMs?: number;
  stableConnectionMs?: number;
  configurePool?: (pool: FakePool) => void;
  /** Leave the worker unstarted (the test starts it). */
  idle?: boolean;
}): Promise<Harness> {
  const clock = { now: NOW };
  let worker: Worker | undefined;
  const pool = new FakePool((event) =>
    passesWrapPreCheck(event, (pubkey) => worker?.isLeased(pubkey) ?? false, clock.now),
  );
  input.configurePool?.(pool);
  for (const store of input.stores) {
    for (const event of store.events) {
      pool.relay(RELAY).accept(event);
    }
  }
  const seeded = await stateWith(input.records ?? input.stores.map((store) => storeRecord(store)));
  const { db } = seeded;
  const state = new CountingState(db, seeded.vault);
  const gatewaySecret = generateSecretKey();
  const logs: string[] = [];
  const provider = input.provider ?? scriptedProvider(['Here.']);
  worker = new Worker({
    relayUrl: RELAY,
    state,
    pool,
    gatewayKeys: [getPublicKey(gatewaySecret)],
    providerFor: () => provider,
    price: PRICE,
    holder: HOLDER,
    reserveUsd: input.reserveUsd ?? '0.25',
    ...(input.messagesPerIpPerDay === undefined
      ? {}
      : { messagesPerIpPerDay: input.messagesPerIpPerDay }),
    ...(input.maxTokens === undefined ? {} : { maxTokens: input.maxTokens }),
    now: () => clock.now,
    log: (message) => logs.push(message),
    ...(input.historyTimeoutMs === undefined ? {} : { historyTimeoutMs: input.historyTimeoutMs }),
    ...(input.stableConnectionMs === undefined
      ? {}
      : { stableConnectionMs: input.stableConnectionMs }),
  });
  running.push(worker);
  if (!input.idle) {
    await worker.start();
  }
  return { db, pool, state, worker, gatewaySecret, logs, clock };
}

function ask(setup: Harness, store: SyntheticStore, visitorSecret: Uint8Array, askId: string) {
  setup.pool.relay(RELAY).accept(
    askWrap({
      store,
      visitorSecret,
      gatewaySecret: setup.gatewaySecret,
      askId,
      text: 'something warm?',
      now: setup.clock.now,
    }),
  );
}

/** What the visitor received from A, in publish order. */
function received(setup: Harness, store: SyntheticStore, visitorSecret: Uint8Array) {
  return setup.pool.published.flatMap((wrap) => {
    const opened = unwrapChatMessage(wrap, visitorSecret);
    return opened && opened.senderPubkey === store.assistant ? [{ wrap, ...opened }] : [];
  });
}

function day(setup: Harness, store: SyntheticStore) {
  return setup.state.dayTotals(store.owner, setup.clock.now);
}

/** An operator changing a store's state in the database (7.3). */
async function setStatus(setup: Harness, store: SyntheticStore, status: StoreStatus) {
  await setup.db.query('update stores set status = $2 where owner = $1', [store.owner, status]);
}

describe('worker turns (5.8)', () => {
  it('answers an ask and settles the reservation to the actual spend', async () => {
    const store = syntheticStore();
    const setup = await harness({ stores: [store] });
    const visitorSecret = generateSecretKey();
    ask(setup, store, visitorSecret, 'a1'.repeat(16));
    await waitUntil(() => received(setup, store, visitorSecret).length > 0);
    await setup.worker.idle();
    const [answer] = received(setup, store, visitorSecret);
    expect(answer?.message).toMatchObject({ type: 'answer', ask_id: 'a1'.repeat(16) });
    expect(await day(setup, store)).toEqual({
      spent: costOf(SMALL_USAGE, PRICE).toString(),
      reserved: '0',
    });
  });

  it('asks the model with the configured max_tokens, runTurn default otherwise', async () => {
    const variants: Array<{ maxTokens?: number; expected: number }> = [
      { maxTokens: 777, expected: 777 },
      { expected: DEFAULT_MAX_TOKENS },
    ];
    for (const { maxTokens, expected } of variants) {
      const store = syntheticStore();
      const provider = scriptedProvider(['Here.']);
      const setup = await harness({
        stores: [store],
        provider,
        ...(maxTokens === undefined ? {} : { maxTokens }),
      });
      ask(setup, store, generateSecretKey(), 'a9'.repeat(16));
      await waitUntil(() => provider.requests.length === 1);
      await setup.worker.idle();
      expect(provider.requests[0]?.maxTokens).toBe(expected);
    }
  });

  it('re-publishes the stored answer for a repeated ask id, with no new turn', async () => {
    const store = syntheticStore();
    const provider = scriptedProvider(['Here.']);
    const setup = await harness({ stores: [store], provider });
    const visitorSecret = generateSecretKey();
    const askId = 'a2'.repeat(16);
    ask(setup, store, visitorSecret, askId);
    await waitUntil(() => received(setup, store, visitorSecret).length === 1);
    await setup.worker.idle();
    ask(setup, store, visitorSecret, askId);
    await waitUntil(() => received(setup, store, visitorSecret).length === 2);
    await setup.worker.idle();
    const [first, second] = received(setup, store, visitorSecret);
    expect(second?.wrap.id).toBe(first?.wrap.id);
    expect(provider.requests).toHaveLength(1);
  });

  it('does not re-run an ask that is still running, and runs one turn at a time per session', async () => {
    const store = syntheticStore();
    const provider = heldProvider();
    const setup = await harness({ stores: [store], provider });
    const visitorSecret = generateSecretKey();
    ask(setup, store, visitorSecret, 'a3'.repeat(16));
    await waitUntil(() => provider.requests.length === 1);
    ask(setup, store, visitorSecret, 'a3'.repeat(16));
    ask(setup, store, visitorSecret, 'b3'.repeat(16));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(provider.requests).toHaveLength(1);
    provider.release();
    await waitUntil(() => provider.requests.length === 2);
    provider.release();
    await setup.worker.idle();
    // The repeated a3 waited behind the running turn, then got the stored answer again (same wrap).
    const answers = received(setup, store, visitorSecret).filter(
      (opened) => opened.message.type === 'answer',
    );
    expect(answers.map((opened) => opened.message.ask_id)).toEqual([
      'a3'.repeat(16),
      'a3'.repeat(16),
      'b3'.repeat(16),
    ]);
    expect(answers[1]?.wrap.id).toBe(answers[0]?.wrap.id);
    expect(provider.requests).toHaveLength(2);
  });

  it('logs the kind of a failed turn, never its content', async () => {
    const store = syntheticStore();
    const provider: LlmProvider = {
      model: 'cut',
      async turn(): Promise<TurnResponse> {
        return {
          text: 'secret half answer',
          toolCalls: [],
          stopReason: 'max_tokens',
          usage: SMALL_USAGE,
        };
      },
    };
    const setup = await harness({ stores: [store], provider });
    const visitorSecret = generateSecretKey();
    ask(setup, store, visitorSecret, 'b1'.repeat(16));
    await waitUntil(() => received(setup, store, visitorSecret).length > 0);
    await setup.worker.idle();
    expect(setup.logs).toContain('turn failed: StopReasonError max_tokens');
    expect(setup.logs.join('\n')).not.toContain('secret half answer');
  });

  it('names a stop reason, a provider status or the error kind', () => {
    const usage = { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
    expect(failureKind(new TurnError(new StopReasonError('refusal'), usage, 1))).toBe(
      'StopReasonError refusal',
    );
    expect(failureKind(new TurnError(new LlmError('status 429', 429), usage, 1))).toBe(
      'LlmError 429',
    );
    expect(failureKind(new TurnError(new LlmError('no status'), usage, 1))).toBe(
      'LlmError no status',
    );
    expect(failureKind(new TurnError(new RangeError('the visitor text'), usage, 0))).toBe(
      'RangeError',
    );
    expect(failureKind('thrown string')).toBe('unknown');
  });

  it('a turn that fails mid-way settles what it spent and tells the visitor error', async () => {
    const store = syntheticStore();
    const heavy: Usage = { ...SMALL_USAGE, inputTokens: 300_000 };
    const provider: LlmProvider & { calls: number } = {
      model: 'tool-then-ceiling',
      calls: 0,
      async turn(): Promise<TurnResponse> {
        provider.calls += 1;
        return {
          text: '',
          toolCalls: [
            { type: 'tool_use', id: 'tool-1', name: 'search_products', input: { query: 'warm' } },
          ],
          stopReason: 'tool_use',
          usage: heavy,
        };
      },
    };
    const setup = await harness({ stores: [store], provider, reserveUsd: '0.25' });
    const visitorSecret = generateSecretKey();
    ask(setup, store, visitorSecret, 'a4'.repeat(16));
    await waitUntil(() => received(setup, store, visitorSecret).length > 0);
    await setup.worker.idle();
    // The first call cost 0.3 USD, past the 0.25 ceiling, so no second call was made.
    expect(provider.calls).toBe(1);
    const messages = received(setup, store, visitorSecret).map((opened) => opened.message);
    expect(messages).toContainEqual({
      type: 'unavailable',
      ask_id: 'a4'.repeat(16),
      reason: 'error',
    });
    expect(await day(setup, store)).toEqual({
      spent: costOf(heavy, PRICE).toString(),
      reserved: '0',
    });
  });

  it('a reservation clipped to what is left of the month still lets a normal turn finish', async () => {
    const store = syntheticStore();
    // 3000 input tokens at 1 USD per million: 0.003 USD a call, past the 0.0001 left of the month.
    const toolUsage: Usage = { ...SMALL_USAGE, inputTokens: 3_000 };
    const provider: LlmProvider & { calls: number } = {
      model: 'tool-then-answer',
      calls: 0,
      async turn(): Promise<TurnResponse> {
        provider.calls += 1;
        if (provider.calls === 1) {
          return {
            text: '',
            toolCalls: [
              { type: 'tool_use', id: 'tool-1', name: 'search_products', input: { query: 'warm' } },
            ],
            stopReason: 'tool_use',
            usage: toolUsage,
          };
        }
        return { text: 'Here.', toolCalls: [], stopReason: 'end_turn', usage: SMALL_USAGE };
      },
    };
    const setup = await harness({
      stores: [store],
      provider,
      records: [{ ...storeRecord(store), tier: { ...TIER, monthlyBudgetUsd: '0.05' } }],
    });
    await setup.db.query(
      'insert into store_days (owner, day, spent, reserved) values ($1, $2, $3, 0)',
      [store.owner, utcDay(NOW), '0.0499'],
    );
    const visitorSecret = generateSecretKey();
    ask(setup, store, visitorSecret, 'a7'.repeat(16));
    await waitUntil(() => received(setup, store, visitorSecret).length > 0);
    await setup.worker.idle();
    // The ceiling is the floor (0.01), not the 0.0001 reserved, so the second call ran and answered.
    expect(provider.calls).toBe(2);
    const messages = received(setup, store, visitorSecret).map((opened) => opened.message);
    expect(messages).toContainEqual(expect.objectContaining({ type: 'answer' }));
    const spent = costOf(toolUsage, PRICE).plus(costOf(SMALL_USAGE, PRICE)).plus('0.0499');
    expect(await day(setup, store)).toEqual({ spent: spent.toString(), reserved: '0' });
    // The month is passed now: the next ask is refused with budget.
    ask(setup, store, visitorSecret, 'a8'.repeat(16));
    await waitUntil(() =>
      received(setup, store, visitorSecret).some(
        (opened) =>
          opened.message.type === 'unavailable' && opened.message.ask_id === 'a8'.repeat(16),
      ),
    );
    expect(received(setup, store, visitorSecret).map((opened) => opened.message)).toContainEqual({
      type: 'unavailable',
      ask_id: 'a8'.repeat(16),
      reason: 'budget',
    });
  });

  it('a clipped turn stops once its cost reaches the floor ceiling, not a full reservation', async () => {
    const store = syntheticStore();
    // Every call asks for a tool at 0.003 USD: the turn would go on to its last allowed call.
    const toolUsage: Usage = { ...SMALL_USAGE, inputTokens: 3_000 };
    const provider: LlmProvider & { calls: number } = {
      model: 'tools-forever',
      calls: 0,
      async turn(): Promise<TurnResponse> {
        provider.calls += 1;
        return {
          text: '',
          toolCalls: [
            {
              type: 'tool_use',
              id: `tool-${provider.calls}`,
              name: 'search_products',
              input: { query: 'warm' },
            },
          ],
          stopReason: 'tool_use',
          usage: toolUsage,
        };
      },
    };
    const setup = await harness({
      stores: [store],
      provider,
      records: [{ ...storeRecord(store), tier: { ...TIER, monthlyBudgetUsd: '0.05' } }],
    });
    await setup.db.query(
      'insert into store_days (owner, day, spent, reserved) values ($1, $2, $3, 0)',
      [store.owner, utcDay(NOW), '0.0499'],
    );
    const visitorSecret = generateSecretKey();
    ask(setup, store, visitorSecret, 'a9'.repeat(16));
    await waitUntil(() => received(setup, store, visitorSecret).length > 0);
    await setup.worker.idle();
    // 0, 0.003, 0.006 and 0.009 are below the 0.01 ceiling; at 0.012 no fifth call starts.
    expect(provider.calls).toBe(4);
    expect(received(setup, store, visitorSecret).map((opened) => opened.message)).toContainEqual({
      type: 'unavailable',
      ask_id: 'a9'.repeat(16),
      reason: 'error',
    });
  });

  it('a ticket issued before midnight counts under its issue day after midnight too', async () => {
    const store = syntheticStore();
    const setup = await harness({ stores: [store], messagesPerIpPerDay: 1 });
    const midnight = (utcDay(setup.clock.now) + 1) * SECS_PER_DAY;
    setup.clock.now = midnight - 120;
    const visitorSecret = generateSecretKey();
    const ticket = issueTicket({
      store,
      visitorSecret,
      gatewaySecret: setup.gatewaySecret,
      now: setup.clock.now,
      ticketTags: [[CLIENT_TAG, '7'.repeat(32)]],
    });
    const send = (askId: string) =>
      setup.pool.relay(RELAY).accept(
        askWrap({
          store,
          visitorSecret,
          gatewaySecret: setup.gatewaySecret,
          askId,
          text: 'something warm?',
          now: setup.clock.now,
          ticket,
        }),
      );
    send('d1'.repeat(16));
    await waitUntil(() => received(setup, store, visitorSecret).length > 0);
    await setup.worker.idle();
    // Past midnight, the same ticket: still counted under the day it was issued.
    setup.clock.now = midnight + 60;
    send('d2'.repeat(16));
    await waitUntil(() => received(setup, store, visitorSecret).length > 1);
    await setup.worker.idle();
    expect(received(setup, store, visitorSecret).map((opened) => opened.message)).toContainEqual({
      type: 'unavailable',
      ask_id: 'd2'.repeat(16),
      reason: 'quota',
    });
    expect(await setup.db.query('select day, used from ip_days')).toEqual([
      { day: utcDay(midnight - 120), used: 1 },
    ]);
  });

  it('a malformed client tag is ignored: nothing is counted under it', async () => {
    const store = syntheticStore();
    const setup = await harness({ stores: [store], messagesPerIpPerDay: 1 });
    for (const [index, tag] of ['A'.repeat(32), '8'.repeat(31), `${'8'.repeat(32)}0`].entries()) {
      const visitorSecret = generateSecretKey();
      setup.pool.relay(RELAY).accept(
        askWrap({
          store,
          visitorSecret,
          gatewaySecret: setup.gatewaySecret,
          askId: `e${index}`.repeat(16),
          text: 'something warm?',
          now: setup.clock.now,
          ticketTags: [[CLIENT_TAG, tag]],
        }),
      );
      await waitUntil(() => received(setup, store, visitorSecret).length > 0);
      await setup.worker.idle();
      expect(received(setup, store, visitorSecret).map((opened) => opened.message.type)).toEqual([
        'answer',
      ]);
    }
    expect(await setup.db.query('select * from ip_days')).toEqual([]);
  });

  it("a retried ask counts against the ticket's client like a new one", async () => {
    const store = syntheticStore();
    let calls = 0;
    const provider: LlmProvider = {
      model: 'fails-once',
      async turn(): Promise<TurnResponse> {
        calls += 1;
        if (calls === 1) {
          throw new Error('provider down');
        }
        return { text: 'Here.', toolCalls: [], stopReason: 'end_turn', usage: SMALL_USAGE };
      },
    };
    const setup = await harness({ stores: [store], provider, messagesPerIpPerDay: 10 });
    const visitorSecret = generateSecretKey();
    const send = () =>
      setup.pool.relay(RELAY).accept(
        askWrap({
          store,
          visitorSecret,
          gatewaySecret: setup.gatewaySecret,
          askId: 'c1'.repeat(16),
          text: 'something warm?',
          now: setup.clock.now,
          ticketTags: [[CLIENT_TAG, '6'.repeat(32)]],
        }),
      );
    send();
    await waitUntil(() => received(setup, store, visitorSecret).length > 0);
    await setup.worker.idle();
    // The widget asks again with the same ask id: a retry of the failed record.
    setup.clock.now += 1;
    send();
    await waitUntil(() =>
      received(setup, store, visitorSecret).some((opened) => opened.message.type === 'answer'),
    );
    await setup.worker.idle();
    expect(await setup.db.query('select used from ip_days')).toEqual([{ used: 2 }]);
  });

  it("counts asks per the ticket's client across sessions, refusing past the daily cap with quota", async () => {
    const store = syntheticStore();
    const setup = await harness({ stores: [store], messagesPerIpPerDay: 2 });
    const client = [[CLIENT_TAG, '5'.repeat(32)]];
    const visitors = [generateSecretKey(), generateSecretKey(), generateSecretKey()];
    for (const [index, visitorSecret] of visitors.entries()) {
      setup.pool.relay(RELAY).accept(
        askWrap({
          store,
          visitorSecret,
          gatewaySecret: setup.gatewaySecret,
          askId: `b${index}`.repeat(16),
          text: 'something warm?',
          now: setup.clock.now,
          ticketTags: client,
        }),
      );
      await waitUntil(() => received(setup, store, visitorSecret).length > 0);
      await setup.worker.idle();
    }
    const kinds = visitors.map((visitorSecret) =>
      received(setup, store, visitorSecret).map((opened) => opened.message.type),
    );
    expect(kinds).toEqual([['answer'], ['answer'], ['unavailable']]);
    const [, , third] = visitors;
    expect(
      received(setup, store, third ?? new Uint8Array()).map((opened) => opened.message),
    ).toEqual([{ type: 'unavailable', ask_id: 'b2'.repeat(16), reason: 'quota' }]);
    // A ticket without a client (issued before the gateway added it) is not counted under one.
    const untagged = generateSecretKey();
    ask(setup, store, untagged, 'b3'.repeat(16));
    await waitUntil(() => received(setup, store, untagged).length > 0);
    expect(received(setup, store, untagged).map((opened) => opened.message.type)).toEqual([
      'answer',
    ]);
  });

  it('an answer that comes past the deadline is not sent; its spend is kept and the visitor gets error', async () => {
    const store = syntheticStore();
    const provider = heldProvider();
    const setup = await harness({ stores: [store], provider });
    const visitorSecret = generateSecretKey();
    ask(setup, store, visitorSecret, 'a5'.repeat(16));
    await waitUntil(() => provider.requests.length === 1);
    setup.clock.now += 3 * 60;
    provider.release();
    await setup.worker.idle();
    const messages = received(setup, store, visitorSecret).map((opened) => opened.message);
    expect(messages.some((message) => message.type === 'answer')).toBe(false);
    expect(messages).toContainEqual({
      type: 'unavailable',
      ask_id: 'a5'.repeat(16),
      reason: 'error',
    });
    expect(await day(setup, store)).toEqual({
      spent: costOf(SMALL_USAGE, PRICE).toString(),
      reserved: '0',
    });
  });

  it('a second worker on the same state leaves a turn that is still running alone', async () => {
    const store = syntheticStore();
    const provider = heldProvider();
    const setup = await harness({ stores: [store], provider });
    const second = new Worker({
      relayUrl: RELAY,
      state: setup.state,
      pool: setup.pool,
      gatewayKeys: [getPublicKey(setup.gatewaySecret)],
      providerFor: () => provider,
      price: PRICE,
      // The same holder: the lease (and its epoch) carries over, as on a restart within the TTL.
      holder: HOLDER,
      reserveUsd: '0.25',
      now: () => setup.clock.now,
    });
    running.push(second);
    const visitorSecret = generateSecretKey();
    ask(setup, store, visitorSecret, 'a7'.repeat(16));
    await waitUntil(() => provider.requests.length === 1);
    setup.worker.stop();
    await second.start();
    ask(setup, store, visitorSecret, 'a7'.repeat(16));
    await new Promise((resolve) => setTimeout(resolve, 100));
    await second.idle();
    expect(provider.requests).toHaveLength(1);
    provider.release();
  });

  it('keeps a bounded history per session', async () => {
    const store = syntheticStore();
    const setup = await harness({ stores: [store] });
    const visitorSecret = generateSecretKey();
    for (let index = 0; index < 12; index += 1) {
      ask(setup, store, visitorSecret, index.toString(16).padStart(32, 'c'));
      await waitUntil(() => received(setup, store, visitorSecret).length === index + 1);
      await setup.worker.idle();
    }
    const session = await setup.state.session(
      store.owner,
      store.assistant,
      getPublicKey(visitorSecret),
      NOW,
    );
    expect(session.history.length).toBeGreaterThan(0);
    expect(session.history.length).toBeLessThanOrEqual(20);
  });
});

describe('worker wraps (2.4)', () => {
  it('reads leases from a set, not by deriving keys per wrap', async () => {
    const store = syntheticStore();
    const setup = await harness({ stores: [store] });
    const before = setup.state.leaseCalls;
    for (let index = 0; index < 100; index += 1) {
      setup.worker.isLeased(store.assistant);
    }
    expect(setup.worker.isLeased(store.assistant)).toBe(true);
    expect(setup.worker.isLeased(getPublicKey(generateSecretKey()))).toBe(false);
    expect(setup.state.leaseCalls).toBe(before);
  });

  it('a resubscription skips wraps already verified', async () => {
    const store = syntheticStore();
    const setup = await harness({ stores: [store] });
    const visitorSecret = generateSecretKey();
    ask(setup, store, visitorSecret, 'a6'.repeat(16));
    await waitUntil(() => received(setup, store, visitorSecret).length === 1);
    const first = setup.pool.relay(RELAY);
    const wrapIds = first.events.filter((event) => event.kind === 1059).map((event) => event.id);
    first.drop();
    await waitUntil(() =>
      setup.pool
        .relay(RELAY)
        .open.some((subscription) => subscription.filters.some((filter) => filter['#p'])),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    const replayed = setup.pool.relay(RELAY).delivered;
    expect(wrapIds.some((id) => replayed.includes(id))).toBe(false);
  });

  it('batches every leased A into one wrap REQ and stays within the subscription budget', async () => {
    const stores = Array.from({ length: 40 }, () => syntheticStore());
    const setup = await harness({ stores });
    const relay = setup.pool.relay(RELAY);
    await waitUntil(() =>
      relay.open.some((subscription) => subscription.filters.some((filter) => filter['#p'])),
    );
    const wrapRequests = relay.open.filter((subscription) =>
      subscription.filters.some((filter) => filter.kinds?.includes(1059)),
    );
    expect(wrapRequests).toHaveLength(1);
    expect(wrapRequests[0]?.filters[0]?.['#p']).toHaveLength(40);
    expect(relay.open.length).toBeLessThanOrEqual(SUBSCRIPTION_BUDGET);
    expect(setup.worker.catalogs.size).toBe(40);
  });

  it("a tier that now indexes fewer or more products reloads the store's catalog", async () => {
    const store = syntheticStore();
    const setup = await harness({ stores: [store] });
    expect(setup.worker.catalogs.get(store.owner)?.items.size).toBe(2);
    const setCap = (cap: number) =>
      setup.db.query(
        'update tiers set max_products = $2 where name = (select tier from stores where owner = $1)',
        [store.owner, cap],
      );
    await setCap(1);
    await setup.worker.refreshLeases();
    await setup.worker.catalogsSettled();
    expect([...(setup.worker.catalogs.get(store.owner)?.items.keys() ?? [])]).toEqual([
      'jacket-rain',
    ]);
    await setCap(500);
    await setup.worker.refreshLeases();
    await setup.worker.catalogsSettled();
    expect(setup.worker.catalogs.get(store.owner)?.items.size).toBe(2);
  });

  it('records the origins of each config it loads, once (K21)', async () => {
    const store = syntheticStore();
    const setup = await harness({ stores: [store] });
    expect(setup.worker.catalogs.has(store.owner)).toBe(true);
    await waitUntil(async () => (await originsOf(setup, store.owner)).length > 0);
    expect(await originsOf(setup, store.owner)).toEqual([ORIGIN]);
  });

  it('notes the origins of a quiet store again once due, never sooner (K21)', async () => {
    const store = syntheticStore();
    const setup = await harness({ stores: [store] });
    await waitUntil(async () => (await originsOf(setup, store.owner)).length > 0);
    await setup.db.query('update store_origins set last_seen = 0');
    setup.worker.noteLoadedOrigins();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await lastSeenOf(setup, store.owner))[0]).toBe(0);
    setup.clock.now += ORIGINS_NOTE_EVERY_SECS + 1;
    // The periodic sweep is what notes them again.
    setup.worker.sweepTick();
    await waitUntil(async () => (await lastSeenOf(setup, store.owner))[0] === setup.clock.now);
  });

  it('takes up a store that moved to a new owner key under that key, the same A (K21)', async () => {
    const store = syntheticStore();
    const setup = await harness({ stores: [store] });
    expect(setup.worker.catalogs.has(store.owner)).toBe(true);
    const newOwner = getPublicKey(generateSecretKey());
    const directory = new StoreDirectory(setup.db, new KeyVault(MASTER_KEY));
    expect(await directory.moveStore(store.owner, newOwner, setup.clock.now, undefined)).toEqual({
      ok: true,
    });
    await setup.worker.refreshLeases();
    expect(setup.worker.isLeased(store.assistant)).toBe(true);
    // The old owner's catalog is gone; the new owner's is read (empty: it signed nothing yet).
    expect(setup.worker.catalogs.has(store.owner)).toBe(false);
    await setup.worker.catalogsSettled();
    expect(setup.worker.isUnservable(newOwner)).toBe(true);
  });

  it('a store that stops being active is no longer leased, and its catalog is dropped', async () => {
    const store = syntheticStore();
    const setup = await harness({ stores: [store] });
    expect(setup.worker.catalogs.has(store.owner)).toBe(true);
    await setStatus(setup, store, 'suspended');
    await setup.worker.refreshLeases();
    expect(setup.worker.isLeased(store.assistant)).toBe(false);
    expect(setup.worker.catalogs.has(store.owner)).toBe(false);
  });
});

function listing(secret: Uint8Array, d: string, createdAt: number): NostrEvent {
  return finalizeEvent(
    buildCatalogItemEvent({
      d,
      title: `Item ${d}`,
      description: 'A thing.',
      price: { amount: '10', currency: 'USD' },
      url: `${ORIGIN}/products/${d}`,
      createdAt,
    }),
    secret,
  );
}

function ownerReloads(setup: Harness, store: SyntheticStore): number {
  return setup.pool
    .relay(RELAY)
    .requests.filter((filters) =>
      filters.some(
        (filter) => filter.kinds?.includes(KIND_CONFIG) && filter.authors?.includes(store.owner),
      ),
    ).length;
}

describe('worker catalogs (5.1, 2.4)', () => {
  it('coalesces a burst of catalog events into at most one more reload, one REQ at a time', async () => {
    const store = syntheticStore();
    const setup = await harness({ stores: [store] });
    const relay = setup.pool.relay(RELAY);
    const before = ownerReloads(setup, store);
    for (let index = 0; index < 20; index += 1) {
      relay.accept(listing(store.catalogSecret, `burst-${index}`, NOW - 10));
    }
    await waitUntil(() => setup.worker.catalogs.get(store.owner)?.items.size === 22);
    await setup.worker.catalogsSettled();
    expect(ownerReloads(setup, store) - before).toBeLessThanOrEqual(2);
    // The wrap REQ and one reload page at most.
    expect(relay.maxOpenHistory).toBeLessThanOrEqual(2);
  });

  it('pages a large catalog without losing events that share the page boundary second', async () => {
    const store = syntheticStore();
    // Three listings per second, aligned so the 500-event page boundary (after the 2 newer listings) falls inside one second.
    const many = Array.from({ length: 600 }, (_, index) =>
      listing(store.catalogSecret, `many-${index}`, NOW - 1_000 + Math.floor((index + 1) / 3)),
    );
    const setup = await harness({ stores: [{ ...store, events: [...store.events, ...many] }] });
    expect(setup.worker.catalogs.get(store.owner)?.items.size).toBe(602);
  });

  it("drops a deleted listing, and a key's many old deletions never crowd its listings out", async () => {
    const store = syntheticStore();
    const catalogKey = getPublicKey(store.catalogSecret);
    const kept = listing(store.catalogSecret, 'kept', NOW - 20);
    const gone = listing(store.catalogSecret, 'gone', NOW - 20);
    const deletion = finalizeEvent(
      {
        kind: KIND_DELETION,
        created_at: NOW - 10,
        tags: [['a', `30402:${catalogKey}:gone`]],
        content: '',
      },
      store.catalogSecret,
    );
    // 21 000 deletions of long-gone listings: read whole with the listings, past the page cap.
    const old = Array.from({ length: 21_000 }, (_unused, index) => ({
      id: (1_000_000 + index).toString(16).padStart(64, '0'),
      pubkey: catalogKey,
      created_at: NOW - 5 - (index % 3),
      kind: KIND_DELETION,
      tags: [['a', `30402:${catalogKey}:old-${index}`]],
      content: '',
      sig: '0'.repeat(128),
    }));
    const setup = await harness({
      stores: [{ ...store, events: [...store.events, kept, gone, deletion, ...old] }],
    });
    const items = setup.worker.catalogs.get(store.owner)?.items;
    expect(items?.has('kept')).toBe(true);
    expect(items?.has('gone')).toBe(false);
  }, 60_000);

  it('a failed reload keeps the old cache and retries after the backoff', async () => {
    const store = syntheticStore();
    const setup = await harness({ stores: [store] });
    const relay = setup.pool.relay(RELAY);
    relay.closeOn = (filters) => filters.some((filter) => filter.kinds?.includes(KIND_CONFIG));
    relay.accept(listing(store.catalogSecret, 'late', NOW - 10));
    await waitUntil(() => ownerReloads(setup, store) >= 2);
    expect(setup.worker.catalogs.get(store.owner)?.items.size).toBe(2);
    relay.closeOn = undefined;
    await waitUntil(() => setup.worker.catalogs.get(store.owner)?.items.size === 3, 4_000);
  });

  it('re-issues the live REQ when the config names a new catalog key', async () => {
    const store = syntheticStore();
    const setup = await harness({ stores: [store] });
    const relay = setup.pool.relay(RELAY);
    const nextSecret = generateSecretKey();
    const nextKey = getPublicKey(nextSecret);
    relay.accept(
      finalizeEvent(
        buildCatalogAuth({ key: nextKey, mode: 'hosted', createdAt: NOW - 20 }),
        store.ownerSecret,
      ),
    );
    relay.accept(
      finalizeEvent(
        buildConfigEvent(
          {
            assistant: store.assistant,
            origins: [ORIGIN],
            name: 'Example Shop',
            language: 'en',
            currency: 'USD',
            source: { kind: 'catalog' },
            catalogKey: nextKey,
            createdAt: NOW - 20,
          },
          store.ownerSecret,
        ),
        store.ownerSecret,
      ),
    );
    await waitUntil(() => setup.worker.catalogs.get(store.owner)?.config.catalogKey === nextKey);
    await setup.worker.catalogsSettled();
    relay.accept(listing(nextSecret, 'from-new-key', NOW - 10));
    await waitUntil(() =>
      Boolean(setup.worker.catalogs.get(store.owner)?.items.has('from-new-key')),
    );
  });

  it('a deleted config leaves the store with no catalog', async () => {
    const store = syntheticStore();
    const setup = await harness({ stores: [store] });
    setup.pool.relay(RELAY).accept(
      finalizeEvent(
        {
          kind: KIND_DELETION,
          created_at: NOW - 10,
          content: '',
          tags: [['a', `${KIND_CONFIG}:${store.owner}:${CONFIG_D_TAG}`]],
        },
        store.ownerSecret,
      ),
    );
    await waitUntil(() => !setup.worker.catalogs.has(store.owner));
  });

  it('a config naming a paycore source is unservable, and no other relay is read', async () => {
    const store = syntheticStore();
    const signed = store.events.find((event) => event.kind === KIND_CONFIG);
    if (signed === undefined) {
      throw new Error('no config');
    }
    const tags = signed.tags.map((tag) => (tag[0] === 'source' ? ['source', 'paycore'] : tag));
    const paycoreConfig = finalizeEvent(
      { kind: signed.kind, created_at: signed.created_at, tags, content: signed.content },
      store.ownerSecret,
    );
    const storeAuth = finalizeEvent(
      buildStoreAuthEvent({
        storePubkey: store.catalogKey,
        mode: 'hosted',
        createdAt: NOW - 100,
      }),
      store.ownerSecret,
    );
    const setup = await harness({
      stores: [
        {
          ...store,
          events: [
            ...store.events.filter((event) => event.kind !== KIND_CONFIG),
            paycoreConfig,
            storeAuth,
          ],
        },
      ],
      configurePool: (pool) => {
        pool.relay('wss://nos.lol').accept(storeAuth);
      },
    });
    await setup.worker.catalogsSettled();
    expect(setup.worker.catalogs.has(store.owner)).toBe(false);
    expect(setup.worker.isUnservable(store.owner)).toBe(true);
    expect(setup.pool.relays.get('wss://nos.lol')?.requests).toEqual([]);
    expect([...setup.pool.relays.keys()].sort()).toEqual(['wss://nos.lol', RELAY].sort());
  });

  it('a 30490 revocation arriving on the live REQ removes Buy after the reload, the product stays', async () => {
    const store = syntheticStore();
    const paid = finalizeEvent(
      buildProductEvent({
        d: 'paid',
        title: 'Paid',
        description: '',
        price: { amount: '5', currency: 'USD' },
        accept: [DEVNET_USDC],
        createdAt: NOW - 50,
      }),
      store.catalogSecret,
    );
    const storeAuth = finalizeEvent(
      buildStoreAuthEvent({ storePubkey: store.catalogKey, mode: 'hosted', createdAt: NOW - 100 }),
      store.ownerSecret,
    );
    // The owner's 10133: the coins a payable listing is paid in (owner catalog).
    const payto = finalizeEvent(
      { kind: 10133, created_at: NOW - 100, tags: [['accept', DEVNET_USDC]], content: '' },
      store.ownerSecret,
    );
    const setup = await harness({
      stores: [{ ...store, events: [...store.events, paid, storeAuth, payto] }],
    });
    await setup.worker.catalogsSettled();
    expect(setup.worker.catalogs.get(store.owner)?.items.get('paid')?.payable?.network).toBe(
      'devnet',
    );
    setup.pool
      .relay(RELAY)
      .accept(
        finalizeEvent(buildStoreRevocationEvent(store.catalogKey, NOW - 10), store.ownerSecret),
      );
    await waitUntil(
      () => setup.worker.catalogs.get(store.owner)?.items.get('paid')?.payable === undefined,
    );
    expect(setup.worker.catalogs.get(store.owner)?.items.has('paid')).toBe(true);
  });
});

describe('worker catalogs over the owner catalog', () => {
  it("a PayCore store's newer version arriving on the live REQ replaces the catalog key's, and a later tombstone removes it", async () => {
    const store = syntheticStore();
    const storeSecret = generateSecretKey();
    const storeKey = getPublicKey(storeSecret);
    const storeAuth = finalizeEvent(
      buildStoreAuthEvent({ storePubkey: storeKey, mode: 'self-host', createdAt: NOW - 100 }),
      store.ownerSecret,
    );
    const setup = await harness({
      stores: [{ ...store, events: [...store.events, storeAuth] }],
    });
    await setup.worker.catalogsSettled();
    expect(setup.worker.catalogs.get(store.owner)?.items.get('jacket-wool')?.author).toBe(
      store.catalogKey,
    );
    setup.pool.relay(RELAY).accept(listing(storeSecret, 'jacket-wool', NOW - 10));
    await waitUntil(
      () => setup.worker.catalogs.get(store.owner)?.items.get('jacket-wool')?.author === storeKey,
    );
    setup.pool.relay(RELAY).accept(
      finalizeEvent(
        {
          kind: 5,
          created_at: NOW - 5,
          tags: [['a', `30402:${storeKey}:jacket-wool`]],
          content: '',
        },
        storeSecret,
      ),
    );
    await waitUntil(
      () => setup.worker.catalogs.get(store.owner)?.items.has('jacket-wool') === false,
    );
    expect(setup.worker.catalogs.get(store.owner)?.items.has('jacket-rain')).toBe(true);
  });
});

const DEVNET_USDC =
  'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1/token:4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';

/** A store on keys given by the test: its config names `catalogSecret`'s key and, when given, a separate policy key. */
function storeOnKeys(input: {
  catalogSecret: Uint8Array;
  policySecret?: Uint8Array;
  listings?: NostrEvent[];
}): SyntheticStore {
  const ownerSecret = generateSecretKey();
  const assistantSecret = generateSecretKey();
  const catalogKey = getPublicKey(input.catalogSecret);
  const policyKey = input.policySecret ? getPublicKey(input.policySecret) : undefined;
  const config = finalizeEvent(
    buildConfigEvent(
      {
        assistant: getPublicKey(assistantSecret),
        origins: [ORIGIN],
        name: 'Second Shop',
        language: 'en',
        currency: 'USD',
        source: { kind: 'catalog' },
        catalogKey,
        ...(policyKey === undefined ? {} : { policyKey }),
        createdAt: NOW - 100,
      },
      ownerSecret,
    ),
    ownerSecret,
  );
  const auths = [catalogKey, ...(policyKey === undefined ? [] : [policyKey])].map((key) =>
    finalizeEvent(buildCatalogAuth({ key, mode: 'hosted', createdAt: NOW - 100 }), ownerSecret),
  );
  return {
    ownerSecret,
    owner: getPublicKey(ownerSecret),
    assistantSecret,
    assistant: getPublicKey(assistantSecret),
    catalogSecret: input.catalogSecret,
    catalogKey,
    events: [config, ...auths, ...(input.listings ?? [])],
  };
}

function liveRequests(setup: Harness) {
  return setup.pool
    .relay(RELAY)
    .open.filter((subscription) => subscription.filters.some((filter) => filter.limit === 0));
}

function wrapRequests(setup: Harness) {
  return setup.pool
    .relay(RELAY)
    .open.filter((subscription) =>
      subscription.filters.some((filter) => filter.kinds?.includes(1059)),
    );
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('worker review round 2', () => {
  it('a key two stores share reloads both of them', async () => {
    const first = syntheticStore();
    const second = storeOnKeys({ catalogSecret: first.catalogSecret });
    // Each row keeps its own server K (unique in the database); the configs name the shared key.
    const ownKey = generateSecretKey();
    const setup = await harness({
      stores: [first, second],
      records: [
        storeRecord(first),
        storeRecord({ ...second, catalogSecret: ownKey, catalogKey: getPublicKey(ownKey) }),
      ],
    });
    expect(setup.worker.catalogs.get(second.owner)?.items.size).toBe(2);
    setup.pool.relay(RELAY).accept(listing(first.catalogSecret, 'shared', NOW - 10));
    await waitUntil(
      () =>
        setup.worker.catalogs.get(first.owner)?.items.size === 3 &&
        setup.worker.catalogs.get(second.owner)?.items.size === 3,
    );
  });

  it('watches a catalog key apart from the policy key', async () => {
    const catalogSecret = generateSecretKey();
    const store = storeOnKeys({ catalogSecret, policySecret: generateSecretKey() });
    const setup = await harness({ stores: [store] });
    setup.pool.relay(RELAY).accept(listing(catalogSecret, 'apart', NOW - 10));
    await waitUntil(() => setup.worker.catalogs.get(store.owner)?.items.size === 1);
  });

  it('after a dropped connection: one live and one wrap REQ come back, and every store reloads in full', async () => {
    const store = syntheticStore();
    const setup = await harness({ stores: [store] });
    const old = setup.pool.relay(RELAY);
    old.drop();
    // Published while the worker was away: only a full reload sees it.
    const fresh = setup.pool.relay(RELAY);
    fresh.events.push(listing(store.catalogSecret, 'missed', NOW - 10));
    await waitUntil(() => setup.worker.catalogs.get(store.owner)?.items.size === 3, 4_000);
    await waitUntil(() => liveRequests(setup).length === 1 && wrapRequests(setup).length === 1);
    await pause(2_500);
    expect(liveRequests(setup)).toHaveLength(1);
    expect(wrapRequests(setup)).toHaveLength(1);
    expect(fresh.requests.filter((filters) => filters[0]?.limit === 0)).toHaveLength(1);
  });

  it('a re-issue closes the old REQs without starting a reconnect', async () => {
    const store = syntheticStore();
    const later = syntheticStore();
    const setup = await harness({
      stores: [store, later],
      records: [storeRecord(store), storeRecord(later, 'pending')],
    });
    const relay = setup.pool.relay(RELAY);
    await setStatus(setup, later, 'active');
    await setup.worker.refreshLeases();
    await waitUntil(() => setup.worker.catalogs.has(later.owner));
    await waitUntil(() =>
      wrapRequests(setup).some((subscription) => subscription.filters[0]?.['#p']?.length === 2),
    );
    const reloads = ownerReloads(setup, store);
    await pause(2_500);
    expect(wrapRequests(setup)).toHaveLength(1);
    expect(liveRequests(setup)).toHaveLength(1);
    expect(ownerReloads(setup, store)).toBe(reloads);
    expect(relay).toBe(setup.pool.relay(RELAY));
    // The newly leased store answers.
    const visitorSecret = generateSecretKey();
    ask(setup, later, visitorSecret, 'a8'.repeat(16));
    await waitUntil(() => received(setup, later, visitorSecret).length === 1);
  });

  it('a wrap REQ with no real EOSE is closed and reopened after the backoff', async () => {
    const store = syntheticStore();
    const setup = await harness({
      stores: [store],
      historyTimeoutMs: 100,
      configurePool: (pool) => {
        pool.relay(RELAY).holdEose = (filters) =>
          filters.some((filter) => filter.kinds?.includes(1059));
      },
    });
    const opened = () =>
      setup.pool
        .relay(RELAY)
        .requests.filter((filters) => filters.some((filter) => filter.kinds?.includes(1059)))
        .length;
    await waitUntil(() => opened() >= 2, 4_000);
    expect(wrapRequests(setup).length).toBeLessThanOrEqual(1);
  });

  it('a page whose connection died after its EOSE does not count: the reload runs again', async () => {
    const store = syntheticStore();
    const setup = await harness({ stores: [store] });
    const old = setup.pool.relay(RELAY);
    old.disconnectAfterEose = (filters) =>
      filters.some((filter) => filter.kinds?.includes(KIND_CONFIG));
    old.accept(listing(store.catalogSecret, 'after-drop', NOW - 10));
    await waitUntil(() => setup.worker.catalogs.get(store.owner)?.items.size === 3, 4_000);
    const fresh = setup.pool.relay(RELAY);
    expect(fresh).not.toBe(old);
    expect(
      fresh.requests.filter((filters) =>
        filters.some((filter) => filter.kinds?.includes(KIND_CONFIG)),
      ).length,
    ).toBeGreaterThanOrEqual(1);
  });

  it('a key the owner authorized only with a 30490 writes the owner catalog: its products, read from the Askr relay only', async () => {
    const store = syntheticStore();
    const storeAuth = finalizeEvent(
      buildStoreAuthEvent({
        storePubkey: store.catalogKey,
        mode: 'hosted',
        createdAt: NOW - 100,
      }),
      store.ownerSecret,
    );
    const setup = await harness({
      stores: [
        {
          ...store,
          events: [...store.events.filter((event) => event.kind !== KIND_CATALOG_AUTH), storeAuth],
        },
      ],
      configurePool: (pool) => {
        pool.relay('wss://nos.lol').accept(storeAuth);
      },
    });
    await setup.worker.catalogsSettled();
    expect(setup.worker.catalogs.get(store.owner)?.items.size).toBe(2);
    expect(setup.pool.relays.get('wss://nos.lol')?.requests).toEqual([]);
  });

  it('events during a pending retry wait for it instead of reloading at once', async () => {
    const store = syntheticStore();
    const setup = await harness({ stores: [store] });
    const relay = setup.pool.relay(RELAY);
    relay.closeOn = (filters) => filters.some((filter) => filter.kinds?.includes(KIND_CONFIG));
    const before = ownerReloads(setup, store);
    relay.accept(listing(store.catalogSecret, 'retry-0', NOW - 10));
    await waitUntil(() => ownerReloads(setup, store) === before + 1);
    for (let index = 1; index < 6; index += 1) {
      relay.accept(listing(store.catalogSecret, `retry-${index}`, NOW - 10));
    }
    await pause(100);
    expect(ownerReloads(setup, store)).toBe(before + 1);
  });

  it('a worker stopped while starting opens nothing', async () => {
    const store = syntheticStore();
    const setup = await harness({ stores: [store], idle: true });
    const started = setup.worker.start();
    setup.worker.stop();
    await started;
    await pause(50);
    expect(setup.pool.relay(RELAY).open).toHaveLength(0);
  });

  it('sweeps on an interval', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const store = syntheticStore();
      const setup = await harness({ stores: [store] });
      const visitor = 'b'.repeat(64);
      const session = await setup.state.session(store.owner, store.assistant, visitor, NOW);
      setup.clock.now = session.sessionEnd;
      session.history = [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }];
      await seedHistory(setup.db, session);
      vi.advanceTimersByTime(60_000);
      expect(setup.state.sweepCalls).toBeGreaterThan(0);
      await setup.state.lastSweep;
      expect(
        (await setup.state.session(store.owner, store.assistant, visitor, NOW)).history,
      ).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('an ask for a store with no catalog gets error and frees its reservation', async () => {
    const store = syntheticStore();
    const withoutConfig = { ...store, events: store.events.slice(1) };
    const setup = await harness({ stores: [withoutConfig] });
    expect(setup.worker.catalogs.has(store.owner)).toBe(false);
    const visitorSecret = generateSecretKey();
    ask(setup, store, visitorSecret, 'a9'.repeat(16));
    await waitUntil(() => received(setup, store, visitorSecret).length === 1);
    await setup.worker.idle();
    expect(received(setup, store, visitorSecret)[0]?.message).toEqual({
      type: 'unavailable',
      ask_id: 'a9'.repeat(16),
      reason: 'error',
    });
    expect(await day(setup, store)).toEqual({ spent: '0', reserved: '0' });
  });

  it('a restart with a reload retry pending still reloads', async () => {
    const store = syntheticStore();
    const setup = await harness({ stores: [store] });
    const relay = setup.pool.relay(RELAY);
    relay.closeOn = (filters) => filters.some((filter) => filter.kinds?.includes(KIND_CONFIG));
    const before = ownerReloads(setup, store);
    relay.accept(listing(store.catalogSecret, 'restart', NOW - 10));
    await waitUntil(() => ownerReloads(setup, store) === before + 1);
    setup.worker.stop();
    relay.closeOn = undefined;
    await setup.worker.start();
    expect(setup.worker.catalogs.get(store.owner)?.items.size).toBe(3);
  });

  it('a relay sending events nobody asked for cannot hold the queue', async () => {
    const store = syntheticStore();
    const setup = await harness({ stores: [store] });
    const relay = setup.pool.relay(RELAY);
    let serial = 0;
    relay.stray = () =>
      Array.from({ length: 500 }, () => {
        serial += 1;
        return {
          ...listing(store.catalogSecret, 'x', NOW),
          id: serial.toString(16).padStart(64, '0'),
          pubkey: 'f'.repeat(64),
        };
      });
    const before = ownerReloads(setup, store);
    relay.accept(listing(store.catalogSecret, 'stray', NOW - 10));
    await waitUntil(() => setup.worker.catalogs.get(store.owner)?.items.size === 3);
    await setup.worker.catalogsSettled();
    expect(ownerReloads(setup, store) - before).toBeLessThanOrEqual(2);
  });

  it('a worker stopped while starting leaves no sweep running', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const store = syntheticStore();
      const setup = await harness({ stores: [store], idle: true });
      const started = setup.worker.start();
      setup.worker.stop();
      await started;
      vi.advanceTimersByTime(120_000);
      expect(setup.state.sweepCalls).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a relay that keeps closing the live REQ meets a growing backoff, not a reload storm', async () => {
    const store = syntheticStore();
    const setup = await harness({ stores: [store] });
    const relay = setup.pool.relay(RELAY);
    const opens = () => relay.requests.filter((filters) => filters[0]?.limit === 0).length;
    const before = opens();
    relay.closeOn = (filters) => filters[0]?.limit === 0;
    relay.open
      .filter((subscription) => subscription.filters[0]?.limit === 0)
      .forEach((subscription) => subscription.params.onclose?.('closed by relay'));
    // Delays of 0.5-1 s, 1-2 s, 2-4 s: at most three reopens in 4.2 s; a reset each time allows four or more.
    await pause(4_200);
    expect(opens() - before).toBeLessThanOrEqual(3);
  });
});

/** Junk deletions by `author`, 500 per page, each page older than the last: a relay that never runs out. */
function endlessPages(author: string, pages: number) {
  let serial = 0;
  let served = 0;
  return (filters: { authors?: string[]; kinds?: number[] }[]) => {
    if (served >= pages || !filters.some((filter) => filter.authors?.includes(author))) {
      return [];
    }
    served += 1;
    return Array.from({ length: 500 }, () => {
      serial += 1;
      return {
        id: serial.toString(16).padStart(64, '0'),
        pubkey: author,
        created_at: NOW - 100_000 - serial,
        kind: KIND_DELETION,
        tags: [],
        content: '',
        sig: '',
      };
    });
  };
}

describe('worker review round 3', () => {
  it('a turn that ends after its session ended is charged what it spent, and a queued ask is not started', async () => {
    const store = syntheticStore();
    const provider = heldProvider();
    const setup = await harness({ stores: [store], provider });
    const visitorSecret = generateSecretKey();
    ask(setup, store, visitorSecret, 'b1'.repeat(16));
    await waitUntil(() => provider.requests.length === 1);
    ask(setup, store, visitorSecret, 'b2'.repeat(16));
    await pause(50);
    const session = await setup.state.storedSession(store.assistant, getPublicKey(visitorSecret));
    if (!session) {
      throw new Error('no session');
    }
    setup.clock.now = session.sessionEnd + 5;
    provider.release();
    await setup.worker.idle();
    expect(provider.requests).toHaveLength(1);
    // Settled into the day the reservation was made.
    expect(await setup.state.dayTotals(store.owner, NOW)).toEqual({
      spent: costOf(SMALL_USAGE, PRICE).toString(),
      reserved: '0',
    });
    expect(
      received(setup, store, visitorSecret).some((opened) => opened.message.type === 'answer'),
    ).toBe(false);
  });

  it('reads wraps from ten minutes back', async () => {
    const store = syntheticStore();
    const setup = await harness({ stores: [store] });
    await waitUntil(() => wrapRequests(setup).length === 1);
    expect(wrapRequests(setup)[0]?.filters[0]?.since).toBe(NOW - 10 * 60);
  });

  it('a relay that keeps closing the wrap REQ meets a growing backoff', async () => {
    const store = syntheticStore();
    const setup = await harness({ stores: [store] });
    const relay = setup.pool.relay(RELAY);
    await waitUntil(() => wrapRequests(setup).length === 1);
    const opens = () =>
      relay.requests.filter((filters) => filters.some((filter) => filter.kinds?.includes(1059)))
        .length;
    const before = opens();
    relay.closeOn = (filters) => filters.some((filter) => filter.kinds?.includes(1059));
    wrapRequests(setup).forEach((subscription) => subscription.params.onclose?.('closed by relay'));
    await pause(4_200);
    expect(opens() - before).toBeLessThanOrEqual(3);
  });

  it('caps the pages a relay can make one reload read', async () => {
    const store = syntheticStore();
    const setup = await harness({ stores: [store] });
    const relay = setup.pool.relay(RELAY);
    relay.stray = endlessPages(store.owner, 60);
    const before = ownerReloads(setup, store);
    relay.accept(listing(store.catalogSecret, 'capped', NOW - 10));
    await waitUntil(() => ownerReloads(setup, store) > before);
    await setup.worker.catalogsSettled();
    await waitUntil(() => setup.worker.catalogs.get(store.owner)?.items.size === 3);
    expect(ownerReloads(setup, store) - before).toBe(40);
  });

  it('a store read in full that names another assistant is unservable, not loading', async () => {
    const store = syntheticStore();
    // The database holds another assistant key than the one the config names.
    const otherAssistant = generateSecretKey();
    const record = storeRecord({
      ...store,
      assistantSecret: otherAssistant,
      assistant: getPublicKey(otherAssistant),
    });
    const setup = await harness({ stores: [store], records: [record] });
    expect(setup.worker.catalogs.has(store.owner)).toBe(false);
    expect(setup.worker.isUnservable(store.owner)).toBe(true);
  });

  it('a store dropped while its reload reads does not come back when the read ends', async () => {
    const store = syntheticStore();
    const setup = await harness({ stores: [store] });
    const relay = setup.pool.relay(RELAY);
    relay.delayMs = 100;
    const before = ownerReloads(setup, store);
    relay.accept(listing(store.catalogSecret, 'dropped', NOW - 10));
    await waitUntil(() => ownerReloads(setup, store) > before);
    await setStatus(setup, store, 'suspended');
    await setup.worker.refreshLeases();
    await pause(600);
    expect(setup.worker.catalogs.has(store.owner)).toBe(false);
  });

  it('a re-issue on a connection that stayed up keeps it counted as stable for the backoff', async () => {
    const store = syntheticStore();
    const setup = await harness({ stores: [store], stableConnectionMs: 300 });
    const relay = setup.pool.relay(RELAY);
    const live = () => relay.requests.filter((filters) => filters[0]?.limit === 0).length;
    const closeLive = () =>
      liveRequests(setup).forEach((subscription) =>
        subscription.params.onclose?.('closed by relay'),
      );
    // Two failed reopens grow the backoff to its third step (2-4 s).
    relay.closeOn = (filters) => filters[0]?.limit === 0;
    const base = live();
    closeLive();
    await waitUntil(() => live() >= base + 2, 4_000);
    relay.closeOn = undefined;
    await waitUntil(() => liveRequests(setup).length === 1, 5_000);
    await pause(400);
    // A re-issue on the same connection, then a close: the connection was up long enough.
    const nextSecret = generateSecretKey();
    relay.accept(
      finalizeEvent(
        buildCatalogAuth({ key: getPublicKey(nextSecret), mode: 'hosted', createdAt: NOW - 20 }),
        store.ownerSecret,
      ),
    );
    relay.accept(
      finalizeEvent(
        buildConfigEvent(
          {
            assistant: store.assistant,
            origins: [ORIGIN],
            name: 'Example Shop',
            language: 'en',
            currency: 'USD',
            source: { kind: 'catalog' },
            catalogKey: getPublicKey(nextSecret),
            createdAt: NOW - 20,
          },
          store.ownerSecret,
        ),
        store.ownerSecret,
      ),
    );
    const reissued = live();
    await waitUntil(() => live() > reissued);
    const beforeClose = live();
    closeLive();
    await waitUntil(() => live() > beforeClose, 1_500);
  });
});

describe('worker review round 4', () => {
  it('a session replaced while its turn runs is charged what the turn spent', async () => {
    const store = syntheticStore();
    const provider = heldProvider();
    const setup = await harness({ stores: [store], provider });
    const visitorSecret = generateSecretKey();
    ask(setup, store, visitorSecret, 'c1'.repeat(16));
    await waitUntil(() => provider.requests.length === 1);
    const session = await setup.state.storedSession(store.assistant, getPublicKey(visitorSecret));
    if (!session) {
      throw new Error('no session');
    }
    // A resend inside the end margin starts a fresh session while the turn still runs.
    setup.clock.now = session.sessionEnd - 200;
    ask(setup, store, visitorSecret, 'c2'.repeat(16));
    await waitUntil(
      async () =>
        (await setup.state.storedSession(store.assistant, getPublicKey(visitorSecret)))?.id !==
        session.id,
    );
    provider.release();
    await waitUntil(() => provider.requests.length === 2);
    provider.release();
    await setup.worker.idle();
    expect(await setup.state.dayTotals(store.owner, NOW)).toEqual({
      spent: costOf(SMALL_USAGE, PRICE).toString(),
      reserved: '0',
    });
  });

  it('a wrap REQ on a connection that stayed up resets its backoff', async () => {
    const store = syntheticStore();
    const setup = await harness({ stores: [store], stableConnectionMs: 300 });
    const relay = setup.pool.relay(RELAY);
    const opens = () =>
      relay.requests.filter((filters) => filters.some((filter) => filter.kinds?.includes(1059)))
        .length;
    const closeWraps = () =>
      wrapRequests(setup).forEach((subscription) =>
        subscription.params.onclose?.('closed by relay'),
      );
    await waitUntil(() => wrapRequests(setup).length === 1);
    relay.closeOn = (filters) => filters.some((filter) => filter.kinds?.includes(1059));
    const base = opens();
    closeWraps();
    await waitUntil(() => opens() >= base + 2, 4_000);
    relay.closeOn = undefined;
    await waitUntil(() => wrapRequests(setup).length === 1, 5_000);
    await pause(400);
    const beforeClose = opens();
    closeWraps();
    await waitUntil(() => opens() > beforeClose, 1_500);
  });

  it('a wrap re-issue on a connection that stayed up keeps it counted as stable', async () => {
    const store = syntheticStore();
    const later = syntheticStore();
    const setup = await harness({
      stores: [store, later],
      records: [storeRecord(store), storeRecord(later, 'pending')],
      stableConnectionMs: 300,
    });
    const relay = setup.pool.relay(RELAY);
    const opens = () =>
      relay.requests.filter((filters) => filters.some((filter) => filter.kinds?.includes(1059)))
        .length;
    const closeWraps = () =>
      wrapRequests(setup).forEach((subscription) =>
        subscription.params.onclose?.('closed by relay'),
      );
    await waitUntil(() => wrapRequests(setup).length === 1);
    relay.closeOn = (filters) => filters.some((filter) => filter.kinds?.includes(1059));
    const base = opens();
    closeWraps();
    await waitUntil(() => opens() >= base + 2, 4_000);
    relay.closeOn = undefined;
    await waitUntil(() => wrapRequests(setup).length === 1, 5_000);
    await pause(400);
    // A re-issue on the same connection, then a close.
    const reissued = opens();
    await setStatus(setup, later, 'active');
    await setup.worker.refreshLeases();
    await waitUntil(() => opens() > reissued);
    await waitUntil(() => wrapRequests(setup).length === 1);
    const beforeClose = opens();
    closeWraps();
    await waitUntil(() => opens() > beforeClose, 1_500);
  });
});

describe('server core review: worker', () => {
  it('a running record under a dead lease is re-run on a resend', async () => {
    const store = syntheticStore();
    const provider = heldProvider();
    const setup = await harness({ stores: [store], provider });
    const visitorSecret = generateSecretKey();
    const askId = 'd1'.repeat(16);
    ask(setup, store, visitorSecret, askId);
    await waitUntil(() => provider.requests.length === 1);
    // The first worker is gone with its turn still running before the deadline; another takes the store.
    setup.worker.stop();
    await setup.state.releaseLeases(HOLDER);
    const second = new Worker({
      relayUrl: RELAY,
      state: setup.state,
      pool: setup.pool,
      gatewayKeys: [getPublicKey(setup.gatewaySecret)],
      providerFor: () => provider,
      price: PRICE,
      holder: 'second-worker',
      reserveUsd: '0.25',
      now: () => setup.clock.now,
    });
    running.push(second);
    await second.start();
    expect(second.leaseOf(store.assistant)?.epoch).toBe(2);
    ask(setup, store, visitorSecret, askId);
    await waitUntil(() => provider.requests.length === 2);
    provider.release();
    await second.idle();
    const answers = received(setup, store, visitorSecret).filter(
      (opened) => opened.message.type === 'answer',
    );
    expect(answers.map((opened) => opened.message.ask_id)).toEqual([askId]);
  });

  it('a worker whose lease moved on drops an ask silently and reserves nothing', async () => {
    const store = syntheticStore();
    const provider = scriptedProvider(['Here.']);
    const setup = await harness({ stores: [store], provider });
    // Another instance took the store; this worker has not refreshed its leases yet.
    await setup.db.query(
      `update leases set holder = 'other', epoch = epoch + 1, expires_at = $2 where owner = $1`,
      [store.owner, setup.clock.now + 60],
    );
    const visitorSecret = generateSecretKey();
    ask(setup, store, visitorSecret, 'd2'.repeat(16));
    await waitUntil(() => setup.logs.includes('ask dropped: superseded'));
    await setup.worker.idle();
    expect(received(setup, store, visitorSecret)).toEqual([]);
    expect(provider.requests).toHaveLength(0);
    expect(await day(setup, store)).toEqual({ spent: '0', reserved: '0' });
  });

  it('two asks of one session read back to back are taken in arrival order', async () => {
    const store = syntheticStore();
    const setup = await harness({ stores: [store] });
    const visitorSecret = generateSecretKey();
    // The first intake is slow: the second must still wait behind it.
    setup.state.rumorSeenDelaysMs.push(200);
    ask(setup, store, visitorSecret, 'e1'.repeat(16));
    ask(setup, store, visitorSecret, 'e2'.repeat(16));
    await waitUntil(() => received(setup, store, visitorSecret).length === 2);
    await setup.worker.idle();
    expect(received(setup, store, visitorSecret).map((opened) => opened.message.ask_id)).toEqual([
      'e1'.repeat(16),
      'e2'.repeat(16),
    ]);
  });

  it('a shutdown waits for a turn in flight only so long, then gives the leases up', async () => {
    const store = syntheticStore();
    const provider = heldProvider();
    const setup = await harness({ stores: [store], provider });
    ask(setup, store, generateSecretKey(), 'f1'.repeat(16));
    await waitUntil(() => provider.requests.length === 1);
    const started = Date.now();
    await setup.worker.shutdown(200);
    expect(Date.now() - started).toBeLessThan(2_000);
    const taken = await setup.state.acquireLeases('other', setup.clock.now, 60);
    expect(taken.map((lease) => lease.store.owner)).toEqual([store.owner]);
    provider.release();
  });
});

describe('server core review 2: worker', () => {
  it('a turn whose answer step fails after its model calls settles what they spent', async () => {
    const store = syntheticStore();
    const setup = await harness({ stores: [store] });
    setup.state.answerFails = true;
    const visitorSecret = generateSecretKey();
    const askId = 'a7'.repeat(16);
    ask(setup, store, visitorSecret, askId);
    await waitUntil(() => received(setup, store, visitorSecret).length > 0);
    await setup.worker.idle();
    expect(received(setup, store, visitorSecret).map((opened) => opened.message)).toContainEqual({
      type: 'unavailable',
      ask_id: askId,
      reason: 'error',
    });
    expect(await day(setup, store)).toEqual({
      spent: costOf(SMALL_USAGE, PRICE).toString(),
      reserved: '0',
    });
  });

  it('a shutdown waits for a lease renewal in flight before giving the leases up', async () => {
    const store = syntheticStore();
    const setup = await harness({ stores: [store] });
    let openGate: () => void = () => undefined;
    setup.state.leaseGate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    const renewal = setup.worker.refreshLeases();
    await waitUntil(() => setup.state.leaseGateEntered);
    const shutdown = setup.worker.shutdown(100);
    await new Promise((resolve) => setTimeout(resolve, 50));
    openGate();
    await shutdown;
    await renewal;
    setup.state.leaseGate = undefined;
    const taken = await setup.state.acquireLeases('other', setup.clock.now, 60);
    expect(taken.map((lease) => lease.store.owner)).toEqual([store.owner]);
  });
});

describe('catalog loader with a config delegate (askr-shopify 1.3, 1.5)', () => {
  function delegateConfigOf(store: SyntheticStore, delegateSecret: Uint8Array, createdAt: number) {
    return finalizeEvent(
      buildConfigEvent(
        {
          assistant: store.assistant,
          origins: ['https://delegated.example'],
          name: 'Delegated Shop',
          language: 'en',
          currency: 'USD',
          source: { kind: 'catalog' },
          catalogKey: store.catalogKey,
          createdAt,
        },
        delegateSecret,
      ),
      delegateSecret,
    );
  }

  it("serves a delegate's config published after the grant's reload, and notes no origins of it", async () => {
    const store = syntheticStore();
    const delegateSecret = generateSecretKey();
    const delegate = getPublicKey(delegateSecret);
    // Only the grant and the catalog: the owner never signs a config.
    const withoutConfig = {
      ...store,
      events: [
        ...store.events.filter((event) => event.kind !== KIND_CONFIG),
        finalizeEvent(
          buildConfigDelegation({ key: delegate, createdAt: NOW - 90 }),
          store.ownerSecret,
        ),
      ],
    };
    const setup = await harness({ stores: [withoutConfig] });
    await setup.worker.catalogsSettled();
    expect(setup.worker.isUnservable(store.owner)).toBe(true);
    // The live REQ already covers the delegate, so its first config reloads the store.
    setup.pool.relay(RELAY).accept(delegateConfigOf(store, delegateSecret, NOW - 10));
    await waitUntil(() => setup.worker.catalogs.has(store.owner), 20_000);
    await setup.worker.catalogsSettled();
    expect(setup.worker.catalogs.get(store.owner)?.config.name).toBe('Delegated Shop');
    expect(setup.worker.catalogs.get(store.owner)?.items.size).toBe(2);
    setup.worker.noteLoadedOrigins();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await originsOf(setup, store.owner)).toEqual([]);
    // Revoked: the store has no config again.
    setup.pool
      .relay(RELAY)
      .accept(finalizeEvent(buildConfigDelegationRevocation(delegate, NOW - 5), store.ownerSecret));
    await waitUntil(() => !setup.worker.catalogs.has(store.owner), 20_000);
    await setup.worker.catalogsSettled();
    expect(setup.worker.isUnservable(store.owner)).toBe(true);
    // The live REQ no longer follows the revoked delegate.
    const followsDelegate = () =>
      setup.pool
        .relay(RELAY)
        .open.some((subscription) =>
          subscription.filters.some((filter) => filter.authors?.includes(delegate) === true),
        );
    await waitUntil(() => !followsDelegate(), 20_000);
  });

  it("a failed read of the delegate's events keeps the cache and is retried", async () => {
    const store = syntheticStore();
    const delegateSecret = generateSecretKey();
    const delegate = getPublicKey(delegateSecret);
    const setup = await harness({
      historyTimeoutMs: 100,
      stores: [
        {
          ...store,
          events: [
            ...store.events.filter((event) => event.kind !== KIND_CONFIG),
            finalizeEvent(
              buildConfigDelegation({ key: delegate, createdAt: NOW - 90 }),
              store.ownerSecret,
            ),
            delegateConfigOf(store, delegateSecret, NOW - 20),
          ],
        },
      ],
    });
    await setup.worker.catalogsSettled();
    expect(setup.worker.catalogs.get(store.owner)?.config.name).toBe('Delegated Shop');
    const relay = setup.pool.relay(RELAY);
    // Only the history read of the delegate's configs hangs; the live REQ has no kinds.
    relay.holdEose = (filters) =>
      filters.some(
        (filter) =>
          filter.authors?.includes(delegate) === true &&
          filter.kinds?.includes(KIND_CONFIG) === true,
      );
    const renamed = finalizeEvent(
      buildConfigEvent(
        {
          assistant: store.assistant,
          origins: ['https://delegated.example'],
          name: 'Renamed Shop',
          language: 'en',
          currency: 'USD',
          source: { kind: 'catalog' },
          catalogKey: store.catalogKey,
          createdAt: NOW - 10,
        },
        delegateSecret,
      ),
      delegateSecret,
    );
    relay.accept(renamed);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(setup.worker.catalogs.get(store.owner)?.config.name).toBe('Delegated Shop');
    relay.holdEose = undefined;
    await waitUntil(
      () => setup.worker.catalogs.get(store.owner)?.config.name === 'Renamed Shop',
      20_000,
    );
  });

  it("an owner's config newer than the delegate's is served and notes its origins", async () => {
    const store = syntheticStore();
    const delegateSecret = generateSecretKey();
    const delegate = getPublicKey(delegateSecret);
    const setup = await harness({
      stores: [
        {
          ...store,
          events: [
            ...store.events,
            finalizeEvent(
              buildConfigDelegation({ key: delegate, createdAt: NOW - 200 }),
              store.ownerSecret,
            ),
            delegateConfigOf(store, delegateSecret, NOW - 150),
          ],
        },
      ],
    });
    await setup.worker.catalogsSettled();
    expect(setup.worker.catalogs.get(store.owner)?.config.name).toBe('Example Shop');
    await waitUntil(async () => (await originsOf(setup, store.owner)).length > 0, 20_000);
    expect(await originsOf(setup, store.owner)).toEqual([ORIGIN]);
  });
});

async function originsOf(setup: { db: Db }, owner: string): Promise<string[]> {
  const rows = await setup.db.query<{ origin: string }>(
    'select origin from store_origins where owner = $1',
    [owner],
  );
  return rows.map((row) => row.origin);
}

async function lastSeenOf(setup: { db: Db }, owner: string): Promise<number[]> {
  const rows = await setup.db.query<{ last_seen: string | number }>(
    'select last_seen from store_origins where owner = $1',
    [owner],
  );
  return rows.map((row) => Number(row.last_seen));
}
