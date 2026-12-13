import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';

const sha256 = (value: string): Buffer => crypto.createHash('sha256').update(value).digest();

/**
 * Guards the Prometheus /metrics endpoint.
 *
 * - METRICS_TOKEN set: the caller must send `Authorization: Bearer <METRICS_TOKEN>`.
 * - METRICS_TOKEN not set in production: the endpoint behaves as if it does not exist (404),
 *   so operational data is never public by accident.
 * - METRICS_TOKEN not set outside production: open, for local development and tests.
 *
 * The comparison hashes both values first, so it takes constant time whatever the lengths.
 */
export const requireMetricsToken = (req: Request, res: Response, next: NextFunction): void => {
  const expected = process.env.METRICS_TOKEN?.trim();

  if (!expected) {
    if (process.env.NODE_ENV === 'production') {
      res.status(404).json({ error: 'Endpoint not found or module uninitialized' });
      return;
    }
    next();
    return;
  }

  const header = req.headers.authorization;
  const supplied = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7).trim() : '';

  if (!crypto.timingSafeEqual(sha256(supplied), sha256(expected))) {
    res.setHeader('WWW-Authenticate', 'Bearer');
    res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Valid metrics token required.' } });
    return;
  }

  next();
};