import { Router } from 'express';
import { authController } from './auth.controller';
import { validate } from '../../middleware/validation.middleware';
import { authenticate, optionalAuthenticate } from '../../middleware/auth.middleware';
import {
  loginRateLimiters,
  registerRateLimiter,
  accountActionRateLimiter,
} from '../../middleware/rateLimit.middleware';
import {
  registerSchema,
  loginSchema,
  refreshTokenSchema,
  updateProfileSchema,
} from '../../validators/auth.validator';

const router = Router();

router.post('/register', registerRateLimiter, validate(registerSchema), authController.register);
router.post('/login', ...loginRateLimiters, validate(loginSchema), authController.login);
router.post('/refresh', validate(refreshTokenSchema), authController.refreshToken);
router.post('/logout', optionalAuthenticate, authController.logout);

router.get('/me', authenticate, authController.getProfile);
router.get('/profile', authenticate, authController.getProfile);
router.put(
  '/profile',
  authenticate,
  accountActionRateLimiter,
  validate(updateProfileSchema),
  authController.updateProfile,
);
router.patch(
  '/profile',
  authenticate,
  accountActionRateLimiter,
  validate(updateProfileSchema),
  authController.updateProfile,
);

// Google OAuth routes
router.get('/google', authController.googleAuth);
router.get('/google/callback', authController.googleCallback);

export const authModuleRoutes: Router = router;