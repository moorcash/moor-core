import { randomUUID } from 'node:crypto';

import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import swagger from '@fastify/swagger';
import Fastify, { LogController } from 'fastify';
import type { FastifyInstance } from 'fastify';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
} from 'fastify-type-provider-zod';

import { CHAINS } from '@moor/shared';
import type { MockPolicy } from '@moor/shared';

import { createMockAuthProvider, firstOf, registerAuth } from './auth';
import type { AuthProvider } from './auth';
import { systemClock } from './clock';
import type { Clock } from './clock';
import type { ApiConfig } from './config';
import { declareSharedErrors, errorHandler, notFoundHandler } from './errors';
import { loggerOptions } from './logger';
import { activityRoutes } from './modules/activity/routes';
import { cookieSessionProvider, sessionCookie } from './modules/auth/cookie';
import { registerOriginCheck } from './modules/auth/csrf';
import { authRoutes } from './modules/auth/routes';
import { AuthService } from './modules/auth/service';
import { ActivityService } from './modules/activity/service';
import { assetRoutes } from './modules/assets/routes';
import { AssetService } from './modules/assets/service';
import { quoteRoutes } from './modules/quotes/routes';
import { QuoteService } from './modules/quotes/service';
import { relayerRoutes } from './modules/relayers/routes';
import { RelayerService } from './modules/relayers/service';
import { RequestMetrics } from './modules/system/metrics';
import { systemRoutes } from './modules/system/routes';
import { transactionRoutes } from './modules/transactions/routes';
import { TransactionService } from './modules/transactions/service';
import { InMemoryRateLimiter, rateLimitHook, registerRateLimit } from './rate-limit';
import type { RateLimiter } from './rate-limit';
import { registerSecretGuard } from './secret-guard';
import { createRepositories } from './storage';
import type { Repositories } from './storage';

/**
 * Storage the app creates itself, closed with the app (SIGTERM, SIGINT or app.close()) so the database pool drains
 * after in-flight requests finish. Injected repositories belong to the caller, who closes them.
 */
async function ownedStorage(
  app: FastifyInstance,
  config: ApiConfig,
  policy: MockPolicy,
  clock: Clock,
): Promise<Repositories> {
  const storage = await createRepositories(
    config,
    policy,
    () => clock.now(),
    (error) => {
      app.log.warn({ err: error }, 'Database connection failed');
    },
  );
  if (storage.close) {
    app.addHook('onClose', async () => {
      await storage.close?.();
    });
  }
  return storage;
}

/** Chains a wallet may sign in on when SIWE_CHAIN_IDS is unset: local chains in preview, mainnets in production. */
function defaultSignInChains(config: ApiConfig): number[] {
  const environment = config.MOOR_BUILD_TARGET === 'production' ? 'mainnet' : 'local';
  return Object.values(CHAINS)
    .filter((chain) => chain.environment === environment)
    .map((chain) => chain.evmChainId);
}

/** Expired challenges and sessions are deleted in the background, so the tables only hold live sign-ins. */
const AUTH_CLEANUP_INTERVAL_MS = 10 * 60_000;

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

export interface BuildAppOptions {
  config: ApiConfig;
  /** Defaults to the storage selected by STORAGE_DRIVER, which the app then owns and closes. */
  repositories?: Repositories;
  /**
   * Replaces how requests are authenticated. Defaults to the wallet sign-in session cookie, plus the
   * MOCK_NOT_PRIVATE header provider when AUTH_ALLOW_MOCK_SESSIONS is set.
   */
  auth?: AuthProvider;
  rateLimiter?: RateLimiter;
  /** Limit for the public sign-in routes, on top of the general one. */
  signInRateLimiter?: RateLimiter;
  /** Time and id source; tests inject a fixed one. */
  clock?: Clock;
}

export async function buildApp({
  config,
  repositories,
  auth,
  rateLimiter,
  signInRateLimiter,
  clock = systemClock,
}: BuildAppOptions): Promise<FastifyInstance> {
  // Mocks are resolved first so a production build without real storage or auth fails before anything listens.
  const policy: MockPolicy = {
    target: config.MOOR_BUILD_TARGET,
    allowMocksInProduction: config.MOOR_ALLOW_MOCKS,
  };
  const mockAuth =
    auth === undefined && config.AUTH_ALLOW_MOCK_SESSIONS ? createMockAuthProvider(policy) : null;

  const app = Fastify({
    logger: loggerOptions(config),
    bodyLimit: config.BODY_LIMIT_BYTES,
    trustProxy: config.TRUST_PROXY,
    logController: new LogController({ requestIdLogLabel: 'requestId' }),
    // Accept a caller's request id only if it is short and plain, so it cannot inject into logs.
    requestIdHeader: false,
    genReqId: (request) => {
      const incoming = request.headers['x-request-id'];
      return typeof incoming === 'string' && REQUEST_ID_PATTERN.test(incoming)
        ? incoming
        : randomUUID();
    },
  });

  const storage = repositories ?? (await ownedStorage(app, config, policy, clock));
  try {
    await configureApp(app, storage, {
      config,
      auth,
      mockAuth,
      rateLimiter,
      signInRateLimiter,
      clock,
    });
  } catch (error) {
    // The caller never gets an app to close, so storage opened here would otherwise keep its pool open.
    if (repositories === undefined) await storage.close?.();
    throw error;
  }
  return app;
}

interface RegisterOptions {
  config: ApiConfig;
  auth: AuthProvider | undefined;
  mockAuth: AuthProvider | null;
  rateLimiter: RateLimiter | undefined;
  signInRateLimiter: RateLimiter | undefined;
  clock: Clock;
}

async function configureApp(
  app: FastifyInstance,
  storage: Repositories,
  { config, auth, mockAuth, rateLimiter, signInRateLimiter, clock }: RegisterOptions,
): Promise<void> {
  const cookieSettings = sessionCookie({
    secure: config.SESSION_COOKIE_SECURE,
    ttlMs: config.SESSION_TTL_MS,
  });
  const authService = new AuthService(
    storage.auth,
    {
      domain: config.SIWE_DOMAIN,
      uri: config.SIWE_URI,
      chainIds: config.SIWE_CHAIN_IDS ?? defaultSignInChains(config),
      challengeTtlMs: config.SIWE_CHALLENGE_TTL_MS,
      sessionTtlMs: config.SESSION_TTL_MS,
      sessionIdleTtlMs: config.SESSION_IDLE_TTL_MS,
    },
    clock,
  );
  const walletSessions = cookieSessionProvider(authService, cookieSettings);
  const authProvider = auth ?? (mockAuth ? firstOf([walletSessions, mockAuth]) : walletSessions);

  // JSON bodies only. Fastify also parses text/plain by default, which is a body a cross-site HTML form can send.
  app.removeContentTypeParser('text/plain');

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.setErrorHandler(errorHandler);
  app.setNotFoundHandler(notFoundHandler);

  const metrics = new RequestMetrics();
  app.addHook('onSend', async (request, reply) => {
    void reply.header('x-request-id', request.id);
    // JSON-only API: nothing it returns should ever render, frame, load resources or leak a referrer.
    void reply.header('x-content-type-options', 'nosniff');
    void reply.header('cache-control', 'no-store');
    void reply.header('content-security-policy', "default-src 'none'; frame-ancestors 'none'");
    void reply.header('x-frame-options', 'DENY');
    void reply.header('referrer-policy', 'no-referrer');
    void reply.header('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    // Production config only accepts https web origins, so the API is served over https there too.
    if (config.MOOR_BUILD_TARGET === 'production') {
      void reply.header('strict-transport-security', 'max-age=31536000; includeSubDomains');
    }
  });
  app.addHook('onResponse', async (_request, reply) => {
    metrics.record(reply.statusCode);
  });

  await app.register(cookie);
  await app.register(cors, {
    origin: config.CORS_ORIGINS,
    // The session cookie must reach the API from the web app; the origin list stays explicit, never "*".
    credentials: true,
    methods: ['GET', 'POST'],
    allowedHeaders: ['content-type', 'authorization', 'x-request-id'],
    exposedHeaders: ['x-request-id', 'ratelimit-limit', 'ratelimit-remaining', 'ratelimit-reset'],
    maxAge: 600,
  });
  registerRateLimit(
    app,
    rateLimiter ?? new InMemoryRateLimiter(config.RATE_LIMIT_MAX, config.RATE_LIMIT_WINDOW_MS),
  );
  registerOriginCheck(app, config.CORS_ORIGINS, cookieSettings.name);
  registerAuth(app, authProvider);
  registerSecretGuard(app);

  await app.register(swagger, {
    openapi: {
      info: {
        title: 'MOOR API',
        version: '0.0.0',
        description: 'Phase A preview. Mock data only; no privacy guarantees.',
      },
    },
    transform: jsonSchemaTransform,
  });
  app.addHook('onRoute', declareSharedErrors);

  const assetService = new AssetService(storage.assets);
  const relayerService = new RelayerService(storage.relayers);
  const activityService = new ActivityService(storage.activity);
  const quoteService = new QuoteService(
    assetService,
    relayerService,
    storage.gas,
    storage.quotes,
    clock,
  );
  const transactionService = new TransactionService(
    storage.transactions,
    assetService,
    quoteService,
    clock,
  );

  await app.register(systemRoutes(storage, metrics));
  await app.register(
    async (v1) => {
      await v1.register(assetRoutes(assetService));
      await v1.register(relayerRoutes(relayerService));
      await v1.register(quoteRoutes(quoteService));
      await v1.register(transactionRoutes(transactionService));
      await v1.register(activityRoutes(activityService));
      await v1.register(
        authRoutes(
          authService,
          cookieSettings,
          rateLimitHook(
            signInRateLimiter ??
              new InMemoryRateLimiter(config.AUTH_RATE_LIMIT_MAX, config.AUTH_RATE_LIMIT_WINDOW_MS),
          ),
        ),
      );
    },
    { prefix: '/v1' },
  );
  app.get('/openapi.json', { schema: { hide: true } }, () => app.swagger());

  const cleanup = setInterval(() => {
    authService.prune().catch((error: unknown) => {
      app.log.warn({ err: error }, 'Sign-in cleanup failed');
    });
  }, AUTH_CLEANUP_INTERVAL_MS);
  cleanup.unref();
  app.addHook('onClose', (_instance, done) => {
    clearInterval(cleanup);
    done();
  });
}
