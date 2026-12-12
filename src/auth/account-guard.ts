import { AppError } from '../middleware/error.middleware';

export interface SuspendableUser {
  deletedAt?: Date | null;
}

export const isSuspended = (user?: SuspendableUser | null): boolean => Boolean(user?.deletedAt);

export function assertUserActive(user?: SuspendableUser | null): void {
  if (isSuspended(user)) {
    throw new AppError(
      'This account has been suspended. Please contact support.',
      403,
      'ACCOUNT_SUSPENDED',
    );
  }
}