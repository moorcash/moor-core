import { findSecretField } from '@moor/shared';
import type { FastifyInstance } from 'fastify';

import { errorBody } from './errors';

/**
 * MOOR services must never receive key material (ADR-0010). This guard rejects any JSON body or query string with a
 * field whose name suggests a private, spending, viewing, nullifier or detection key, a seed or a mnemonic, before a
 * handler can see or log it. It is a tripwire for client bugs, not a substitute for keeping keys on the client.
 *
 * The walker and the field-name rule are the shared ones, so clients refuse exactly what the API rejects.
 */
const MAX_LOGGED_FIELD_LENGTH = 64;

/** The last segment of a path such as "$.wallet.viewingKey", so the log names the field without echoing the body. */
function fieldLabel(path: string): string {
  const segment = path.split(/[.[]/).at(-1) ?? path;
  return segment.slice(0, MAX_LOGGED_FIELD_LENGTH);
}

export function registerSecretGuard(app: FastifyInstance): void {
  app.addHook('preValidation', async (request, reply) => {
    const path = findSecretField(request.body) ?? findSecretField(request.query);
    if (path === null) {
      return;
    }
    // Only the field name is logged; its value never is.
    request.log.warn({ field: fieldLabel(path) }, 'Rejected a request carrying key material');
    await reply
      .status(400)
      .send(
        errorBody(
          'KEY_MATERIAL_REJECTED',
          'MOOR services never accept private keys, viewing keys, seeds or similar secrets.',
          request,
        ),
      );
  });
}
