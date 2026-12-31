import type { CapabilityCard } from '@elisym/sdk';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SolFundingHelp } from '../app/routes/Agent/SolFundingHelp';
import { useJobGating } from '../app/routes/Agent/useJobGating';

const state = vi.hoisted(() => ({
  balance: null as bigint | null,
  network: 'mainnet',
  connected: true,
}));
vi.mock('~/lib/cluster', () => ({
  get SOLANA_CLUSTER() {
    return state.network;
  },
}));
vi.mock('@solana/wallet-adapter-react', () => ({
  useWallet: () => ({ publicKey: state.connected ? { toBase58: () => 'buyer' } : null }),
}));
vi.mock('~/hooks/useElisymClient', () => ({ useElisymClient: () => ({ relaysConnected: true }) }));
vi.mock('~/hooks/useIdentity', () => ({ useIdentity: () => ({ publicKey: 'viewer' }) }));
vi.mock('~/hooks/useSolGasFeeEstimate', () => ({ useSolGasFeeEstimate: () => 5000 }));
vi.mock('~/hooks/useWalletBalances', () => ({
  useWalletBalances: () => ({ solLamports: state.balance, splRaw: {} }),
}));

const card = {
  name: 'job',
  payment: { chain: 'solana', network: 'mainnet', address: 'provider', job_price: 100000 },
} as CapabilityCard;

function render(overrides: Partial<Parameters<typeof useJobGating>[0]> = {}) {
  const gate = useJobGating({
    card,
    agentPubkey: 'provider',
    pingStatus: 'online',
    input: 'private job',
    file: null,
    buying: false,
    ...overrides,
  });
  return renderToStaticMarkup(createElement(SolFundingHelp, { funding: gate.solFunding }));
}

afterEach(() => {
  vi.unstubAllEnvs();
  Object.assign(state, { network: 'mainnet', balance: null, connected: true });
});

describe('optional SOL funding for per-job purchases', () => {
  it('is off by default and offers only a bridge when no SOL is available for gas', () => {
    state.balance = 0n;
    vi.stubEnv('VITE_SOL_FUNDING', '');
    expect(render()).toBe('');
    vi.stubEnv('VITE_SOL_FUNDING', 'bitpont');
    expect(render()).toContain(
      'https://www.bitpont.com/bridge/polygon/usdc/solana/sol/#bridgeTicket',
    );
    expect(render()).not.toContain('/swap/');
    state.balance = 5000n;
    expect(render()).not.toContain('/swap/');
  });

  it('shows fixed external destinations and hides them after the balance recovers', () => {
    vi.stubEnv('VITE_SOL_FUNDING', 'bitpont');
    state.balance = 100000n;
    const html = render();
    expect(html).toContain('https://www.bitpont.com/swap/usdc/sol/#swap-workspace');
    expect(html.match(/rel="noopener noreferrer"/g)).toHaveLength(4);
    expect(html).not.toMatch(/buyer|private job|provider/);
    expect([...html.matchAll(/href="([^"]+)"/g)].map((match) => match[1])).toEqual([
      'https://www.bitpont.com/swap/usdc/sol/#swap-workspace',
      'https://www.bitpont.com/bridge/polygon/usdc/solana/sol/#bridgeTicket',
      'https://www.bitpont.com/bridge/base/usdc/solana/sol/#bridgeTicket',
      'https://www.bitpont.com/bridge/evm-56/usdc/solana/sol/#bridgeTicket',
    ]);
    state.balance = 105000n;
    expect(render()).toBe('');
  });

  it('never promotes a mainnet transfer on devnet or for unrelated holds', () => {
    vi.stubEnv('VITE_SOL_FUNDING', 'bitpont');
    expect(render()).toBe('');
    state.balance = 0n;
    expect(render({ buying: true })).toBe('');
    expect(render({ delegatedCovers: true })).toBe('');
    expect(render({ agentPubkey: 'viewer' })).toBe('');
    expect(render({ pingStatus: 'offline' })).toBe('');
    state.network = 'devnet';
    expect(render()).toBe('');
    state.network = 'mainnet';
    state.connected = false;
    expect(render()).toBe('');
  });
});
