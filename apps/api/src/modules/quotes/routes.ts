import { API_ROUTES, apiErrorEnvelopeSchema } from '@moor/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';

import type { QuoteService } from './service';

const { quoteSend, quoteSwap } = API_ROUTES;

export function quoteRoutes(service: QuoteService): FastifyPluginAsyncZod {
  return (app) => {
    app.post(
      '/quotes/send',
      {
        schema: {
          summary: 'Preview the charges of a Private Send (mock)',
          description:
            'Returns network gas (an estimate the user pays), an optional relayer service fee and the protocol ' +
            'fee as separate charges. A Private Send pays no protocol fee, so that charge is zero.',
          tags: ['quotes'],
          body: quoteSend.body,
          response: { 200: quoteSend.response, 400: apiErrorEnvelopeSchema },
        },
      },
      async (request) => ({ quote: await service.send(request.body) }),
    );

    app.post(
      '/quotes/swap',
      {
        schema: {
          summary: 'Preview the charges of a Private Swap (mock)',
          description:
            'Returns network gas (an estimate the user pays), an optional relayer service fee and the 0.20% ' +
            'protocol fee as separate charges. No output amount is quoted: swap pricing and execution are not built.',
          tags: ['quotes'],
          body: quoteSwap.body,
          response: { 200: quoteSwap.response, 400: apiErrorEnvelopeSchema },
        },
      },
      async (request) => ({ quote: await service.swap(request.body) }),
    );
    return Promise.resolve();
  };
}
