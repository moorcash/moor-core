import type { Migration } from 'kysely/migration';

import * as initial from './0001_initial';
import * as auth from './0002_auth';

/**
 * Every migration, in order. Listed explicitly rather than read from disk so the bundled server carries them.
 * Never edit or reorder an applied migration; add a new one.
 */
export const MIGRATIONS: Record<string, Migration> = {
  '0001_initial': initial,
  '0002_auth': auth,
};
