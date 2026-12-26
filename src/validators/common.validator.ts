import { z } from 'zod';

export const uuidParamSchema = z.object({
  params: z.object({
    id: z.string().uuid('Invalid UUID format provided for identifier.'),
  }),
});

export const paginationQuerySchema = z.object({
  query: z.object({
    page: z
      .string()
      .default('1')
      .pipe(z.string().regex(/^\d+$/))
      .transform((v) => parseInt(v, 10)),
    limit: z
      .string()
      .default('20')
      .pipe(z.string().regex(/^\d+$/))
      .transform((v) => parseInt(v, 10)),
    search: z.string().optional(),
    sortBy: z.string().optional(),
    sortOrder: z.enum(['asc', 'desc']).default('desc'),
  }),
});
