import type { FastifyRequest, FastifyServerOptions } from 'fastify';

import type { ApiConfig } from './config';

/**
 * Header and field names that could carry credentials or key material. Bodies are never logged, and the secret
 * guard rejects key material before a handler runs; redaction covers anything that still reaches a log line.
 */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["set-cookie"]',
  'res.headers["set-cookie"]',
  '*.privateKey',
  '*.secretKey',
  '*.spendingKey',
  '*.viewingKey',
  '*.detectionKey',
  '*.mnemonic',
  '*.seed',
  '*.password',
  '*.token',
];

export function loggerOptions(
  config: ApiConfig,
): Exclude<FastifyServerOptions['logger'], undefined> {
  return {
    level: config.LOG_LEVEL,
    redact: { paths: REDACT_PATHS, censor: '[redacted]' },
    serializers: {
      // Client IP addresses and query strings are left out of logs: they are metadata MOOR does not need to keep.
      req: (request: FastifyRequest) => ({
        method: request.method,
        path: request.url.split('?', 1)[0],
      }),
    },
  };
}
