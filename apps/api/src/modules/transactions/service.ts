import { canTransition, initialState } from '@moor/shared';
import type {
  AssetId,
  ChainId,
  FeeQuote,
  LifecycleState,
  Transaction,
  TransactionKind,
} from '@moor/shared';

import type { Clock } from '../../clock';
import { AppError, badRequest, conflict, notFound } from '../../errors';
import type { Page } from '../../pagination';
import type { ActivityService } from '../activity/service';
import type { AssetService } from '../assets/service';
import type { QuoteService } from '../quotes/service';
import type { TransactionFilter, TransactionRepository } from './repository';

export interface CreateDraftInput {
  kind: Exclude<TransactionKind, 'receive'>;
  chainId: ChainId;
  assetId: AssetId;
  amount: string;
  toAssetId: AssetId | null;
}

export interface TransitionInput {
  to: LifecycleState;
  quoteId?: string | undefined;
}

/**
 * Drafts and state changes of Phase A mock transactions, following the shared lifecycle. No proof is built,
 * nothing is submitted to a chain and no fee is collected.
 */
export class TransactionService {
  constructor(
    private readonly transactions: TransactionRepository,
    private readonly assets: AssetService,
    private readonly quotes: QuoteService,
    private readonly activity: ActivityService,
    private readonly clock: Clock,
  ) {}

  async createDraft(owner: string, input: CreateDraftInput): Promise<Transaction> {
    await this.assets.require(input.chainId, input.assetId);
    if (input.toAssetId !== null) {
      await this.assets.require(input.chainId, input.toAssetId);
      if (input.toAssetId === input.assetId) {
        throw badRequest('SAME_ASSET', 'A swap needs two different assets.');
      }
    }
    const at = this.clock.now().toISOString();
    const state = initialState(input.kind);
    const transaction: Transaction = {
      id: this.clock.newId(),
      kind: input.kind,
      state,
      chainId: input.chainId,
      assetId: input.assetId,
      amount: input.amount,
      toAssetId: input.toAssetId,
      quoteId: null,
      history: [{ state, at }],
      createdAt: at,
      updatedAt: at,
      mock: true,
    };
    await this.transactions.create(owner, transaction);
    await this.activity.record(owner, transaction);
    return transaction;
  }

  async get(owner: string, id: string): Promise<Transaction> {
    const transaction = await this.transactions.get(owner, id);
    if (!transaction) {
      throw notFound('NOT_FOUND', 'No transaction with this id.');
    }
    return transaction;
  }

  async list(owner: string, filter: TransactionFilter): Promise<Page<Transaction>> {
    const page = await this.transactions.list(owner, filter);
    if (!page) {
      throw badRequest(
        'INVALID_CURSOR',
        'This cursor is not valid. Start again from the first page.',
      );
    }
    return page;
  }

  async transition(owner: string, id: string, input: TransitionInput): Promise<Transaction> {
    const current = await this.get(owner, id);
    if (!canTransition(current.kind, current.state, input.to)) {
      throw conflict(
        'INVALID_TRANSITION',
        `A ${current.kind} transaction cannot move from ${current.state} to ${input.to}.`,
      );
    }
    const quoteId = await this.#quoteFor(current, input);
    const at = this.clock.now().toISOString();
    const next: Transaction = {
      ...current,
      state: input.to,
      quoteId,
      history: [...current.history, { state: input.to, at }],
      updatedAt: at,
    };
    if (!(await this.transactions.replace(owner, current, next))) {
      throw conflict(
        'TRANSITION_CONFLICT',
        'The transaction changed while this request ran. Fetch it and try again.',
      );
    }
    await this.activity.record(owner, next);
    return next;
  }

  /** Moving to "quoted" binds the transaction to a live quote that matches it exactly. */
  async #quoteFor(current: Transaction, input: TransitionInput): Promise<string | null> {
    if (input.to !== 'quoted') {
      if (input.quoteId !== undefined) {
        throw badRequest(
          'QUOTE_NOT_EXPECTED',
          'A quote id is only accepted when moving to quoted.',
        );
      }
      return current.quoteId;
    }
    if (input.quoteId === undefined) {
      throw badRequest(
        'QUOTE_REQUIRED',
        'Moving to quoted needs the id of the quote the user accepted.',
      );
    }
    const quote = await this.quotes.get(input.quoteId);
    if (!quote) {
      throw notFound('QUOTE_NOT_FOUND', 'No quote with this id. Request a new quote.');
    }
    if (Date.parse(quote.expiresAt) <= this.clock.now().getTime()) {
      throw new AppError(409, 'QUOTE_EXPIRED', 'This quote has expired. Request a new quote.');
    }
    if (!matches(quote, current)) {
      throw badRequest('QUOTE_MISMATCH', 'This quote is for a different transaction.');
    }
    return quote.id;
  }
}

function matches(quote: FeeQuote, transaction: Transaction): boolean {
  return (
    quote.kind === transaction.kind &&
    quote.chainId === transaction.chainId &&
    quote.assetId === transaction.assetId &&
    quote.amount === transaction.amount &&
    quote.toAssetId === transaction.toAssetId
  );
}
