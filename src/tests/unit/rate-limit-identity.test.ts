import { describe, it, expect } from 'vitest';
import type { Request } from 'express';
import { resolveTrustProxy } from '../../config/trustProxy';
import { createIdentityResolver } from '../../middleware/rateLimitIdentity';

const USER_ID = '3f2b8c1e-5d4a-4b6f-8a9c-1d2e3f4a5b6c';

const fakeRequest = (authorization?: string, ip = '203.0.113.7'): Request =>
  ({ ip, headers: authorization ? { authorization } : {}, socket: { remoteAddress: ip } }) as unknown as Request;

describe('resolveTrustProxy', () => {
  it('trusts one hop on Render when TRUST_PROXY is not set', () => {
    expect(resolveTrustProxy(undefined, { RENDER: 'true' })).toBe(1);
    expect(resolveTrustProxy('', { RENDER: 'true' })).toBe(1);
  });

  it('does not trust any proxy off Render when TRUST_PROXY is not set', () => {
    expect(resolveTrustProxy(undefined, {})).toBe(false);
  });

  it('lets an explicit setting win over the Render default', () => {
    expect(resolveTrustProxy('0', { RENDER: 'true' })).toBe(false);
    expect(resolveTrustProxy('false', { RENDER: 'true' })).toBe(false);
    expect(resolveTrustProxy('2', { RENDER: 'true' })).toBe(2);
    expect(resolveTrustProxy('10.0.0.0/8', {})).toBe('10.0.0.0/8');
  });

  it('rejects TRUST_PROXY=true because clients could spoof their IP', () => {
    expect(() => resolveTrustProxy('true', {})).toThrow(/X-Forwarded-For/);
  });
});

describe('createIdentityResolver', () => {
  const resolve = createIdentityResolver((token) => {
    if (token === 'valid') return { id: USER_ID };
    if (token === 'mfa') return { id: USER_ID, purpose: 'mfa' };
    if (token === 'bad-id') return { id: 'not-a-uuid' };
    throw new Error('invalid token');
  });

  it('counts a signed-in user by user id, not by IP', () => {
    const a = resolve(fakeRequest('Bearer valid', '198.51.100.1'));
    const b = resolve(fakeRequest('Bearer valid', '198.51.100.99'));
    expect(a).toEqual({ key: `user_${USER_ID}`, authenticated: true });
    expect(b.key).toBe(a.key);
  });

  it('falls back to the IP address when there is no token', () => {
    expect(resolve(fakeRequest())).toEqual({ key: 'ip_203.0.113.7', authenticated: false });
  });

  it('falls back to the IP address for invalid, expired or forged tokens', () => {
    expect(resolve(fakeRequest('Bearer forged')).authenticated).toBe(false);
    expect(resolve(fakeRequest('Bearer ')).authenticated).toBe(false);
    expect(resolve(fakeRequest('Basic abc')).authenticated).toBe(false);
  });

  it('does not let purpose-scoped tokens or non-UUID ids choose a counter', () => {
    expect(resolve(fakeRequest('Bearer mfa')).authenticated).toBe(false);
    expect(resolve(fakeRequest('Bearer bad-id')).authenticated).toBe(false);
  });

  it('ignores oversized tokens without verifying them', () => {
    const verify = () => {
      throw new Error('should not be called');
    };
    const resolveOversized = createIdentityResolver(verify);
    expect(resolveOversized(fakeRequest(`Bearer ${'a'.repeat(5000)}`)).authenticated).toBe(false);
  });

  it('verifies a token once per request', () => {
    let calls = 0;
    const counting = createIdentityResolver(() => {
      calls += 1;
      return { id: USER_ID };
    });
    const req = fakeRequest('Bearer valid');
    counting(req);
    counting(req);
    expect(calls).toBe(1);
  });
});import { describe, it, expect } from 'vitest';
import type { Request } from 'express';
import { resolveTrustProxy } from '../../config/trustProxy';
import { createIdentityResolver } from '../../middleware/rateLimitIdentity';

const USER_ID = '3f2b8c1e-5d4a-4b6f-8a9c-1d2e3f4a5b6c';

const fakeRequest = (authorization?: string, ip = '203.0.113.7'): Request =>
  ({ ip, headers: authorization ? { authorization } : {}, socket: { remoteAddress: ip } }) as unknown as Request;

describe('resolveTrustProxy', () => {
  it('trusts one hop on Render when TRUST_PROXY is not set', () => {
    expect(resolveTrustProxy(undefined, { RENDER: 'true' })).toBe(1);
    expect(resolveTrustProxy('', { RENDER: 'true' })).toBe(1);
  });

  it('does not trust any proxy off Render when TRUST_PROXY is not set', () => {
    expect(resolveTrustProxy(undefined, {})).toBe(false);
  });

  it('lets an explicit setting win over the Render default', () => {
    expect(resolveTrustProxy('0', { RENDER: 'true' })).toBe(false);
    expect(resolveTrustProxy('false', { RENDER: 'true' })).toBe(false);
    expect(resolveTrustProxy('2', { RENDER: 'true' })).toBe(2);
    expect(resolveTrustProxy('10.0.0.0/8', {})).toBe('10.0.0.0/8');
  });

  it('rejects TRUST_PROXY=true because clients could spoof their IP', () => {
    expect(() => resolveTrustProxy('true', {})).toThrow(/X-Forwarded-For/);
  });
});

describe('createIdentityResolver', () => {
  const resolve = createIdentityResolver((token) => {
    if (token === 'valid') return { id: USER_ID };
    if (token === 'mfa') return { id: USER_ID, purpose: 'mfa' };
    if (token === 'bad-id') return { id: 'not-a-uuid' };
    throw new Error('invalid token');
  });

  it('counts a signed-in user by user id, not by IP', () => {
    const a = resolve(fakeRequest('Bearer valid', '198.51.100.1'));
    const b = resolve(fakeRequest('Bearer valid', '198.51.100.99'));
    expect(a).toEqual({ key: `user_${USER_ID}`, authenticated: true });
    expect(b.key).toBe(a.key);
  });

  it('falls back to the IP address when there is no token', () => {
    expect(resolve(fakeRequest())).toEqual({ key: 'ip_203.0.113.7', authenticated: false });
  });

  it('falls back to the IP address for invalid, expired or forged tokens', () => {
    expect(resolve(fakeRequest('Bearer forged')).authenticated).toBe(false);
    expect(resolve(fakeRequest('Bearer ')).authenticated).toBe(false);
    expect(resolve(fakeRequest('Basic abc')).authenticated).toBe(false);
  });

  it('does not let purpose-scoped tokens or non-UUID ids choose a counter', () => {
    expect(resolve(fakeRequest('Bearer mfa')).authenticated).toBe(false);
    expect(resolve(fakeRequest('Bearer bad-id')).authenticated).toBe(false);
  });

  it('ignores oversized tokens without verifying them', () => {
    const verify = () => {
      throw new Error('should not be called');
    };
    const resolveOversized = createIdentityResolver(verify);
    expect(resolveOversized(fakeRequest(`Bearer ${'a'.repeat(5000)}`)).authenticated).toBe(false);
  });

  it('verifies a token once per request', () => {
    let calls = 0;
    const counting = createIdentityResolver(() => {
      calls += 1;
      return { id: USER_ID };
    });
    const req = fakeRequest('Bearer valid');
    counting(req);
    counting(req);
    expect(calls).toBe(1);
  });
});