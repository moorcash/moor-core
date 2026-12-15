/**
 * Uniswap's quoters on Robinhood Chain (developers.uniswap.org; checked on chain 2026-12-16: QuoterV2 and SwapRouter02
 * share the v3 factory, Router02's factory is the v2 factory SwapRouter02 names, V4Quoter's poolManager is the v4
 * PoolManager the SwapAdapter uses).
 */
export const ROBINHOOD_UNISWAP = {
  quoter: '0x33e885ed0ec9bf04ecfb19341582aadcb4c8a9e7',
  v2Router: '0x89e5db8b5aa49aa85ac63f691524311aeb649eba',
  v4Quoter: '0x8dc178efb8111bb0973dd9d722ebeff267c98f94',
  weth: '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73',
  // Universal Router and Permit2 as Uniswap lists them; Pons V2's factory and graduated-pool hook as Bitquery lists
  // them. Checked on chain 2026-12-16: a Pons token's launchFactory() is this factory, a curve buy and sell and a
  // graduated pool's swap through this router ran on a fork (packages/contracts test/fork).
  universalRouter: '0x8876789976decbfcbbbe364623c63652db8c0904',
  permit2: '0x000000000022D473030F116dDEE9F6B43aC78BA3',
  pons: {
    factory: '0x7ed598bcef8bd9edd8c97a195c6d13f40801ec7e',
    hook: '0xe5e702641ea86f4ae6cc3cdaed2b886f976be044',
  },
} as const;
