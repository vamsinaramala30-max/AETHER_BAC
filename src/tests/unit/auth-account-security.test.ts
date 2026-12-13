import { describe, it, expect, vi, beforeEach } from 'vitest';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { AuthService } from '../../modules/auth/auth.service';
import { AuthRepository } from '../../modules/auth/auth.repository';
import { securityConfig } from '../../config';
import { hashToken } from '../../auth/token-security';

const UID = '33333333-3333-4333-8333-333333333333';
const baseUser = {
  id: UID,
  email: 'victim@example.com',
  role: 'USER',
  isEmailVerified: false,
  is2FAEnabled: false,
  deletedAt: null,
  passwordHash: 'attacker-hash',
  tokenVersion: 0,
};

const google = (over: Partial<Parameters<AuthService['findOrCreateOAuthUser']>[0]> = {}) => ({
  provider: 'google',
  providerAccountId: 'g-1',
  email: 'victim@example.com',
  fullName: 'Victim',
  emailVerified: true,
  ...over,
});

describe('AuthService account security', () => {
  const sessionDeleteMany = vi.fn();

  beforeEach(() => {
    vi.restoreAllMocks();
    sessionDeleteMany.mockReset();
    vi.spyOn(AuthRepository.prototype, 'transaction').mockImplementation(
      async (fn: any) => fn({ session: { deleteMany: sessionDeleteMany } }),
    );
    vi.spyOn(AuthRepository.prototype, 'findOAuthAccount').mockResolvedValue(null);
    vi.spyOn(AuthRepository.prototype, 'createOAuthAccount').mockResolvedValue({} as any);
  });

  it('V1: Google link to an unverified password account strips the password and sessions', async () => {
    vi.spyOn(AuthRepository.prototype, 'findUserByEmail').mockResolvedValue({ ...baseUser });
    vi.spyOn(AuthRepository.prototype, 'findUserById').mockResolvedValue({
      ...baseUser,
      passwordHash: null,
      isEmailVerified: true,
    });
    const update = vi.spyOn(AuthRepository.prototype, 'updateUser').mockResolvedValue({} as any);

    await new AuthService().findOrCreateOAuthUser(google());

    expect(update).toHaveBeenCalledWith(
      UID,
      expect.objectContaining({
        passwordHash: null,
        isEmailVerified: true,
        tokenVersion: { increment: 1 },
      }),
      expect.anything(),
    );
    expect(sessionDeleteMany).toHaveBeenCalledWith({ where: { userId: UID } });
  });

  it('V1: refuses to link when Google did not verify the email', async () => {
    vi.spyOn(AuthRepository.prototype, 'findUserByEmail').mockResolvedValue({ ...baseUser });
    const update = vi.spyOn(AuthRepository.prototype, 'updateUser');

    await expect(
      new AuthService().findOrCreateOAuthUser(google({ emailVerified: false })),
    ).rejects.toMatchObject({ errorCode: 'OAUTH_EMAIL_UNVERIFIED' });
    expect(update).not.toHaveBeenCalled();
  });

  it('V1: keeps the password of an already verified account', async () => {
    vi.spyOn(AuthRepository.prototype, 'findUserByEmail').mockResolvedValue({
      ...baseUser,
      isEmailVerified: true,
    });
    const update = vi.spyOn(AuthRepository.prototype, 'updateUser');

    await new AuthService().findOrCreateOAuthUser(google());
    expect(update).not.toHaveBeenCalled();
  });

  it('V2: suspended users cannot sign in with Google', async () => {
    vi.spyOn(AuthRepository.prototype, 'findUserByEmail').mockResolvedValue({
      ...baseUser,
      isEmailVerified: true,
      deletedAt: new Date(),
    });
    await expect(new AuthService().findOrCreateOAuthUser(google())).rejects.toMatchObject({
      errorCode: 'ACCOUNT_SUSPENDED',
    });
  });

  it('V2: suspended users cannot sign in with a password', async () => {
    vi.spyOn(AuthRepository.prototype, 'findUserByEmail').mockResolvedValue({
      ...baseUser,
      deletedAt: new Date(),
    });
    vi.spyOn(bcrypt, 'compare').mockResolvedValue(true as never);
    await expect(
      new AuthService().login({ email: baseUser.email, password: 'x' }),
    ).rejects.toMatchObject({ errorCode: 'ACCOUNT_SUSPENDED' });
  });

  it('V6: password login is refused for accounts with 2FA enabled', async () => {
    vi.spyOn(AuthRepository.prototype, 'findUserByEmail').mockResolvedValue({
      ...baseUser,
      role: 'ADMIN',
      is2FAEnabled: true,
    });
    vi.spyOn(bcrypt, 'compare').mockResolvedValue(true as never);
    await expect(
      new AuthService().login({ email: baseUser.email, password: 'x' }),
    ).rejects.toMatchObject({ errorCode: 'MFA_REQUIRED' });
  });

  it('V2: refresh is refused for a suspended user', async () => {
    const token = jwt.sign({ id: UID }, securityConfig.jwt.refreshSecret, { expiresIn: '1h' });
    vi.spyOn(AuthRepository.prototype, 'consumeSession').mockResolvedValue({
      userId: UID,
      expiresAt: new Date(Date.now() + 60_000),
    } as any);
    vi.spyOn(AuthRepository.prototype, 'findUserById').mockResolvedValue({
      ...baseUser,
      deletedAt: new Date(),
    });
    await expect(new AuthService().refresh(token)).rejects.toMatchObject({
      errorCode: 'ACCOUNT_SUSPENDED',
    });
  });

  it('V9/V10: two logins in the same second store distinct hashed refresh tokens', async () => {
    const created: string[] = [];
    vi.spyOn(AuthRepository.prototype, 'findUserById').mockResolvedValue({
      ...baseUser,
      memberships: [{ workspaceId: 'w', role: 'OWNER' }],
      settings: { id: 's' },
    });
    vi.spyOn(AuthRepository.prototype, 'ensureUserWorkspaceAndSettings').mockResolvedValue('w');
    vi.spyOn(AuthRepository.prototype, 'createSession').mockImplementation(async (data: any) => {
      created.push(data.refreshToken);
      return {} as any;
    });

    const service = new AuthService();
    const a = await service.generateAuthResponse({ ...baseUser } as any);
    const b = await service.generateAuthResponse({ ...baseUser } as any);

    expect(a.tokens.refreshToken).not.toBe(b.tokens.refreshToken);
    expect(created).toEqual([hashToken(a.tokens.refreshToken), hashToken(b.tokens.refreshToken)]);
  });

  it('V5: profile update rejects an email change but tolerates the unchanged address', async () => {
    vi.spyOn(AuthRepository.prototype, 'findUserById').mockResolvedValue({ ...baseUser });
    const update = vi.spyOn(AuthRepository.prototype, 'updateUser').mockResolvedValue({} as any);
    const service = new AuthService();

    await expect(
      service.updateUserProfile(UID, { email: 'someone-else@example.com' }),
    ).rejects.toMatchObject({ errorCode: 'EMAIL_CHANGE_NOT_ALLOWED' });

    await service.updateUserProfile(UID, { email: 'VICTIM@example.com', bio: 'hi' });
    expect(update).toHaveBeenCalledWith(UID, { bio: 'hi' });
  });
});