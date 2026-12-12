import rateLimit from 'express-rate-limit';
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
} from '../config';
import { verifyMfaTicket } from '../auth/token-security';

const clientIp = (req: Request): string => req.ip || req.socket.remoteAddress || 'unknown-ip';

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

export const globalRateLimiter = rateLimit({
  ...rateLimitConfig,
  keyGenerator: userAwareKeyGenerator,
});

/**
 * @deprecated Shared counter: every route using it shares ONE counter.
 * Kept so existing routes keep working; prefer the dedicated limiters below.
 */
export const strictRateLimiter = rateLimit(strictRateLimitConfig);

export const loginIpLimiter = rateLimit(loginIpRateLimitConfig);

export const loginAccountLimiter = rateLimit({
  ...loginAccountRateLimitConfig,
  keyGenerator: loginKeyGenerator,
});

/** Use as: router.post('/login', ...loginRateLimiters, ...) */
export const loginRateLimiters: RequestHandler[] = [loginIpLimiter, loginAccountLimiter];

export const registerRateLimiter = rateLimit(registerRateLimitConfig);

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