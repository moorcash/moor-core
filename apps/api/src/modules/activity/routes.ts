import { API_ROUTES, apiErrorEnvelopeSchema } from '@moor/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';

import { requireSession, sessionOf } from '../../auth';
import type { ActivityService } from './service';

const { listActivity } = API_ROUTES;

export function activityRoutes(service: ActivityService): FastifyPluginAsyncZod {
  return (app) => {
    app.get(
      '/activity',
      {
        onRequest: requireSession,
        schema: {
          summary: "List the caller's transaction events, newest first (mock)",
          tags: ['activity'],
          querystring: listActivity.query,
          response: {
            200: listActivity.response,
            400: apiErrorEnvelopeSchema,
            401: apiErrorEnvelopeSchema,
          },
        },
      },
      async (request) => ({
        ...(await service.list(sessionOf(request).subject, request.query)),
        mock: true,
      }),
    );
    return Promise.resolve();
  };
}
