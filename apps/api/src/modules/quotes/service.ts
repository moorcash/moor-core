import { BPS_DENOMINATOR, divRound, protocolFeeCharge, toAmount } from '@moor/shared';
import type { Asset, ChainId, FeeQuote, RelayerServiceFeeCharge } from '@moor/shared';

import type { Clock } from '../../clock';
import type { AssetService } from '../assets/service';
import type { QuotableRelayer, RelayerService } from '../relayers/service';
import type { GasEstimator, QuoteRepository } from './repository';

/** How long a quote may back a transaction before the user must refresh it. */
export const QUOTE_TTL_MS = 60_000;

export interface SendQuoteInput {
  chainId: ChainId;
  assetId: Asset['id'];
  amount: string;
  relayerId: string | null;
}

export interface SwapQuoteInput {
  chainId: ChainId;
  fromAssetId: Asset['id'];
  toAssetId: Asset['id'];
  amount: string;
  relayerId: string | null;
}

/**
 * Builds preview quotes. Network gas, the relayer service fee and the MOOR protocol fee are returned as three
 * separate charges and never summed (ADR-0006). Nothing here settles or collects anything: the protocol fee carries
 * its collection status from @moor/shared (ADR-0011 for Private Send).
 */
export class QuoteService {
  constructor(
    private readonly assets: AssetService,
    private readonly relayers: RelayerService,
    private readonly gas: GasEstimator,
    private readonly quotes: QuoteRepository,
    private readonly clock: Clock,
  ) {}

  async send(input: SendQuoteInput): Promise<FeeQuote> {
    const asset = await this.assets.require(input.chainId, input.assetId);
    return this.#quote('send', input.chainId, asset, null, BigInt(input.amount), input.relayerId);
  }

  async swap(input: SwapQuoteInput): Promise<FeeQuote> {
    const asset = await this.assets.require(input.chainId, input.fromAssetId);
    const toAsset = await this.assets.require(input.chainId, input.toAssetId);
    return this.#quote(
      'swap',
      input.chainId,
      asset,
      toAsset,
      BigInt(input.amount),
      input.relayerId,
    );
  }

  get(id: string): Promise<FeeQuote | null> {
    return this.quotes.get(id);
  }

  async #quote(
    kind: 'send' | 'swap',
    chainId: ChainId,
    asset: Asset,
    toAsset: Asset | null,
    amount: bigint,
    relayerId: string | null,
  ): Promise<FeeQuote> {
    const native = await this.assets.requireNative(chainId);
    const relayer = relayerId ? await this.relayers.requireQuotable(relayerId, chainId) : null;
    const gas = await this.gas.estimate(chainId, kind);
    const now = this.clock.now();

    const quote: FeeQuote = {
      id: this.clock.newId(),
      kind,
      chainId,
      assetId: asset.id,
      amount: toAmount(amount),
      toAssetId: toAsset?.id ?? null,
      networkGas: {
        kind: 'networkGas',
        assetId: native.id,
        amount: toAmount(gas.gasUnits * gas.gasPrice),
        gasUnits: toAmount(gas.gasUnits),
        gasPrice: toAmount(gas.gasPrice),
        estimate: true,
        paidBy: 'user',
        sponsoredByMoor: false,
      },
      relayerServiceFee: relayer && relayerFee(relayer, asset, amount),
      protocolFee: protocolFeeCharge(kind, asset.id, amount),
      expiresAt: new Date(now.getTime() + QUOTE_TTL_MS).toISOString(),
      mock: true,
    };
    await this.quotes.save(quote);
    return quote;
  }
}

/** The relayer's own published rate, shown as an estimate. MOOR receives none of it. */
function relayerFee(
  relayer: QuotableRelayer,
  asset: Asset,
  amount: bigint,
): RelayerServiceFeeCharge {
  return {
    kind: 'relayerServiceFee',
    relayerId: relayer.id,
    assetId: asset.id,
    amount: toAmount(divRound(amount * BigInt(relayer.serviceFeeBps), BPS_DENOMINATOR, 'ceil')),
    paidTo: 'independentRelayer',
    moorRevenue: false,
    payment: 'not-available',
  };
}
