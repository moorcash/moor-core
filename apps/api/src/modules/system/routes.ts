import { API_ROUTES } from '@moor/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';

import type { Repositories } from '../../storage';
import type { RequestMetrics } from './metrics';

const { health, ready } = API_ROUTES;

export function systemRoutes(
  repositories: Repositories,
  metrics: RequestMetrics,
): FastifyPluginAsyncZod {
  return (app) => {
    app.get(
      '/health',
      {
        schema: {
          summary: 'Liveness probe',
          tags: ['system'],
          response: { 200: health.response },
        },
      },
      () => ({ status: 'ok' as const, mock: true }),
    );

    app.get(
      '/ready',
      {
        schema: {
          summary: 'Readiness probe',
          tags: ['system'],
          response: { 200: ready.response, 503: ready.response },
        },
      },
      async (request, reply) => {
        const storage = await repositories.ping().catch((error: unknown) => {
          request.log.error({ err: error }, 'Storage readiness check failed');
          return false;
        });
        return reply
          .status(storage ? 200 : 503)
          .send({ status: storage ? 'ready' : 'not_ready', checks: { storage } });
      },
    );

    app.get(
      '/metrics',
      { schema: { summary: 'Prometheus metrics (placeholder)', tags: ['system'] } },
      (_request, reply) =>
        reply.type('text/plain; version=0.0.4; charset=utf-8').send(metrics.render()),
    );
    return Promise.resolve();
  };
}
