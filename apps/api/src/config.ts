import { buildTargetSchema } from '@moor/shared';
import { z } from 'zod';

const booleanFlag = z
  .enum(['true', 'false'])
  .default('false')
  .transform((value) => value === 'true');

const envSchema = z.object({
  /**
   * Fails closed: an unset target is a production build, so the MOCK_NOT_PRIVATE components refuse to start unless
   * a preview target (or MOOR_ALLOW_MOCKS) is set on purpose.
   */
  MOOR_BUILD_TARGET: buildTargetSchema.default('production'),
  /** Opt-in for running MOCK_NOT_PRIVATE components in a production build. Only the exact string "true" enables it. */
  MOOR_ALLOW_MOCKS: booleanFlag,
  API_HOST: z.string().min(1).default('127.0.0.1'),
  API_PORT: z.coerce.number().int().min(1).max(65_535).default(8787),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /** Comma-separated origins of the web app that may call the API from a browser. */
  CORS_ORIGINS: z
    .string()
    .default('http://localhost:5173')
    .transform((value) =>
      value
        .split(',')
        .map((origin) => origin.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.url()).min(1)),
  /** Requests allowed per client per window. */
  RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(120),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1_000).default(60_000),
  BODY_LIMIT_BYTES: z.coerce.number().int().min(1_024).max(1_048_576).default(65_536),
  /** Set to "true" only behind a reverse proxy that overwrites X-Forwarded-For. */
  TRUST_PROXY: booleanFlag,
});

export type ApiConfig = z.infer<typeof envSchema>;

export class ConfigError extends Error {
  constructor(issues: string[]) {
    super(`Invalid API configuration: ${issues.join('; ')}`);
    this.name = 'ConfigError';
  }
}

/** Validates the environment once at startup and names every bad variable, without printing its value. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`),
    );
  }
  return result.data;
}
