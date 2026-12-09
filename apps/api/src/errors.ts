import type { FastifyError, FastifyReply, FastifyRequest, RouteOptions } from 'fastify';
import { hasZodFastifySchemaValidationErrors } from 'fastify-type-provider-zod';

import { apiErrorEnvelopeSchema } from '@moor/shared';
import type { ApiErrorCode, ApiErrorEnvelope } from '@moor/shared';

import { isDatabaseUnavailable } from './storage/postgres/errors';

export type ErrorBody = ApiErrorEnvelope;

/** An expected failure with a stable `code` that clients can branch on. Messages must never echo user input. */
export class AppError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: ApiErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const notFound = (code: ApiErrorCode, message: string): AppError =>
  new AppError(404, code, message);
export const badRequest = (code: ApiErrorCode, message: string): AppError =>
  new AppError(400, code, message);
export const conflict = (code: ApiErrorCode, message: string): AppError =>
  new AppError(409, code, message);

// Fastify's own client errors carry FST_* codes; clients get stable MOOR codes instead.
const FRAMEWORK_CODES: Record<number, ApiErrorCode> = {
  400: 'BAD_REQUEST',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
};

export function errorBody(
  code: ApiErrorCode,
  message: string,
  request: FastifyRequest,
  details?: ErrorBody['error']['details'],
): ErrorBody {
  return { error: { code, message, requestId: request.id, ...(details ? { details } : {}) } };
}

export function errorHandler(
  error: FastifyError | AppError,
  request: FastifyRequest,
  reply: FastifyReply,
): FastifyReply {
  if (error instanceof AppError) {
    return reply.status(error.statusCode).send(errorBody(error.code, error.message, request));
  }
  if (hasZodFastifySchemaValidationErrors(error)) {
    const where = error.validationContext ?? 'request';
    // Paths and messages only: the rejected values are left out so nothing the client sent is reflected or logged.
    const details = error.validation.map((issue) => ({
      path: `${where}${issue.instancePath.replaceAll('/', '.')}`,
      message: issue.message ?? 'Invalid value',
    }));
    return reply
      .status(400)
      .send(errorBody('VALIDATION_FAILED', 'The request is not valid.', request, details));
  }
  if (isDatabaseUnavailable(error)) {
    request.log.error({ err: error }, 'Database unavailable');
    return reply
      .status(503)
      .header('retry-after', '5')
      .send(
        errorBody(
          'SERVICE_UNAVAILABLE',
          'The service is temporarily unavailable. Try again shortly.',
          request,
        ),
      );
  }
  const status = error.statusCode ?? 500;
  if (status >= 500) {
    request.log.error({ err: error }, 'Unhandled error');
    return reply
      .status(500)
      .send(errorBody('INTERNAL', 'Something went wrong on our side.', request));
  }
  const code = FRAMEWORK_CODES[status] ?? 'REQUEST_FAILED';
  return reply.status(status).send(errorBody(code, error.message, request));
}

export function notFoundHandler(request: FastifyRequest, reply: FastifyReply): FastifyReply {
  return reply.status(404).send(errorBody('NOT_FOUND', 'There is no route at this path.', request));
}

/**
 * Statuses a route can answer with through the shared hooks and the error handler rather than its own handler: rate
 * limiting and the database (v1 routes), the origin check and body parsing (POST), and unexpected failures. Adding
 * them to the route schema keeps /openapi.json truthful about what a client has to handle. Statuses a route already
 * declares, such as the readiness body on /ready, are left alone.
 */
export function declareSharedErrors(route: RouteOptions): void {
  const schema = route.schema;
  if (!schema?.response || schema.hide === true) return;
  const methods = [route.method].flat();
  const statuses = [
    500,
    ...(route.url.startsWith('/v1/') ? [429, 503] : []),
    ...(methods.includes('POST') ? [400, 403, 413, 415] : []),
  ];
  const response = schema.response as Record<number, unknown>;
  for (const status of statuses) response[status] ??= apiErrorEnvelopeSchema;
}
