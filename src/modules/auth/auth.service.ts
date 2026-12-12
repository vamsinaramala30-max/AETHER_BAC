import bcrypt from 'bcryptjs';
import jwt, { SignOptions } from 'jsonwebtoken';

import { AuthRepository } from './auth.repository';
import { securityConfig, logger } from '../../config';

import { db } from '../../database/client';
import { AppError } from '../../middleware/error.middleware';

import { AuthTokenPayload, LoginResponse, OAuthUserPayload, GoogleUserPayload } from './auth.types';
import { isVerifiedOwnerEmail } from '../../config/owner-allowlist';
import { assertUserActive } from '../../auth/account-guard';
import { hashToken, newJti } from '../../auth/token-security';

interface ProfileUserPayload {
  id: string;
  email: string;
  fullName?: string | null;
  avatarUrl?: string | null;
  bio?: string | null;
  company?: string | null;
  timezone?: string | null;
  language?: string | null;
  role?: string;
  isEmailVerified?: boolean;
}

export interface ProfileUpdateInput {
  fullName?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  email?: string | null;
  avatarUrl?: string | null;
  avatar?: string | null;
  bio?: string | null;
  company?: string | null;
  phone?: string | null;
  timezone?: string | null;
  language?: string | null;
}

const isUniqueViolation = (error: unknown): boolean =>
  (error as { code?: string } | null)?.code === 'P2002';

export class AuthService {
  private repo: AuthRepository;

  constructor() {
    this.repo = new AuthRepository();
  }

  private buildProfilePayload(user: ProfileUserPayload) {
    const fallbackName = user.email.split('@')[0]?.trim() || 'User';

    const fullName = user.fullName?.trim() || fallbackName;

    const parts = fullName.split(/\s+/).filter(Boolean);

    const firstName = parts[0] || '';

    const lastName = parts.slice(1).join(' ') || '';

    const email = user.email.toLowerCase();

    const isOwner =
      isVerifiedOwnerEmail(email) ||
      (user as any).memberships?.some((m: any) => m.role === 'OWNER');

    const assignedRole = isOwner ? 'OWNER' : user.role || 'USER';
    const workspaceRole = isOwner ? 'OWNER' : (user as any).memberships?.[0]?.role || 'MEMBER';

    return {
      id: user.id,
      email,
      fullName,
      firstName,
      lastName,
      name: fullName || fallbackName,
      role: assignedRole,
      workspaceRole,
      avatarUrl: user.avatarUrl || null,
      bio: user.bio || null,
      company: user.company || null,
      timezone: user.timezone || 'UTC',
      language: user.language || 'en',
      isEmailVerified: Boolean(user.isEmailVerified),
    };
  }

  /**
   * Register. Still returns tokens (frontend contract). The account stays
   * unverified; V1 is closed at the Google-linking step below.
   */
  public async register(payload: {
    email: string;
    password: string;
    firstName: string;
    lastName: string;
  }): Promise<LoginResponse> {
    const email = payload.email.trim().toLowerCase();

    const existing = await this.repo.findUserByEmail(email);

    if (existing) {
      throw new AppError('An account with this email already exists', 409, 'USER_EXISTS');
    }

    const hashedPassword = await bcrypt.hash(payload.password, securityConfig.bcrypt.saltRounds);

    const fullName = `${payload.firstName || ''} ${payload.lastName || ''}`.trim();

    let user;
    try {
      user = await this.repo.createUser({
        email,
        passwordHash: hashedPassword,
        fullName: fullName || email.split('@')[0],
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AppError('An account with this email already exists', 409, 'USER_EXISTS');
      }
      throw error;
    }

    if (!user) {
      throw new AppError('Failed to create user', 500, 'USER_CREATION_FAILED');
    }

    try {
      await db.notification.create({
        data: {
          userId: user.id,
          title: 'Welcome aboard',
          message: 'Your AETHER workspace is ready. Start by creating your first project or task.',
          type: 'SYSTEM',
        },
      });
    } catch (notifErr) {
      logger.warn(`Welcome notification skipped for ${user.id}: ${(notifErr as Error)?.message || notifErr}`);
    }

    return this.generateAuthResponse(user);
  }

  public async getProfile(userId: string) {
    const user = await this.repo.findUserById(userId);

    if (!user) {
      throw new AppError('User not found', 404, 'USER_NOT_FOUND');
    }

    return this.buildProfilePayload(user);
  }

  /** Login (V2 suspension, V6 second factor). */
  public async login(payload: { email: string; password: string }): Promise<LoginResponse> {
    const email = payload.email.trim().toLowerCase();

    const user = await this.repo.findUserByEmail(email);

    if (!user) {
      throw new AppError('Invalid email or password credentials', 401, 'INVALID_CREDENTIALS');
    }

    if (!user.passwordHash) {
      throw new AppError('Account has no password set. Use OAuth login.', 401, 'OAUTH_ACCOUNT');
    }

    const isMatch = await bcrypt.compare(payload.password, user.passwordHash);

    if (!isMatch) {
      throw new AppError('Invalid email or password credentials', 401, 'INVALID_CREDENTIALS');
    }

    this.assertCanSignInWithoutSecondFactor(user);

    // Non-blocking security audit notification dispatch (does not block HTTP response)
    void db.notification
      .create({
        data: {
          userId: user.id,
          title: 'Sign-in detected',
          message: 'You signed in successfully to your AETHER account.',
          type: 'SECURITY',
        },
      })
      .catch((notifErr) => {
        logger.warn(
          `Sign-in notification skipped for ${user.id}: ${(notifErr as Error)?.message || notifErr}`,
        );
      });

    return this.generateAuthResponse(user);
  }

  /**
   * Password-only and OAuth sign-in must never mint tokens for an account that
   * requires a second factor. Those accounts use the dedicated MFA sign-in flow.
   */
  private assertCanSignInWithoutSecondFactor(user: {
    deletedAt?: Date | null;
    is2FAEnabled?: boolean;
  }): void {
    assertUserActive(user);

    if (user.is2FAEnabled) {
      throw new AppError(
        'Two-factor authentication is required for this account. Use the secure sign-in flow.',
        403,
        'MFA_REQUIRED',
      );
    }
  }

  private static rotationCache = new Map<string, { response: LoginResponse; expiresAt: number }>();
  private static inflightRotations = new Map<string, Promise<LoginResponse>>();

  /**
   * Refresh token. Rotation is atomic (one DB claim). Concurrent requests carrying
   * the same token share the in-flight result and the 30s grace cache.
   */
  public async refresh(refreshToken: string): Promise<LoginResponse> {
    if (!refreshToken || typeof refreshToken !== 'string' || refreshToken.trim() === '') {
      throw new AppError('Refresh token is required', 400, 'REFRESH_TOKEN_REQUIRED');
    }

    const token = refreshToken.trim();
    const cacheKey = hashToken(token);

    const cached = AuthService.rotationCache.get(cacheKey);
    if (cached) {
      if (Date.now() < cached.expiresAt) {
        logger.info('Returning recently rotated token from rotation grace window');
        return cached.response;
      }
      AuthService.rotationCache.delete(cacheKey);
    }

    const inflight = AuthService.inflightRotations.get(cacheKey);
    if (inflight) {
      return inflight;
    }

    const work = this.rotateRefreshToken(token);
    AuthService.inflightRotations.set(cacheKey, work);

    try {
      const response = await work;

      AuthService.rotationCache.set(cacheKey, { response, expiresAt: Date.now() + 30000 });

      if (AuthService.rotationCache.size > 500) {
        const now = Date.now();
        for (const [key, entry] of AuthService.rotationCache.entries()) {
          if (entry.expiresAt <= now) {
            AuthService.rotationCache.delete(key);
          }
        }
      }

      return response;
    } finally {
      AuthService.inflightRotations.delete(cacheKey);
    }
  }

  private async rotateRefreshToken(token: string): Promise<LoginResponse> {
    try {
      jwt.verify(token, securityConfig.jwt.refreshSecret, { algorithms: ['HS256'] });
    } catch (err: unknown) {
      if (err instanceof jwt.TokenExpiredError) {
        await this.repo.deleteSessionByToken(token).catch(() => null);
        throw new AppError('Refresh token is expired', 401, 'INVALID_REFRESH_TOKEN');
      }
      throw new AppError('Invalid refresh token signature', 401, 'INVALID_REFRESH_TOKEN');
    }

    const session = await this.repo.consumeSession(token);

    if (!session || session.expiresAt < new Date()) {
      throw new AppError('Refresh token is expired or invalid', 401, 'INVALID_REFRESH_TOKEN');
    }

    const user = await this.repo.findUserById(session.userId);
    if (!user) {
      throw new AppError('User not found', 401, 'USER_NOT_FOUND');
    }

    assertUserActive(user);

    return this.generateAuthResponse(user);
  }

  /** Logout (behaviour unchanged: bumps tokenVersion and clears all sessions). */
  public async logout(refreshToken?: string, userId?: string): Promise<void> {
    if (userId) {
      try {
        await db.user.update({
          where: { id: userId },
          data: { tokenVersion: { increment: 1 } },
        });
        await db.session.deleteMany({
          where: { userId },
        });
      } catch (error) {
        logger.warn(`Failed to update tokenVersion or clear sessions for user ${userId}:`, error);
      }
    } else if (refreshToken) {
      try {
        const session = await this.repo.findSessionByToken(refreshToken);
        if (session && (session as any).userId) {
          const sUserId = (session as any).userId;
          await db.user
            .update({
              where: { id: sUserId },
              data: { tokenVersion: { increment: 1 } },
            })
            .catch(() => null);
          await db.session
            .deleteMany({
              where: { userId: sUserId },
            })
            .catch(() => null);
        } else {
          await this.repo.deleteSessionByToken(refreshToken);
        }
      } catch (error) {
        logger.info('Session cleanup during logout failed or token was already deleted.');
      }
    }
  }

  public async findUserById(id: string) {
    return this.repo.findUserById(id);
  }

  public async findOrCreateGoogleUser(payload: GoogleUserPayload) {
    return this.findOrCreateOAuthUser({
      provider: 'google',
      providerAccountId: payload.googleId,
      email: payload.email,
      fullName: payload.fullName,
      avatarUrl: payload.avatarUrl,
      emailVerified: payload.emailVerified,
    });
  }

  /**
   * Find or create OAuth user (V1, V2, V6).
   * Returns the actual database user (Passport needs it; the controller
   * generates JWTs afterwards).
   */
  public async findOrCreateOAuthUser(payload: OAuthUserPayload) {
    const email = (payload.email || '').trim().toLowerCase();

    if (!email) {
      throw new AppError(
        'OAuth provider did not return an email address',
        400,
        'OAUTH_EMAIL_MISSING',
      );
    }

    if (!payload.providerAccountId) {
      throw new AppError('OAuth provider account ID is missing', 400, 'OAUTH_ACCOUNT_ID_MISSING');
    }

    const existingOAuth = await this.repo.findOAuthAccount(
      payload.provider,
      payload.providerAccountId,
    );

    if (existingOAuth) {
      const existingUser = await this.repo.findUserById(existingOAuth.userId);

      if (!existingUser) {
        throw new AppError('User not found for OAuth account', 404, 'USER_NOT_FOUND');
      }

      this.assertCanSignInWithoutSecondFactor(existingUser);

      logger.info(`Existing OAuth user found: ${email}`);

      return existingUser;
    }

    let user;
    try {
      user = await this.linkOrCreateOAuthUser(payload, email);
    } catch (error) {
      // Lost a race on a unique constraint: retry once.
      if (!isUniqueViolation(error)) throw error;
      user = await this.linkOrCreateOAuthUser(payload, email);
    }

    this.assertCanSignInWithoutSecondFactor(user);

    logger.info(`OAuth user ready: ${email}`);

    return user;
  }

  private async linkOrCreateOAuthUser(payload: OAuthUserPayload, email: string) {
    const providerVerified = payload.emailVerified === true;

    return this.repo.transaction(async (tx) => {
      let user = await this.repo.findUserByEmail(email, tx);

      if (user) {
        assertUserActive(user);

        if (!providerVerified) {
          throw new AppError(
            'The email on this Google account is not verified, so it cannot be linked.',
            403,
            'OAUTH_EMAIL_UNVERIFIED',
          );
        }

        if (!user.isEmailVerified) {
          // The password holder never proved they own this address. The verified
          // Google owner takes over: drop the password and every session/token.
          await this.repo.updateUser(
            user.id,
            {
              passwordHash: null,
              isEmailVerified: true,
              passwordLastChangedAt: new Date(),
              tokenVersion: { increment: 1 },
            },
            tx,
          );
          await tx.session.deleteMany({ where: { userId: user.id } });
          logger.warn(
            `Unverified password account ${user.id} claimed via Google; credentials and sessions revoked.`,
          );
          user = await this.repo.findUserById(user.id, tx);
        }
      } else {
        user = await this.repo.createUser(
          {
            email,
            fullName: payload.fullName?.trim() || email.split('@')[0],
            avatarUrl: payload.avatarUrl || undefined,
            isEmailVerified: providerVerified,
          },
          tx,
        );
      }

      if (!user) {
        throw new AppError('Failed to create or find OAuth user', 500, 'USER_CREATION_FAILED');
      }

      const linkedAccount = await this.repo.findOAuthAccount(
        payload.provider,
        payload.providerAccountId,
        tx,
      );

      if (!linkedAccount) {
        await this.repo.createOAuthAccount(
          {
            provider: payload.provider,
            providerAccountId: payload.providerAccountId,
            user: { connect: { id: user.id } },
          },
          tx,
        );
      }

      return user;
    });
  }

  /**
   * Generate authentication response. Central choke point: every login path
   * (password, OAuth, refresh) ends here, so suspended accounts never get tokens (V2).
   */
  public async generateAuthResponse(user: {
    id: string;
    email: string;
    fullName?: string | null;
    role: string;
    avatarUrl?: string | null;
  }): Promise<LoginResponse> {
    const fullUser =
      'tokenVersion' in user && (user as any).tokenVersion !== undefined
        ? (user as any)
        : await this.repo.findUserById(user.id);

    if (!fullUser) {
      throw new AppError(
        'User not found while generating authentication response',
        404,
        'USER_NOT_FOUND',
      );
    }

    assertUserActive(fullUser);

    const workspaceId = await this.repo.ensureUserWorkspaceAndSettings(fullUser);

    const profile = this.buildProfilePayload(fullUser);

    const payload: AuthTokenPayload = {
      id: fullUser.id,
      email: fullUser.email,
      role: (profile.role as any) || fullUser.role || 'USER',
      workspaceId,
      tokenVersion: (fullUser as any).tokenVersion ?? 0,
    };

    const signOptions: SignOptions = {
      expiresIn: securityConfig.jwt.expiresIn as SignOptions['expiresIn'],
      algorithm: 'HS256',
    };

    const accessToken = jwt.sign(payload, securityConfig.jwt.secret, signOptions);

    const refreshSignOptions: SignOptions = {
      expiresIn: securityConfig.jwt.refreshExpiresIn as SignOptions['expiresIn'],
      algorithm: 'HS256',
    };

    // Random jti: two logins in the same second no longer collide on the unique column (V10).
    const refreshToken = jwt.sign(
      { id: fullUser.id, jti: newJti() },
      securityConfig.jwt.refreshSecret,
      refreshSignOptions,
    );

    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 30);

    // Only the keyed hash is persisted (V9).
    await this.repo.createSession({
      refreshToken: hashToken(refreshToken),
      expiresAt,
      user: {
        connect: {
          id: fullUser.id,
        },
      },
    });

    const fullName = profile.fullName || fullUser.fullName || fullUser.email.split('@')[0];

    const nameParts = fullName.split(/\s+/).filter(Boolean);

    const firstName = profile.firstName || nameParts[0] || '';

    const lastName = profile.lastName || nameParts.slice(1).join(' ') || '';

    return {
      user: {
        id: profile.id || fullUser.id,
        email: profile.email || fullUser.email,
        firstName,
        lastName,
        fullName,
        name: profile.name || fullName,
        role: profile.role || fullUser.role || 'USER',
        avatarUrl: profile.avatarUrl || fullUser.avatarUrl || null,
        bio: profile.bio || null,
        company: profile.company || null,
        timezone: profile.timezone || 'UTC',
        language: profile.language || 'en',
        isEmailVerified: Boolean(profile.isEmailVerified),
        workspaceId,
      },

      tokens: {
        accessToken,
        refreshToken,
        expiresIn: securityConfig.jwt.expiresIn,
      },
    };
  }

  /**
   * Update user profile (V5). Email can no longer be changed here. Re-sending
   * the current address is accepted so existing frontend forms keep working.
   */
  public async updateUserProfile(userId: string, data: ProfileUpdateInput) {
    const current = await this.repo.findUserById(userId);
    if (!current) {
      throw new AppError('User not found', 404, 'USER_NOT_FOUND');
    }

    const requestedEmail = typeof data.email === 'string' ? data.email.trim().toLowerCase() : '';
    if (requestedEmail && requestedEmail !== String(current.email).toLowerCase()) {
      throw new AppError(
        'Changing the account email requires password confirmation and verification of the new address.',
        400,
        'EMAIL_CHANGE_NOT_ALLOWED',
      );
    }

    const updateData: Record<string, unknown> = {};

    if (data.fullName !== undefined && data.fullName !== null) {
      updateData.fullName = String(data.fullName).trim();
    } else if (data.firstName !== undefined || data.lastName !== undefined) {
      const first = data.firstName || '';
      const last = data.lastName || '';
      updateData.fullName = `${first} ${last}`.trim();
    }

    if (data.avatarUrl || data.avatar) {
      updateData.avatarUrl = data.avatarUrl || data.avatar;
    }

    if (data.bio !== undefined) updateData.bio = data.bio;
    if (data.company !== undefined) updateData.company = data.company;
    if (data.phone !== undefined) updateData.phone = data.phone;
    if (data.timezone !== undefined) updateData.timezone = data.timezone;
    if (data.language !== undefined) updateData.language = data.language;

    return this.repo.updateUser(userId, updateData);
  }
}

export const authService = new AuthService();