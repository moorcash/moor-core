import type { ChainId, Relayer } from '@moor/shared';

import { badRequest } from '../../errors';
import type { RelayerDirectory } from './repository';

export interface QuotableRelayer extends Relayer {
  serviceFeeBps: number;
}

export class RelayerService {
  constructor(private readonly directory: RelayerDirectory) {}

  list(chainId?: string): Promise<Relayer[]> {
    return this.directory.list(chainId);
  }

  /** A relayer the user can be quoted for: listed, serving the chain, and with a published fee. */
  async requireQuotable(id: string, chainId: ChainId): Promise<QuotableRelayer> {
    const relayer = await this.directory.get(id);
    if (!relayer) {
      throw badRequest('UNKNOWN_RELAYER', 'This relayer is not in the directory.');
    }
    if (!relayer.chainIds.includes(chainId)) {
      throw badRequest('RELAYER_CHAIN_UNSUPPORTED', 'This relayer does not serve this chain.');
    }
    const { serviceFeeBps } = relayer;
    if (serviceFeeBps === null) {
      throw badRequest(
        'RELAYER_FEE_UNPUBLISHED',
        'This relayer publishes no service fee, so it cannot be quoted.',
      );
    }
    return { ...relayer, serviceFeeBps };
  }
}
