import NetworkBase from '@web3icons/react/icons/networks/NetworkBase';
import NetworkRobinhood from '@web3icons/react/icons/networks/NetworkRobinhood';
import WalletMetamask from '@web3icons/react/icons/wallets/WalletMetamask';
import type { ChainId, Symbol } from '../lib/market';

// Token and chain logos are CoinMarketCap's images, stored in /public/logos so the app never calls CoinMarketCap at runtime.
// Base and Robinhood Chain have no coin on CoinMarketCap, so they use the web3icons network marks.
const TOKEN_FILE: Record<Symbol, string> = {
  ETH: 'eth',
  BNB: 'bnb',
  USDC: 'usdc',
  USDT: 'usdt',
  DAI: 'dai',
  WBTC: 'wbtc',
  USDG: 'usdg',
};

const CHAIN_FILE: Partial<Record<ChainId, string>> = {
  ethereum: 'eth',
  arbitrum: 'arb',
  optimism: 'op',
  bnb: 'bnb',
};

function Img({ file, size }: { file: string; size: number }) {
  return (
    <img
      className="logo logo--round"
      src={`/logos/${file}.png`}
      width={size}
      height={size}
      alt=""
      decoding="async"
    />
  );
}

export function TokenIcon({ symbol, size = 28 }: { symbol: Symbol; size?: number }) {
  return <Img file={TOKEN_FILE[symbol]} size={size} />;
}

export function ChainMark({ id, size = 20 }: { id: ChainId; size?: number }) {
  const file = CHAIN_FILE[id];
  if (file) return <Img file={file} size={size} />;
  if (id === 'local') return <LocalMark size={size} />;
  const Mark = id === 'base' ? NetworkBase : NetworkRobinhood;
  return <Mark size={size} variant="background" className="logo logo--round" aria-hidden />;
}

/** The dev-only local test chain: a plain ring with a dot, nothing that passes for a real network's logo. */
function LocalMark({ size }: { size: number }) {
  return (
    <svg
      className="logo logo--round"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="12" fill="#7d8580" />
      <circle
        cx="12"
        cy="12"
        r="6.5"
        fill="none"
        stroke="#fff"
        strokeWidth="1.8"
        strokeDasharray="2.6 2.4"
      />
      <circle cx="12" cy="12" r="2" fill="#fff" />
    </svg>
  );
}

export function MetaMaskMark({ size = 24 }: { size?: number }) {
  return <WalletMetamask size={size} variant="branded" className="logo" aria-hidden />;
}
