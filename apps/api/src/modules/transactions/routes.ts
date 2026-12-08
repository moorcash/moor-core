import { API_ROUTES, apiErrorEnvelopeSchema } from '@moor/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';

import { requireSession, sessionOf } from '../../auth';
import type { TransactionService } from './service';

const { createTransaction, listTransactions, getTransaction, transitionTransaction } = API_ROUTES;

const clientErrors = { 400: apiErrorEnvelopeSchema, 401: apiErrorEnvelopeSchema };

export function transactionRoutes(service: TransactionService): FastifyPluginAsyncZod {
  return (app) => {
    app.addHook('onRequest', requireSession);

    app.post(
      '/transactions',
      {
        schema: {
          summary: 'Create a draft transaction (mock)',
          tags: ['transactions'],
          body: createTransaction.body,
          response: { 201: createTransaction.response, ...clientErrors },
        },
      },
      async (request, reply) => {
        const transaction = await service.createDraft(sessionOf(request).subject, request.body);
        return reply.status(201).send({ transaction });
      },
    );

    app.get(
      '/transactions',
      {
        schema: {
          summary: "List the caller's transactions, newest first (mock)",
          tags: ['transactions'],
          querystring: listTransactions.query,
          response: { 200: listTransactions.response, ...clientErrors },
        },
      },
      async (request) => ({
        ...(await service.list(sessionOf(request).subject, request.query)),
        mock: true,
      }),
    );

    app.get(
      '/transactions/:id',
      {
        schema: {
          summary: "Get one of the caller's transactions (mock)",
          tags: ['transactions'],
          params: getTransaction.params,
          response: { 200: getTransaction.response, ...clientErrors, 404: apiErrorEnvelopeSchema },
        },
      },
      async (request) => ({
        transaction: await service.get(sessionOf(request).subject, request.params.id),
      }),
    );

    app.post(
      '/transactions/:id/transitions',
      {
        schema: {
          summary: 'Move a transaction to its next state (mock)',
          description:
            'Only moves allowed by the shared lifecycle are accepted. Moving to "quoted" needs a live quote ' +
            'that matches the transaction.',
          tags: ['transactions'],
          params: transitionTransaction.params,
          body: transitionTransaction.body,
          response: {
            200: transitionTransaction.response,
            ...clientErrors,
            404: apiErrorEnvelopeSchema,
            409: apiErrorEnvelopeSchema,
          },
        },
      },
      async (request) => ({
        transaction: await service.transition(
          sessionOf(request).subject,
          request.params.id,
          request.body,
        ),
      }),
    );
    return Promise.resolve();
  };
}
