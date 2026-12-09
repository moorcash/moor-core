import { assertMockAllowed } from '@moor/shared';
import type { MockPolicy } from '@moor/shared';
import type { FastifyInstance, FastifyRequest, onRequestAsyncHookHandler } from 'fastify';

import { AppError } from './errors';
import { isProbe } from './rate-limit';

/**
 * Who is calling. A session identifies a caller only; it never carries or unlocks key material (ADR-0010).
 */
export interface Session {
  /** Opaque, stable identifier of the caller. */
  subject: string;
  /** True for sessions issued by the mock provider. */
  mock: boolean;
  /** Set for wallet sign-in sessions (EIP-4361): the stored session and the public address it proved control of. */
  wallet?: {
    sessionId: string;
    /** Lowercase address. */
    address: string;
    chainId: number;
    expiresAt: string;
  };
}

/**
 * Authentication boundary. The default provider is the wallet sign-in session cookie (modules/auth); the mock
 * provider can be added beside it in preview builds. Whether a public account may be linked to private activity
 * at all is still an open product question: the session only proves control of a public address.
 */
export interface AuthProvider {
  /** Returns the session for a request, or null when the request carries no valid credentials. */
  authenticate(request: FastifyRequest): Promise<Session | null>;
}

declare module 'fastify' {
  interface FastifyRequest {
    session: Session | null;
  }
}

const MOCK_SCHEME = 'MockSession ';
const MOCK_SUBJECT = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * MOCK_NOT_PRIVATE: trusts `Authorization: MockSession <subject>` without any proof. For local development and tests
 * only; refuses to start in a production build.
 */
export function createMockAuthProvider(policy: MockPolicy): AuthProvider {
  assertMockAllowed(policy, 'Mock auth provider');
  return {
    authenticate(request) {
      const header = request.headers.authorization;
      if (typeof header !== 'string' || !header.startsWith(MOCK_SCHEME)) {
        return Promise.resolve(null);
      }
      const subject = header.slice(MOCK_SCHEME.length).trim();
      return Promise.resolve(MOCK_SUBJECT.test(subject) ? { subject, mock: true } : null);
    },
  };
}

/** Asks each provider in turn and takes the first session found. */
export function firstOf(providers: readonly AuthProvider[]): AuthProvider {
  return {
    async authenticate(request) {
      for (const provider of providers) {
        const session = await provider.authenticate(request);
        if (session) return session;
      }
      return null;
    },
  };
}

export function registerAuth(app: FastifyInstance, provider: AuthProvider): void {
  app.decorateRequest('session', null);
  app.addHook('onRequest', async (request) => {
    if (isProbe(request)) return;
    request.session = await provider.authenticate(request);
  });
}

/**
 * Route-level guard for endpoints that act on one caller's data. It runs on request, before the body is parsed, so
 * an anonymous caller learns nothing about validation and no body is read.
 */
export const requireSession: onRequestAsyncHookHandler = (request) => {
  if (!request.session) {
    return Promise.reject(new AppError(401, 'UNAUTHENTICATED', 'This endpoint needs a session.'));
  }
  return Promise.resolve();
};

export function sessionOf(request: FastifyRequest): Session {
  if (!request.session) {
    throw new AppError(401, 'UNAUTHENTICATED', 'This endpoint needs a session.');
  }
  return request.session;
}
