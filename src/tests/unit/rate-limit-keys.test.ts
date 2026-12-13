import { describe, it, expect } from 'vitest';
import { loginKeyGenerator, mfaKeyGenerator } from '../../middleware/rateLimit.middleware';
import { signMfaTicket } from '../../auth/token-security';

const req = (ip: string, body: unknown): any => ({ ip, body, socket: { remoteAddress: ip } });

describe('rate-limit keys', () => {
  it('separates accounts behind one shared IP', () => {
    expect(loginKeyGenerator(req('1.1.1.1', { email: 'a@x.com' }))).not.toBe(
      loginKeyGenerator(req('1.1.1.1', { email: 'b@x.com' })),
    );
  });

  it('normalises email case and whitespace', () => {
    expect(loginKeyGenerator(req('1.1.1.1', { email: ' A@X.com ' }))).toBe(
      loginKeyGenerator(req('1.1.1.1', { email: 'a@x.com' })),
    );
  });

  it('keys MFA attempts by the ticket owner, falling back to IP', () => {
    const id = '44444444-4444-4444-8444-444444444444';
    const ticket = signMfaTicket({ id, email: 'a@x.com' });
    expect(mfaKeyGenerator(req('9.9.9.9', { mfaTicket: ticket }))).toBe(`mfa:${id}`);
    expect(mfaKeyGenerator(req('9.9.9.9', { mfaTicket: 'garbage' }))).toBe('mfa-ip:9.9.9.9');
  });
});