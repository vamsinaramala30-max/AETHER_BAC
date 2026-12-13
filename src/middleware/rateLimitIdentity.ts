import type { Request } from 'express';

/** Verifies an access token and returns its claims; must throw if the token is invalid or expired. */
export type TokenVerifier = (token: string) => unknown;

export interface RateLimitIdentity {
  /** Counter key: `user_<id>` for a verified signed-in user, otherwise `ip_<address>`. */
  key: string;
  authenticated: boolean;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_TOKEN_LENGTH = 4096;
const CACHE_KEY = Symbol('rateLimitIdentity');

export const clientIp = (req: Request): string =>
  req.ip || req.socket?.remoteAddress || 'unknown-ip';

/**
 * Builds a function that tells who is making a request, BEFORE the auth middleware has run.
 *
 * Signed-in users are counted per user, so students sharing one college or hostel Wi-Fi
 * address do not use up each other's allowance. Anything that is not a valid access token
 * (missing, expired, forged, or a purpose-scoped token such as an MFA ticket) falls back to
 * the IP address, so a client cannot choose its own counter. The result is cached on the request.
 */
export function createIdentityResolver(verify: TokenVerifier) {
  return function resolveIdentity(req: Request): RateLimitIdentity {
    const cached = (req as unknown as Record<symbol, RateLimitIdentity | undefined>)[CACHE_KEY];
    if (cached) return cached;

    let identity: RateLimitIdentity = { key: `ip_${clientIp(req)}`, authenticated: false };

    const header = req.headers?.authorization;
    if (typeof header === 'string' && header.startsWith('Bearer ')) {
      const token = header.slice('Bearer '.length).trim();
      if (token && token.length <= MAX_TOKEN_LENGTH) {
        try {
          const claims = verify(token) as Record<string, unknown> | null;
          if (
            claims &&
            typeof claims === 'object' &&
            typeof claims.id === 'string' &&
            UUID_RE.test(claims.id) &&
            claims.purpose === undefined
          ) {
            identity = { key: `user_${claims.id}`, authenticated: true };
          }
        } catch {
          // Invalid or expired token: treat as anonymous and count by IP.
        }
      }
    }

    (req as unknown as Record<symbol, RateLimitIdentity>)[CACHE_KEY] = identity;
    return identity;
  };
}