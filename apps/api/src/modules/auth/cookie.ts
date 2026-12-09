import type { CookieSerializeOptions } from '@fastify/cookie';

import type { AuthProvider } from '../../auth';
import type { AuthService } from './service';

export interface SessionCookie {
  name: string;
  options: CookieSerializeOptions;
}

/**
 * The session token travels only in this cookie: HttpOnly so page scripts cannot read it, SameSite=Strict so the
 * browser never attaches it to a request that starts on another site, and the __Host- prefix so it is Secure, set
 * for the whole host and impossible to plant from a subdomain. Without Secure the prefix is not allowed, so a
 * plain-http localhost setup uses a bare name.
 */
export function sessionCookie({
  secure,
  ttlMs,
}: {
  secure: boolean;
  ttlMs: number;
}): SessionCookie {
  return {
    name: secure ? '__Host-moor_session' : 'moor_session',
    options: {
      httpOnly: true,
      secure,
      sameSite: 'strict',
      path: '/',
      maxAge: Math.floor(ttlMs / 1000),
    },
  };
}

export function cookieSessionProvider(service: AuthService, cookie: SessionCookie): AuthProvider {
  return {
    authenticate(request) {
      const token = request.cookies[cookie.name];
      return token ? service.authenticate(token) : Promise.resolve(null);
    },
  };
}
