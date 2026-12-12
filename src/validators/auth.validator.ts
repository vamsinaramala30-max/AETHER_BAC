import { z } from 'zod';

export const registerSchema = z.object({
  body: z.object({
    email: z.string().email('Invalid email address format'),
    password: z
      .string()
      .min(8, 'Password must be at least 8 characters long')
      .max(100, 'Password is too long'),
    firstName: z.string().min(1, 'First name is required').trim(),
    lastName: z.string().min(1, 'Last name is required').trim(),
  }),
});

export const loginSchema = z.object({
  body: z.object({
    email: z.string().email('Invalid email address format'),
    password: z.string().min(1, 'Password is required'),
  }),
});

export const refreshTokenSchema = z.object({
  body: z.object({
    refreshToken: z.string().min(1, 'Refresh token is required'),
  }),
});

// Existing forms may send '' or null for untouched fields; those are tolerated.
const optionalText = (max: number) =>
  z.union([z.string().trim().max(max), z.null()]).optional();

const optionalHttpUrl = z
  .union([
    z
      .string()
      .trim()
      .max(2048)
      .url()
      .refine((value) => /^https?:\/\//i.test(value), 'Only http(s) URLs are allowed'),
    z.literal(''),
    z.null(),
  ])
  .optional();

export const updateProfileSchema = z.object({
  body: z.object({
    fullName: optionalText(120),
    firstName: optionalText(60),
    lastName: optionalText(60),
    // Accepted only so an unchanged address can be re-sent; the service rejects real changes.
    email: z.union([z.string().trim().email(), z.literal(''), z.null()]).optional(),
    avatarUrl: optionalHttpUrl,
    avatar: optionalHttpUrl,
    bio: optionalText(1000),
    company: optionalText(120),
    phone: optionalText(40),
    timezone: optionalText(64),
    language: optionalText(16),
  }),
});