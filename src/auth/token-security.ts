import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { securityConfig } from '../config';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const isValidUuid = (value?: string | null): boolean => Boolean(value && UUID_RE.test(value));

/**
 * An access token must carry a real user UUID and must not be a purpose-scoped
 * token (for example the admin MFA challenge ticket).
 */
export function hasValidAccessClaims(decoded: unknown): boolean {
  if (!decoded || typeof decoded !== 'object') return false;
  const claims = decoded as Record<string, unknown>;
  return (
    typeof claims.id === 'string' && isValidUuid(claims.id) && claims.purpose === undefined
  );
}

const hmac = (label: string, key: string, value: string): string =>
  crypto.createHmac('sha256', key).update(`${label}:${value}`).digest('hex');

const safeEqual = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

export const newJti = (): string => crypto.randomUUID();

// Refresh tokens: only a keyed hash is stored in sessions.refreshToken.
export const hashToken = (token: string): string =>
  hmac('refresh-token:v1', securityConfig.jwt.refreshSecret, token);

/** Stored representations to look up: the hash, plus the raw value for legacy rows. */
export const storedTokenForms = (token: string): string[] => [hashToken(token), token];

// 2FA recovery codes: hashed with a "h1:" prefix; legacy plain codes still match.
const RECOVERY_PREFIX = 'h1:';

export const hashRecoveryCode = (code: string): string =>
  RECOVERY_PREFIX + hmac('recovery-code:v1', securityConfig.jwt.secret, code.trim());

export function findRecoveryCodeIndex(stored: string[], supplied: string): number {
  const candidate = supplied.trim();
  if (!candidate) return -1;
  const hashed = hashRecoveryCode(candidate);
  return stored.findIndex((entry) =>
    entry.startsWith(RECOVERY_PREFIX) ? safeEqual(entry, hashed) : safeEqual(entry, candidate),
  );
}

// Admin MFA challenge ticket: signed with a DERIVED key, so it can never verify
// as an access token anywhere (HTTP, sockets, AI middleware).
const MFA_PURPOSE = 'admin_mfa_challenge';
const MFA_AUDIENCE = 'aether:admin-mfa';

const mfaTicketKey = (): string =>
  crypto
    .createHmac('sha256', securityConfig.jwt.secret)
    .update('aether:admin-mfa-ticket:v1')
    .digest('hex');

export interface MfaTicketClaims {
  userId: string;
  email: string;
  purpose: typeof MFA_PURPOSE;
}

export function signMfaTicket(user: { id: string; email: string }): string {
  return jwt.sign({ userId: user.id, email: user.email, purpose: MFA_PURPOSE }, mfaTicketKey(), {
    algorithm: 'HS256',
    expiresIn: '5m',
    audience: MFA_AUDIENCE,
  });
}

export function verifyMfaTicket(ticket: string): MfaTicketClaims | null {
  try {
    const decoded = jwt.verify(ticket, mfaTicketKey(), {
      algorithms: ['HS256'],
      audience: MFA_AUDIENCE,
    }) as Partial<MfaTicketClaims>;
    if (decoded.purpose !== MFA_PURPOSE || typeof decoded.userId !== 'string') return null;
    return decoded as MfaTicketClaims;
  } catch {
    return null;
  }
}