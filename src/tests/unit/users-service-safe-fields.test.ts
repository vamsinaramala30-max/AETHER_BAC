import { describe, it, expect, vi, beforeEach } from 'vitest';
import { UsersService } from '../../modules/users/users.service';
import { UsersRepository } from '../../modules/users/users.repository';

const fullUser: any = {
  id: '55555555-5555-4555-8555-555555555555',
  email: 'u@x.com',
  fullName: 'Ada Lovelace',
  role: 'USER',
  passwordHash: 'hash',
  twoFactorSecret: 'SECRET',
  twoFactorRecoveryCodes: ['code'],
  tokenVersion: 3,
  createdAt: new Date(),
  updatedAt: new Date(),
};

describe('UsersService', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('never returns secrets', async () => {
    vi.spyOn(UsersRepository.prototype, 'findById').mockResolvedValue(fullUser);
    const result = await new UsersService().getUserById(fullUser.id);
    for (const key of ['passwordHash', 'twoFactorSecret', 'twoFactorRecoveryCodes', 'tokenVersion']) {
      expect(result).not.toHaveProperty(key);
    }
    expect(result.email).toBe('u@x.com');
  });

  it('maps firstName/lastName onto fullName', async () => {
    vi.spyOn(UsersRepository.prototype, 'findById').mockResolvedValue(fullUser);
    const update = vi.spyOn(UsersRepository.prototype, 'update').mockResolvedValue({
      ...fullUser,
      fullName: 'Ada King',
    });
    await new UsersService().updateUser(fullUser.id, { lastName: 'King' });
    expect(update).toHaveBeenCalledWith(fullUser.id, { fullName: 'Ada King' });
  });
});