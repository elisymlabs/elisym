import type { JobGate } from './useJobGating';

export function SolFundingHelp({ funding }: { funding: JobGate['solFunding'] }) {
  if (!funding || import.meta.env.VITE_SOL_FUNDING !== 'bitpont') {
    return null;
  }
  return (
    <details className="px-20 pb-12 text-xs text-text-2">
      <summary className="cursor-pointer">Need more SOL for this purchase?</summary>
      <p className="py-8">
        Fund your own wallet first. Bitpont opens in a new tab and may charge a fee. Check the
        receiving address, minimum SOL and gas on the sending network. Return here to review the
        purchase separately.
      </p>
      <div className="flex flex-wrap gap-12">
        {funding === 'swap-or-bridge' && (
          <a
            href="https://www.bitpont.com/swap/usdc/sol/#swap-workspace"
            target="_blank"
            rel="noopener noreferrer"
            className="underline"
          >
            Swap USDC for SOL on Solana
          </a>
        )}
        <a
          href="https://www.bitpont.com/bridge/polygon/usdc/solana/sol/#bridgeTicket"
          target="_blank"
          rel="noopener noreferrer"
          className="underline"
        >
          Bridge Polygon USDC to SOL
        </a>
        <a
          href="https://www.bitpont.com/bridge/base/usdc/solana/sol/#bridgeTicket"
          target="_blank"
          rel="noopener noreferrer"
          className="underline"
        >
          Bridge Base USDC to SOL
        </a>
        <a
          href="https://www.bitpont.com/bridge/evm-56/usdc/solana/sol/#bridgeTicket"
          target="_blank"
          rel="noopener noreferrer"
          className="underline"
        >
          Bridge Binance-Peg USDC from BNB Smart Chain to SOL
        </a>
      </div>
    </details>
  );
}
