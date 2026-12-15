/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** RelayerRegistry on Robinhood Chain; empty until it is deployed, and then no relayer is offered. */
  readonly VITE_MOOR_REGISTRY?: string;
  /** The ceremony coordinator's origin (ADR-0040); unset means the ceremony has not opened. */
  readonly VITE_MOOR_CEREMONY_URL?: string;
  // Dev only, written by `pnpm dev:chain`; a production build never reads them.
  readonly VITE_MOOR_LOCAL_RPC?: string;
  readonly VITE_MOOR_LOCAL_CHAIN_ID?: string;
  readonly VITE_MOOR_POOL_LOCAL?: string;
  readonly VITE_MOOR_USDC_LOCAL?: string;
  readonly VITE_MOOR_DAI_LOCAL?: string;
  readonly VITE_MOOR_SWAP_ROUTER_LOCAL?: string;
  readonly VITE_MOOR_WETH_LOCAL?: string;
  readonly VITE_MOOR_REGISTRY_LOCAL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
