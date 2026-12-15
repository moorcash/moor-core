import { useEffect, useState } from 'react';

import type { ChainId } from './market';
import { NETWORKS, rpc } from './onchain';

/**
 * Chainalysis Sanctions Oracle per chain (ADR-0036, ADR-0037): the app refuses a deposit from a wallet it lists and a
 * withdrawal to an address it lists. The Pool refuses the same deposits itself, failing open; the withdrawal check is
 * the app's alone, so the contracts never hold funds because of the oracle.
 * Addresses checked with eth_getCode on 2026-12-15; Robinhood Chain and the local test chain have no oracle, so nothing
 * is checked there.
 */
const ORACLES: Partial<Record<ChainId, string>> = {
  ethereum: '0x40C57923924B5c5c5455c48D93317139ADDaC8fb',
  arbitrum: '0x40C57923924B5c5c5455c48D93317139ADDaC8fb',
  optimism: '0x40C57923924B5c5c5455c48D93317139ADDaC8fb',
  bnb: '0x40C57923924B5c5c5455c48D93317139ADDaC8fb',
  base: '0x3A91A31cB3dC49b4db9Ce721F50a9D076c8D739B',
};

/** isSanctioned(address) */
const IS_SANCTIONED = '0xdf592f7d';

/**
 * 'none': this chain has no oracle, nothing is checked. 'checking': the call is out. 'clear' and 'listed': the
 * oracle's answer. 'failed': the call did not answer, so the app does not go ahead.
 */
export type SanctionsStatus = 'none' | 'checking' | 'clear' | 'listed' | 'failed';

export const hasSanctionsOracle = (chain: ChainId) => ORACLES[chain] !== undefined;

const cache = new Map<string, Promise<boolean>>();

/** Asks the chain's oracle about one address; the answer is cached for the visit. Rejects when the RPC fails. */
export function isSanctioned(chain: ChainId, address: string, rpcUrl?: string): Promise<boolean> {
  const oracle = ORACLES[chain];
  if (!oracle) return Promise.resolve(false);
  const key = `${chain}:${address.toLowerCase()}`;
  let answer = cache.get(key);
  if (!answer) {
    const data = IS_SANCTIONED + address.slice(2).toLowerCase().padStart(64, '0');
    answer = rpc(rpcUrl || NETWORKS[chain].rpc, 'eth_call', [{ to: oracle, data }, 'latest']).then(
      (word) => {
        if (!/^0x[0-9a-fA-F]{64}$/.test(word)) throw new Error('Malformed oracle answer');
        return BigInt(word) !== 0n;
      },
    );
    // A failed call is not remembered, so the next render can try again.
    answer.catch(() => cache.delete(key));
    cache.set(key, answer);
  }
  return answer;
}

/** The sanctions status of `address` on `chain`; '' (no address yet) reads as 'none'. */
export function useSanctions(chain: ChainId, address: string, rpcUrl?: string): SanctionsStatus {
  const valid = /^0x[0-9a-fA-F]{40}$/.test(address);
  const checked = valid && hasSanctionsOracle(chain);
  const [status, setStatus] = useState<{ key: string; value: SanctionsStatus }>({
    key: '',
    value: 'none',
  });
  const key = `${chain}:${address.toLowerCase()}:${rpcUrl ?? ''}`;

  useEffect(() => {
    if (!checked) return;
    let live = true;
    isSanctioned(chain, address, rpcUrl).then(
      (listed) => live && setStatus({ key, value: listed ? 'listed' : 'clear' }),
      () => live && setStatus({ key, value: 'failed' }),
    );
    return () => {
      live = false;
    };
  }, [checked, chain, address, rpcUrl, key]);

  if (!checked) return 'none';
  return status.key === key ? status.value : 'checking';
}

/** The button label that stops an action for a sanctions answer, or null when the action may go ahead. */
export function sanctionsBlock(
  status: SanctionsStatus,
  who: 'wallet' | 'destination',
): string | null {
  switch (status) {
    case 'listed':
      return who === 'wallet'
        ? 'This wallet is on a sanctions list'
        : 'This address is on a sanctions list';
    case 'checking':
      return who === 'wallet' ? 'Checking this wallet…' : 'Checking the address…';
    case 'failed':
      return "Couldn't check the sanctions list. Try again";
    default:
      return null;
  }
}
