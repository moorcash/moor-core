import type { ActivityItem, Transaction } from '@moor/shared';

import { badRequest } from '../../errors';
import type { Page, PageRequest } from '../../pagination';
import type { ActivityRepository } from './repository';

export class ActivityService {
  constructor(private readonly activity: ActivityRepository) {}

  async list(owner: string, page: PageRequest): Promise<Page<ActivityItem>> {
    const result = await this.activity.list(owner, page);
    if (!result) {
      throw badRequest(
        'INVALID_CURSOR',
        'This cursor is not valid. Start again from the first page.',
      );
    }
    return result;
  }

  /** Records the latest entry of the transaction's history. A state can repeat (quoted -> quoted), so the event id uses its position. */
  record(owner: string, transaction: Transaction): Promise<void> {
    const index = transaction.history.length - 1;
    const change = transaction.history[index];
    if (!change) {
      return Promise.reject(new Error('A transaction always has at least one history entry'));
    }
    return this.activity.append(owner, {
      id: `${transaction.id}.${index}`,
      transactionId: transaction.id,
      kind: transaction.kind,
      state: change.state,
      chainId: transaction.chainId,
      assetId: transaction.assetId,
      amount: transaction.amount,
      occurredAt: change.at,
      mock: true,
    });
  }
}
