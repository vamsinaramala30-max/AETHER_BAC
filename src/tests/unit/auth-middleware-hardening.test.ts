import { describe, it, expect, vi, beforeEach } from 'vitest';
import jwt from 'jsonwebtoken';
import { authenticate } from '../../middleware/auth.middleware';
import { db } from '../../database/client';
import { securityConfig } from '../../config';
import { signMfaTicket } from '../../auth/token-security';

const USER_ID = '22222222-2222-4222-8222-222222222222';

const run = async (token: string) => {
  const req: any = { headers: { authorization: `Bearer ${token}` }, query: {}, body: {} };
  const res: any = { status: vi.fn().mockReturnThis(), json: vi.fn() };
  const next = vi.fn();
  await authenticate(req, res, next);
  return { req, res, next };
};

describe('authenticate hardening (V2, V3)', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('rejects an admin MFA ticket', async () => {
    const { res, next } = await run(signMfaTicket({ id: USER_ID, email: 'a@b.test' }));
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
  });

  it('rejects the legacy ticket shape signed with the access secret', async () => {
    const legacy = jwt.sign(
      { userId: USER_ID, email: 'a@b.test', purpose: 'admin_mfa_challenge' },
      securityConfig.jwt.secret,
    );
    const { res, next } = await run(legacy);
    expect(next).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.objectContaining({ code: 'INVALID_TOKEN' }) }),
    );
  });

  it('rejects a valid token for a suspended user', async () => {
    const token = jwt.sign(
      { id: USER_ID, email: 'a@b.test', role: 'USER', tokenVersion: 0 },
      securityConfig.jwt.secret,
    );
    vi.spyOn(db.user, 'findUnique').mockResolvedValue({
      tokenVersion: 0,
      deletedAt: new Date(),
    } as any);
    const { res, next } = await run(token);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.objectContaining({ code: 'ACCOUNT_SUSPENDED' }) }),
    );
  });

  it('accepts a valid token for an active user', async () => {
    const token = jwt.sign(
      { id: USER_ID, email: 'a@b.test', role: 'USER', tokenVersion: 0 },
      securityConfig.jwt.secret,
    );
    vi.spyOn(db.user, 'findUnique').mockResolvedValue({ tokenVersion: 0, deletedAt: null } as any);
    const { next } = await run(token);
    expect(next).toHaveBeenCalled();
  });
});