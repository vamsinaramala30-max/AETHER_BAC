import rateLimit, { RateLimitExceededEventHandler } from 'express-rate-limit';
import { Request, RequestHandler } from 'express';
import {
  rateLimitConfig,
  strictRateLimitConfig,
  loginAccountRateLimitConfig,
  loginIpRateLimitConfig,
  registerRateLimitConfig,
  mfaRateLimitConfig,
  accountActionRateLimitConfig,
  contactRateLimitConfig,
  aiRateLimitConfig,
  uploadRateLimitConfig,
  automationRateLimitConfig,
  searchRateLimitConfig,
  logger,
} from '../config';
import { verifyMfaTicket } from '../auth/token-security';
import { JWTService } from '../auth/jwt';
import { clientIp, createIdentityResolver } from './rateLimitIdentity';

/** Who is calling, resolved before the auth middleware runs (verified user id, else IP). */
const resolveIdentity = createIdentityResolver((token) =>
  JWTService.verifyAccessToken(token, { algorithms: ['HS256'] }),
);

/** A signed-in user gets this many times the anonymous allowance (an app page makes many calls). */
const AUTHENTICATED_LIMIT_MULTIPLIER = 5;

/**
 * Replaces the silent default: writes one log line when a limit is hit, so Render logs show
 * which limiter fired, for whom (user or IP) and how many proxy hops the request carried.
 * Never logs emails, tokens or request bodies.
 */
const logAndReject =
  (limiterName: string): RateLimitExceededEventHandler =>
  (req, res, _next, options) => {
    const forwarded = req.headers['x-forwarded-for'];
    const hops = typeof forwarded === 'string' ? forwarded.split(',').length : 0;
    logger.warn(
      `Rate limit reached: limiter=${limiterName} caller=${resolveIdentity(req).authenticated ? 'user' : 'ip'} ip=${req.ip} forwardedHops=${hops} ${req.method} ${req.originalUrl.split('?')[0]}`,
    );
    res.status(options.statusCode).send(options.message);
  };

const normalizeEmail = (value: unknown): string =>
  typeof value === 'string' ? value.trim().toLowerCase().slice(0, 254) : '';

/** Authenticated user ID if available, falling back to IP. */
export const userAwareKeyGenerator = (req: Request): string => {
  const userId = (req as any).user?.id || (req as any).user?.userId;
  if (userId) return `user_${userId}`;
  return clientIp(req);
};

/** One counter per (IP, email): other users on the same IP are not affected by one bad actor. */
export const loginKeyGenerator = (req: Request): string =>
  `login:${clientIp(req)}:${normalizeEmail((req.body as any)?.email)}`;

/** One counter per account behind a valid MFA ticket; otherwise per IP. */
export const mfaKeyGenerator = (req: Request): string => {
  const ticket = (req.body as any)?.mfaTicket;
  const claims = typeof ticket === 'string' ? verifyMfaTicket(ticket) : null;
  return claims ? `mfa:${claims.userId}` : `mfa-ip:${clientIp(req)}`;
};

/** Per-user counter for signed-in callers, per-IP for everyone else. */
export const globalKeyGenerator = (req: Request): string => resolveIdentity(req).key;

const { max: globalAnonymousLimit, ...globalBaseConfig } = rateLimitConfig;

export const globalRateLimiter = rateLimit({
  ...globalBaseConfig,
  limit: (req: Request) =>
    resolveIdentity(req).authenticated
      ? globalAnonymousLimit * AUTHENTICATED_LIMIT_MULTIPLIER
      : globalAnonymousLimit,
  keyGenerator: globalKeyGenerator,
  handler: logAndReject('global'),
});

/**
 * @deprecated Shared counter: every route using it shares ONE counter.
 * Kept so existing routes keep working; prefer the dedicated limiters below.
 */
export const strictRateLimiter = rateLimit(strictRateLimitConfig);

export const loginIpLimiter = rateLimit({
  ...loginIpRateLimitConfig,
  handler: logAndReject('login-ip'),
});

export const loginAccountLimiter = rateLimit({
  ...loginAccountRateLimitConfig,
  keyGenerator: loginKeyGenerator,
  handler: logAndReject('login-account'),
});

/** Use as: router.post('/login', ...loginRateLimiters, ...) */
export const loginRateLimiters: RequestHandler[] = [loginIpLimiter, loginAccountLimiter];

export const registerRateLimiter = rateLimit({
  ...registerRateLimitConfig,
  handler: logAndReject('register'),
});

export const mfaRateLimiter = rateLimit({
  ...mfaRateLimitConfig,
  keyGenerator: mfaKeyGenerator,
});

export const accountActionRateLimiter = rateLimit({
  ...accountActionRateLimitConfig,
  keyGenerator: userAwareKeyGenerator,
});

export const contactRateLimiter = rateLimit(contactRateLimitConfig);

export const aiRateLimiter = rateLimit({
  ...aiRateLimitConfig,
  keyGenerator: userAwareKeyGenerator,
});

export const uploadRateLimiter = rateLimit({
  ...uploadRateLimitConfig,
  keyGenerator: userAwareKeyGenerator,
});

export const automationRateLimiter = rateLimit({
  ...automationRateLimitConfig,
  keyGenerator: userAwareKeyGenerator,
});

export const searchRateLimiter = rateLimit({
  ...searchRateLimitConfig,
  keyGenerator: userAwareKeyGenerator,
});