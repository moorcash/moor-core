import type { FastifyInstance } from 'fastify';

import { errorBody } from '../../errors';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Cross-site request forgery defence, on top of the SameSite=Strict session cookie. Browsers send an Origin header
 * with every POST, so a state-changing request is refused when its Origin is not one of the web app origins, or when
 * it carries the session cookie without any Origin. Bodies are JSON only (see app.ts), so a plain HTML form cannot
 * produce a request a handler would accept either.
 */
export function registerOriginCheck(
  app: FastifyInstance,
  allowedOrigins: readonly string[],
  cookieName: string,
): void {
  const allowed = new Set(allowedOrigins.map((origin) => new URL(origin).origin));
  app.addHook('onRequest', async (request, reply) => {
    if (SAFE_METHODS.has(request.method)) return;
    const origin = request.headers.origin;
    const rejected =
      origin === undefined ? request.cookies[cookieName] !== undefined : !allowed.has(origin);
    if (!rejected) return;
    request.log.warn('Rejected a state-changing request from an unexpected origin');
    await reply
      .status(403)
      .send(
        errorBody('CSRF_REJECTED', 'This request did not come from the MOOR web app.', request),
      );
  });
}
