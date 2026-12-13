import { describe, it, expect, afterEach } from 'vitest';
import type { Request, Response } from 'express';
import { requireMetricsToken } from '../../middleware/metricsAccess.middleware';

const original = { token: process.env.METRICS_TOKEN, nodeEnv: process.env.NODE_ENV };

afterEach(() => {
  if (original.token === undefined) delete process.env.METRICS_TOKEN;
  else process.env.METRICS_TOKEN = original.token;
  process.env.NODE_ENV = original.nodeEnv;
});

const run = (authorization?: string) => {
  const result: { status?: number; next: boolean; headers: Record<string, string> } = { next: false, headers: {} };
  const req = { headers: authorization ? { authorization } : {} } as unknown as Request;
  const res = {
    status(code: number) {
      result.status = code;
      return this;
    },
    json() {
      return this;
    },
    setHeader(name: string, value: string) {
      result.headers[name] = value;
    },
  } as unknown as Response;
  requireMetricsToken(req, res, () => {
    result.next = true;
  });
  return result;
};

describe('requireMetricsToken', () => {
  it('hides the endpoint (404) in production when no token is configured', () => {
    delete process.env.METRICS_TOKEN;
    process.env.NODE_ENV = 'production';
    expect(run()).toMatchObject({ status: 404, next: false });
  });

  it('stays open outside production when no token is configured', () => {
    delete process.env.METRICS_TOKEN;
    process.env.NODE_ENV = 'test';
    expect(run().next).toBe(true);
  });

  it('rejects a missing or wrong token with 401', () => {
    process.env.METRICS_TOKEN = 'correct-token';
    process.env.NODE_ENV = 'production';
    expect(run()).toMatchObject({ status: 401, next: false });
    expect(run('Bearer wrong-token')).toMatchObject({ status: 401, next: false });
    expect(run('correct-token')).toMatchObject({ status: 401, next: false });
  });

  it('allows the correct bearer token', () => {
    process.env.METRICS_TOKEN = 'correct-token';
    process.env.NODE_ENV = 'production';
    expect(run('Bearer correct-token').next).toBe(true);
  });
});