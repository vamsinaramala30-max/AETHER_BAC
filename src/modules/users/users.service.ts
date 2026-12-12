import { User } from '@prisma/client';
import { UsersRepository } from './users.repository';
import { AppError } from '../../middleware/error.middleware';

const SAFE_USER_FIELDS = [
  'id',
  'email',
  'username',
  'fullName',
  'avatarUrl',
  'bio',
  'phone',
  'company',
  'timezone',
  'language',
  'country',
  'role',
  'isEmailVerified',
  'is2FAEnabled',
  'lastLoginAt',
  'passwordLastChangedAt',
  'createdAt',
  'updatedAt',
  'deletedAt',
] as const satisfies readonly (keyof User)[];

export type SafeUser = Pick<User, (typeof SAFE_USER_FIELDS)[number]>;

/** Explicit allow-list: secrets (password hash, 2FA secret/codes, tokenVersion) can never leak. */
export function toSafeUser(user: User): SafeUser {
  const safe: Partial<SafeUser> = {};
  for (const key of SAFE_USER_FIELDS) {
    (safe as Record<string, unknown>)[key] = user[key];
  }
  return safe as SafeUser;
}

export interface UpdateUserInput {
  firstName?: string;
  lastName?: string;
  avatarUrl?: string;
}

export class UsersService {
  private repo: UsersRepository;

  constructor() {
    this.repo = new UsersRepository();
  }

  public async getUserById(id: string) {
    const user = await this.repo.findById(id);
    if (!user) {
      throw new AppError('User not found', 404, 'USER_NOT_FOUND');
    }
    return toSafeUser(user);
  }

  public async updateUser(id: string, data: UpdateUserInput) {
    const current = await this.getUserById(id);

    const update: { fullName?: string; avatarUrl?: string } = {};

    if (data.firstName !== undefined || data.lastName !== undefined) {
      const parts = (current.fullName ?? '').split(/\s+/).filter(Boolean);
      const first = data.firstName ?? parts[0] ?? '';
      const last = data.lastName ?? parts.slice(1).join(' ');
      update.fullName = `${first} ${last}`.trim();
    }

    if (data.avatarUrl !== undefined) {
      update.avatarUrl = data.avatarUrl;
    }

    if (Object.keys(update).length === 0) {
      return current;
    }

    const updated = await this.repo.update(id, update);
    return toSafeUser(updated);
  }

  public async deleteUser(id: string) {
    await this.getUserById(id);
    await this.repo.delete(id);
  }

  public async listUsers(page: number = 1, limit: number = 20) {
    const safePage = Math.max(1, Math.floor(page) || 1);
    const safeLimit = Math.min(100, Math.max(1, Math.floor(limit) || 20));
    const skip = (safePage - 1) * safeLimit;
    const { users, total } = await this.repo.findAllPaginated(skip, safeLimit);
    return { users: users.map(toSafeUser), total, page: safePage, limit: safeLimit };
  }
}