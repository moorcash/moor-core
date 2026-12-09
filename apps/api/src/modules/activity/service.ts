import type { ActivityItem } from '@moor/shared';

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
}
