import { CHAINS } from '@moor/shared';
import type { Relayer } from '@moor/shared';

/**
 * Directory of independent relayers (ADR-0006). MOOR runs no relayer; listing one is not an endorsement, and MOOR
 * neither pays a relayer's gas nor shares in its service fee.
 */
export interface RelayerDirectory {
  list(chainId?: string): Promise<Relayer[]>;
  get(id: string): Promise<Relayer | null>;
}

/** MOCK_NOT_PRIVATE: fictional relayers with unreachable `.invalid` URLs, for exercising quotes and clients. */
export const MOCK_RELAYERS: readonly Relayer[] = [
  {
    id: 'mock-relayer-a',
    name: 'Mock Relayer A',
    url: 'https://relayer-a.example.invalid',
    chainIds: [CHAINS.anvil.id],
    serviceFeeBps: 5,
    operatedByMoor: false,
    mock: true,
  },
  {
    id: 'mock-relayer-b',
    name: 'Mock Relayer B',
    url: 'https://relayer-b.example.invalid',
    chainIds: [CHAINS.anvil.id],
    // Publishes no fee, so it cannot be quoted: a user must see the relayer fee before choosing it (ADR-0006).
    serviceFeeBps: null,
    operatedByMoor: false,
    mock: true,
  },
];

export class InMemoryRelayerDirectory implements RelayerDirectory {
  constructor(private readonly relayers: readonly Relayer[] = MOCK_RELAYERS) {}

  list(chainId?: string): Promise<Relayer[]> {
    return Promise.resolve(
      this.relayers.filter(
        (relayer) => chainId === undefined || relayer.chainIds.includes(chainId),
      ),
    );
  }

  get(id: string): Promise<Relayer | null> {
    return Promise.resolve(this.relayers.find((relayer) => relayer.id === id) ?? null);
  }
}
