/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** RelayerRegistry on Robinhood Chain; empty until it is deployed, and then no relayer is offered. */
  readonly VITE_MOOR_REGISTRY?: string;
  /** The ceremony coordinator's origin (ADR-0040); unset means the ceremony has not opened. */
  readonly VITE_MOOR_CEREMONY_URL?: string;
  /** The Robinhood Chain pool and its deployment block (ADR-0042); both unset until it is deployed. */
  readonly VITE_MOOR_POOL_ROBINHOOD?: string;
  readonly VITE_MOOR_POOL_ROBINHOOD_BLOCK?: string;
  /** https origin and path serving joinsplit.wasm and the ceremony's final joinsplit.zkey. */
  readonly VITE_MOOR_PROVING_URL?: string;
  // Dev only, written by `pnpm dev:chain`; a production build never reads them.
  readonly VITE_MOOR_LOCAL_RPC?: string;
  readonly VITE_MOOR_LOCAL_CHAIN_ID?: string;
  readonly VITE_MOOR_POOL_LOCAL?: string;
  readonly VITE_MOOR_USDC_LOCAL?: string;
  readonly VITE_MOOR_DAI_LOCAL?: string;
  readonly VITE_MOOR_SWAP_ROUTER_LOCAL?: string;
  readonly VITE_MOOR_QUOTER_LOCAL?: string;
  readonly VITE_MOOR_LOCAL_FROM_BLOCK?: string;
  readonly VITE_MOOR_V2_ROUTER_LOCAL?: string;
  readonly VITE_MOOR_V4_QUOTER_LOCAL?: string;
  readonly VITE_MOOR_WETH_LOCAL?: string;
  readonly VITE_MOOR_REGISTRY_LOCAL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
