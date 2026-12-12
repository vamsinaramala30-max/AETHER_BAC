import { Options } from 'express-rate-limit';
import { env } from './env';

export interface RateLimitConfigOptions extends Partial<Options> {
  windowMs: number;
  max: number;
}

const body = (code: string, message: string) => ({
  success: false,
  error: { code, message },
});

export const rateLimitConfig: RateLimitConfigOptions = {
  windowMs: env.RATE_LIMIT_WINDOW_MS || 15 * 60 * 1000,
  max: env.RATE_LIMIT_MAX_REQUESTS || 1000,
  standardHeaders: true,
  legacyHeaders: false,
  message: body('TOO_MANY_REQUESTS', 'Too many requests from this IP, please try again later.'),
};

/** Legacy shared config. Kept for existing imports; prefer the per-action configs below. */
export const strictRateLimitConfig: RateLimitConfigOptions = {
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: body(
    'TOO_MANY_AUTH_ATTEMPTS',
    'Too many authentication attempts. Please try again after 15 minutes.',
  ),
};

/** Per (IP + email): stops password guessing on one account. Successful logins are not counted. */
export const loginAccountRateLimitConfig: RateLimitConfigOptions = {
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  message: body(
    'TOO_MANY_AUTH_ATTEMPTS',
    'Too many sign-in attempts for this account. Please try again after 15 minutes.',
  ),
};

/** Per IP across all emails: high ceiling so shared NAT/proxy IPs are not locked out. */
export const loginIpRateLimitConfig: RateLimitConfigOptions = {
  windowMs: 15 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  message: body(
    'TOO_MANY_AUTH_ATTEMPTS',
    'Too many sign-in attempts from this network. Please try again later.',
  ),
};

export const registerRateLimitConfig: RateLimitConfigOptions = {
  windowMs: 60 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: body('TOO_MANY_REGISTRATIONS', 'Too many registrations from this network. Please try again later.'),
};

/** Per ticket owner: 5 guesses of a 6-digit code per 15 minutes. */
export const mfaRateLimitConfig: RateLimitConfigOptions = {
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: body('TOO_MANY_MFA_ATTEMPTS', 'Too many verification attempts. Please try again later.'),
};

/** Per user: profile edits, password change, account deletion. */
export const accountActionRateLimitConfig: RateLimitConfigOptions = {
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: body('RATE_LIMITED', 'Too many account changes. Please try again later.'),
};

export const contactRateLimitConfig: RateLimitConfigOptions = {
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: body('RATE_LIMITED', 'Too many contact requests. Please try again later.'),
};

export const aiRateLimitConfig: RateLimitConfigOptions = {
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: body('RATE_LIMITED', 'Too many AI requests. Please slow down.'),
};

export const uploadRateLimitConfig: RateLimitConfigOptions = {
  windowMs: 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: body('RATE_LIMITED', 'Upload rate limit exceeded. Please wait a moment.'),
};

export const automationRateLimitConfig: RateLimitConfigOptions = {
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: body('RATE_LIMITED', 'Automation execution rate limit exceeded. Please wait a moment.'),
};

export const searchRateLimitConfig: RateLimitConfigOptions = {
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: body('RATE_LIMITED', 'Search rate limit exceeded. Please wait a moment.'),
};