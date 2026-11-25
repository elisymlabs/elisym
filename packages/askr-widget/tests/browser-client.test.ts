// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import type { StoreCheckDeps } from '../src/store-check';

const calls = vi.hoisted(() => ({ deps: [] as unknown[] }));
vi.mock('../src/store-check', () => ({
  checkStore: vi.fn(async (_owner: string, deps: unknown) => {
    calls.deps.push(deps);
    return { visibility: 'show' };
  }),
}));

describe('checkBrowserStore', () => {
  it('checks against the real relay and gateway and keeps its decision in sessionStorage', async () => {
    const { checkBrowserStore } = await import('../src/browser-client');
    const { connectNostrRelay } = await import('../src/relay');
    expect(await checkBrowserStore('a'.repeat(64))).toEqual({ visibility: 'show' });
    const [deps] = calls.deps as StoreCheckDeps[];
    expect(deps?.connect).toBe(connectNostrRelay);
    expect(typeof deps?.gateway.openSession).toBe('function');
    expect(deps?.storage).toBe(window.sessionStorage);
  });
});

describe('createBrowserClient', () => {
  it('passes the QR code the element kept to the client, and none without one (3)', async () => {
    const { createBrowserClient } = await import('../src/browser-client');
    const srcOf = (client: unknown): unknown => {
      const read: unknown = Reflect.get(Object(client), 'src');
      return typeof read === 'function' ? read() : 'no reader';
    };
    expect(srcOf(createBrowserClient('a'.repeat(64), { src: 'abcdefgh' }))).toBe('abcdefgh');
    expect(srcOf(createBrowserClient('a'.repeat(64)))).toBeUndefined();
  });
});
