import { Request, Response, NextFunction } from 'express';
import { z, ZodError } from 'zod';

export const validateEventPayload = (schema: z.ZodType) => {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      req.body = await schema.parseAsync(req.body);
      next();
    } catch (error) {
      if (error instanceof ZodError) {
        res.status(400).json({ error: 'Invalid event metadata', details: error.issues });
        return;
      }
      next(error);
    }
  };
};
