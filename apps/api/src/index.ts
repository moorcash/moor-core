export { buildApp } from './app';
export type { BuildAppOptions } from './app';
export { createMockAuthProvider } from './auth';
export type { AuthProvider, Session } from './auth';
export { ConfigError, loadConfig } from './config';
export type { ApiConfig } from './config';
export type { Clock } from './clock';
export { AppError } from './errors';
export type { ErrorBody } from './errors';
export { SIWE_STATEMENT, hashToken } from './modules/auth/service';
export { InMemoryAuthStore } from './modules/auth/store';
export type { AuthStore } from './modules/auth/store';
export { InMemoryRateLimiter } from './rate-limit';
export type { RateLimitDecision, RateLimiter } from './rate-limit';
export { createInMemoryRepositories } from './storage';
export type { Repositories } from './storage';
export {
  PendingMigrationsError,
  assertMigrated,
  connectDatabase,
  createMigrator,
  createPostgresRepositories,
  pendingMigrations,
} from './storage/postgres';
export type { DatabaseHandle, PostgresRepositoriesOptions } from './storage/postgres';
