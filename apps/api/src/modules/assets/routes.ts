import { API_ROUTES, apiErrorEnvelopeSchema } from '@moor/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';

import type { AssetService } from './service';

const { listChains, listAssets } = API_ROUTES;

export function assetRoutes(service: AssetService): FastifyPluginAsyncZod {
  return (app) => {
    app.get(
      '/chains',
      {
        schema: {
          summary: 'List supported chains (mock: local chain only)',
          tags: ['assets'],
          response: { 200: listChains.response },
        },
      },
      async () => ({ mock: true, items: await service.listChains() }),
    );

    app.get(
      '/assets',
      {
        schema: {
          summary: 'List allowlisted assets (mock data)',
          tags: ['assets'],
          querystring: listAssets.query,
          response: { 200: listAssets.response, 400: apiErrorEnvelopeSchema },
        },
      },
      async (request) => ({ mock: true, items: await service.list(request.query.chainId) }),
    );
    return Promise.resolve();
  };
}
