import { randomUUID } from 'node:crypto';

import cors from '@fastify/cors';
import swagger from '@fastify/swagger';
import Fastify, { LogController } from 'fastify';
import type { FastifyInstance } from 'fastify';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
} from 'fastify-type-provider-zod';

import { createMockAuthProvider, registerAuth } from './auth';
import type { AuthProvider } from './auth';
import { systemClock } from './clock';
import type { Clock } from './clock';
import type { ApiConfig } from './config';
import { errorHandler, notFoundHandler } from './errors';
import { loggerOptions } from './logger';
import { activityRoutes } from './modules/activity/routes';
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
import { InMemoryRateLimiter, registerRateLimit } from './rate-limit';
import type { RateLimiter } from './rate-limit';
import { registerSecretGuard } from './secret-guard';
import { createInMemoryRepositories } from './storage';
import type { Repositories } from './storage';

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

export interface BuildAppOptions {
  config: ApiConfig;
  /** Defaults to the MOCK_NOT_PRIVATE in-memory storage. */
  repositories?: Repositories;
  /** Defaults to the MOCK_NOT_PRIVATE header-based provider. */
  auth?: AuthProvider;
  rateLimiter?: RateLimiter;
  /** Time and id source; tests inject a fixed one. */
  clock?: Clock;
}

export async function buildApp({
  config,
  repositories,
  auth,
  rateLimiter,
  clock = systemClock,
}: BuildAppOptions): Promise<FastifyInstance> {
  // Mocks are resolved first so a production build without real storage or auth fails before anything listens.
  const policy = {
    target: config.MOOR_BUILD_TARGET,
    allowMocksInProduction: config.MOOR_ALLOW_MOCKS,
  };
  const storage = repositories ?? createInMemoryRepositories(policy, () => clock.now());
  const authProvider = auth ?? createMockAuthProvider(policy);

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
  });
  app.addHook('onResponse', async (_request, reply) => {
    metrics.record(reply.statusCode);
  });

  await app.register(cors, {
    origin: config.CORS_ORIGINS,
    methods: ['GET', 'POST'],
    allowedHeaders: ['content-type', 'authorization', 'x-request-id'],
    exposedHeaders: ['x-request-id', 'ratelimit-limit', 'ratelimit-remaining', 'ratelimit-reset'],
    maxAge: 600,
  });
  registerRateLimit(
    app,
    rateLimiter ?? new InMemoryRateLimiter(config.RATE_LIMIT_MAX, config.RATE_LIMIT_WINDOW_MS),
  );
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
    activityService,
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
    },
    { prefix: '/v1' },
  );
  app.get('/openapi.json', { schema: { hide: true } }, () => app.swagger());

  if (storage.close) {
    const close = storage.close.bind(storage);
    app.addHook('onClose', async () => {
      await close();
    });
  }

  return app;
}
