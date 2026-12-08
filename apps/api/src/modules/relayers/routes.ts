import { API_ROUTES, apiErrorEnvelopeSchema } from '@moor/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';

import type { RelayerService } from './service';

const { listRelayers } = API_ROUTES;

export function relayerRoutes(service: RelayerService): FastifyPluginAsyncZod {
  return (app) => {
    app.get(
      '/relayers',
      {
        schema: {
          summary: 'List independent relayers (mock directory)',
          description:
            'Relayers are third parties. MOOR does not operate them, pay their gas or take part of their fee.',
          tags: ['relayers'],
          querystring: listRelayers.query,
          response: { 200: listRelayers.response, 400: apiErrorEnvelopeSchema },
        },
      },
      async (request) => ({
        items: await service.list(request.query.chainId),
        moorOperatesRelayers: false as const,
        mock: true,
      }),
    );
    return Promise.resolve();
  };
}
