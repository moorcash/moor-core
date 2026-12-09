import { API_ROUTES, apiErrorEnvelopeSchema } from '@moor/shared';
import type { onRequestAsyncHookHandler } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';

import { requireSession, sessionOf } from '../../auth';
import type { SessionCookie } from './cookie';
import { sessionView } from './service';
import type { AuthService } from './service';

const { authChallenge, authVerify, getSession, logout, revokeAllSessions } = API_ROUTES;

const errors = {
  400: apiErrorEnvelopeSchema,
  401: apiErrorEnvelopeSchema,
  403: apiErrorEnvelopeSchema,
  429: apiErrorEnvelopeSchema,
};

export function authRoutes(
  service: AuthService,
  cookie: SessionCookie,
  /** The stricter limit for the two public sign-in routes. */
  signInLimit: onRequestAsyncHookHandler,
): FastifyPluginAsyncZod {
  return (app) => {
    app.post(
      '/auth/challenge',
      {
        onRequest: signInLimit,
        schema: {
          summary: 'Get an EIP-4361 sign-in message for a wallet to sign',
          tags: ['auth'],
          body: authChallenge.body,
          response: { 200: authChallenge.response, ...errors },
        },
      },
      (request) => service.challenge(request.body),
    );

    app.post(
      '/auth/verify',
      {
        onRequest: signInLimit,
        schema: {
          summary: 'Exchange a signed sign-in message for a session cookie',
          tags: ['auth'],
          body: authVerify.body,
          response: { 200: authVerify.response, ...errors },
        },
      },
      async (request, reply) => {
        const { token, view } = await service.verify(
          request.body,
          request.session?.wallet?.sessionId ?? null,
          (reason) => {
            request.log.info({ reason }, 'Sign-in refused');
          },
        );
        return reply.setCookie(cookie.name, token, cookie.options).send({ session: view });
      },
    );

    app.get(
      '/auth/session',
      {
        onRequest: requireSession,
        schema: {
          summary: 'The current session',
          tags: ['auth'],
          response: { 200: getSession.response, ...errors },
        },
      },
      (request) => ({ session: sessionView(sessionOf(request)) }),
    );

    app.post(
      '/auth/logout',
      {
        onRequest: requireSession,
        schema: {
          summary: 'End the current session',
          tags: ['auth'],
          response: { 200: logout.response, ...errors },
        },
      },
      async (request, reply) => {
        const revoked = await service.logout(sessionOf(request));
        return reply.clearCookie(cookie.name, cookie.options).send({ revoked });
      },
    );

    app.post(
      '/auth/sessions/revoke-all',
      {
        onRequest: requireSession,
        schema: {
          summary: 'End every session of the signed-in address, on every device',
          tags: ['auth'],
          response: { 200: revokeAllSessions.response, ...errors },
        },
      },
      async (request, reply) => {
        const revoked = await service.revokeAll(sessionOf(request));
        return reply.clearCookie(cookie.name, cookie.options).send({ revoked });
      },
    );
    return Promise.resolve();
  };
}
