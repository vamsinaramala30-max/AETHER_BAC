import { describe, it, expect } from 'vitest';
import jwt from 'jsonwebtoken';
import { securityConfig } from '../../config';
import {
  signMfaTicket,
  verifyMfaTicket,
  hashToken,
  storedTokenForms,
  hashRecoveryCode,
  findRecoveryCodeIndex,
  hasValidAccessClaims,
} from '../../auth/token-security';

const USER = { id: '11111111-1111-4111-8111-111111111111', email: 'admin@aether.test' };

describe('token-security', () => {
  it('MFA ticket round-trips and carries no access-token validity', () => {
    const ticket = signMfaTicket(USER);
    expect(verifyMfaTicket(ticket)?.userId).toBe(USER.id);
    expect(() => jwt.verify(ticket, securityConfig.jwt.secret)).toThrow();
  });

  it('rejects tampered or foreign-key MFA tickets', () => {
    expect(verifyMfaTicket('malformed.tampered.ticket')).toBeNull();
    const forged = jwt.sign(
      { userId: USER.id, email: USER.email, purpose: 'admin_mfa_challenge' },
      securityConfig.jwt.secret,
    );
    expect(verifyMfaTicket(forged)).toBeNull();
  });

  it('access claims need a UUID id and no purpose', () => {
    expect(hasValidAccessClaims({ id: USER.id })).toBe(true);
    expect(hasValidAccessClaims({ userId: USER.id, purpose: 'admin_mfa_challenge' })).toBe(false);
    expect(hasValidAccessClaims({ id: 'not-a-uuid' })).toBe(false);
    expect(hasValidAccessClaims({})).toBe(false);
  });

  it('hashes refresh tokens deterministically and still matches legacy raw rows', () => {
    expect(hashToken('abc')).toBe(hashToken('abc'));
    expect(hashToken('abc')).not.toBe('abc');
    expect(storedTokenForms('abc')).toEqual([hashToken('abc'), 'abc']);
  });

  it('matches hashed and legacy recovery codes only when exact', () => {
    const stored = [hashRecoveryCode('AAAA-1111'), 'LEGACY-2222'];
    expect(findRecoveryCodeIndex(stored, 'AAAA-1111')).toBe(0);
    expect(findRecoveryCodeIndex(stored, ' LEGACY-2222 ')).toBe(1);
    expect(findRecoveryCodeIndex(stored, 'WRONG')).toBe(-1);
    expect(findRecoveryCodeIndex(stored, '')).toBe(-1);
  });
});