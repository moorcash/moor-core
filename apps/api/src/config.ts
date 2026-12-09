import { buildTargetSchema } from '@moor/shared';
import { z } from 'zod';

const booleanFlag = z
  .enum(['true', 'false'])
  .default('false')
  .transform((value) => value === 'true');

const enabledByDefault = z
  .enum(['true', 'false'])
  .default('true')
  .transform((value) => value === 'true');

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

/** A public https origin, which is all a production web app may be. */
const isPublicHttpsOrigin = (value: string): boolean => {
  const url = new URL(value);
  return url.protocol === 'https:' && !LOCAL_HOSTNAMES.has(url.hostname);
};

const envSchema = z
  .object({
    /**
     * Fails closed: an unset target is a production build, so the MOCK_NOT_PRIVATE components refuse to start unless
     * a preview target (or MOOR_ALLOW_MOCKS) is set on purpose.
     */
    MOOR_BUILD_TARGET: buildTargetSchema.default('production'),
    /** Opt-in for running MOCK_NOT_PRIVATE components in a production build. Only the exact string "true" enables it. */
    MOOR_ALLOW_MOCKS: booleanFlag,
    API_HOST: z.string().min(1).default('127.0.0.1'),
    API_PORT: z.coerce.number().int().min(1).max(65_535).default(8787),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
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
    /** "memory" forgets everything on restart; both drivers hold MOCK_NOT_PRIVATE data in Phase A. */
    STORAGE_DRIVER: z.enum(['memory', 'postgres']).default('memory'),
    /** Postgres connection string. Required for the postgres driver; never logged. */
    DATABASE_URL: z
      .url({ protocol: /^postgres(ql)?$/, error: 'Expected a postgres:// connection string' })
      .optional(),
    DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
    DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(5_000),
    DB_CONNECT_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(5_000),
    /**
     * MOCK_NOT_PRIVATE: also accept `Authorization: MockSession <name>` without any proof. Wallet sign-in stays on.
     * A production build refuses it.
     */
    AUTH_ALLOW_MOCK_SESSIONS: booleanFlag,
    /** EIP-4361 domain: the host (and port) of the web app that asks wallets to sign in. */
    SIWE_DOMAIN: z
      .string()
      .regex(/^[A-Za-z0-9.-]+(:\d{1,5})?$/, 'Expected a host such as app.example.com')
      .default('localhost:5173'),
    /** EIP-4361 URI: the web app origin. Its host must match SIWE_DOMAIN. */
    SIWE_URI: z.url({ protocol: /^https?$/ }).default('http://localhost:5173'),
    /** Comma-separated EIP-155 chain ids a wallet may sign in on. Defaults to the chains of the build target. */
    SIWE_CHAIN_IDS: z
      .string()
      .transform((value) =>
        value
          .split(',')
          .map((id) => id.trim())
          .filter(Boolean)
          .map(Number),
      )
      .pipe(z.array(z.number().int().positive().max(Number.MAX_SAFE_INTEGER)).min(1))
      .optional(),
    /** How long a sign-in challenge may wait for its signature. */
    SIWE_CHALLENGE_TTL_MS: z.coerce.number().int().min(30_000).max(900_000).default(300_000),
    /** Absolute session lifetime, counted from sign-in. */
    SESSION_TTL_MS: z.coerce
      .number()
      .int()
      .min(300_000)
      .max(7 * 86_400_000)
      .default(12 * 3_600_000),
    /** A session ends after this long without a request. */
    SESSION_IDLE_TTL_MS: z.coerce
      .number()
      .int()
      .min(60_000)
      .default(30 * 60_000),
    /**
     * Keep "true". "false" drops the Secure flag and the __Host- cookie prefix, for a plain-http local setup whose
     * browser does not treat localhost as secure; it is refused unless the web app runs on localhost.
     */
    SESSION_COOKIE_SECURE: enabledByDefault,
    /** Sign-in requests allowed per client per window, on top of the general limit. */
    AUTH_RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(10),
    AUTH_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1_000).default(60_000),
  })
  .refine((env) => env.SESSION_IDLE_TTL_MS <= env.SESSION_TTL_MS, {
    message: 'SESSION_IDLE_TTL_MS must not exceed SESSION_TTL_MS',
    path: ['SESSION_IDLE_TTL_MS'],
  })
  .refine(
    (env) => {
      const uri = new URL(env.SIWE_URI);
      return uri.host === env.SIWE_DOMAIN && uri.pathname === '/' && !uri.search && !uri.hash;
    },
    {
      message: 'SIWE_URI must be an origin on the SIWE_DOMAIN host',
      path: ['SIWE_URI'],
    },
  )
  // The localhost defaults suit a preview only. A production build must name its public https web app, or wallets
  // would be asked to sign in to localhost and a plain-http origin would pass the CORS and origin checks.
  .refine((env) => env.MOOR_BUILD_TARGET !== 'production' || isPublicHttpsOrigin(env.SIWE_URI), {
    message: 'A production build needs SIWE_DOMAIN and SIWE_URI for the public https web app',
    path: ['SIWE_URI'],
  })
  .refine(
    (env) => env.MOOR_BUILD_TARGET !== 'production' || env.CORS_ORIGINS.every(isPublicHttpsOrigin),
    {
      message: 'A production build needs CORS_ORIGINS set to public https origins',
      path: ['CORS_ORIGINS'],
    },
  )
  .refine(
    (env) =>
      env.SESSION_COOKIE_SECURE ||
      (env.MOOR_BUILD_TARGET === 'preview' && LOCAL_HOSTNAMES.has(new URL(env.SIWE_URI).hostname)),
    {
      message: 'SESSION_COOKIE_SECURE may be false only in a preview build on localhost',
      path: ['SESSION_COOKIE_SECURE'],
    },
  )
  .refine((env) => env.STORAGE_DRIVER !== 'postgres' || env.DATABASE_URL !== undefined, {
    message: 'DATABASE_URL is required when STORAGE_DRIVER is postgres',
    path: ['DATABASE_URL'],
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
