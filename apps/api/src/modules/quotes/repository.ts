import type { ChainId, FeeQuote, TransactionKind } from '@moor/shared';

export interface GasEstimate {
  gasUnits: bigint;
  /** Price per gas unit in the chain's gas asset base units (wei on EVM). */
  gasPrice: bigint;
}

/**
 * Source of network gas estimates. A real implementation reads fee data from a chain RPC. The estimate is shown to
 * the user, who pays gas themselves (ADR-0006).
 */
export interface GasEstimator {
  estimate(chainId: ChainId, kind: TransactionKind): Promise<GasEstimate>;
}

/**
 * MOCK_NOT_PRIVATE: fixed placeholder figures. Gas use of private transactions depends on circuits and contracts
 * that are not designed yet, so these numbers mean nothing beyond letting the quote flow run.
 */
const MOCK_GAS_UNITS: Record<TransactionKind, bigint> = {
  send: 500_000n,
  swap: 750_000n,
  receive: 0n,
  deposit: 300_000n,
  withdraw: 400_000n,
};
const MOCK_GAS_PRICE_WEI = 1_000_000_000n;

export class MockGasEstimator implements GasEstimator {
  estimate(_chainId: ChainId, kind: TransactionKind): Promise<GasEstimate> {
    return Promise.resolve({ gasUnits: MOCK_GAS_UNITS[kind], gasPrice: MOCK_GAS_PRICE_WEI });
  }
}

/** Issued quotes, kept until they expire so a transaction can be tied to the quote the user saw. */
export interface QuoteRepository {
  save(quote: FeeQuote): Promise<void>;
  get(id: string): Promise<FeeQuote | null>;
}

export class InMemoryQuoteRepository implements QuoteRepository {
  readonly #quotes = new Map<string, FeeQuote>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  save(quote: FeeQuote): Promise<void> {
    this.#evictExpired();
    this.#quotes.set(quote.id, quote);
    return Promise.resolve();
  }

  get(id: string): Promise<FeeQuote | null> {
    return Promise.resolve(this.#quotes.get(id) ?? null);
  }

  #evictExpired(): void {
    const now = this.now().getTime();
    for (const [id, quote] of this.#quotes) {
      if (Date.parse(quote.expiresAt) <= now) this.#quotes.delete(id);
    }
  }
}
