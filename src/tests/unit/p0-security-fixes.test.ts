import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import express, { Express } from 'express';
import http from 'node:http';
import path from 'node:path';
import jwt from 'jsonwebtoken';
import type { Request, Response } from 'express';
import { aiRoutes } from '../../routes/ai.routes.js';
import { healthRoutes } from '../../routes/health.routes.js';
import { securityConfig } from '../../config/index.js';
import { db } from '../../database/client.js';
import { LocalStorage } from '../../storage/LocalStorage.js';
import { SupabaseStorage } from '../../storage/SupabaseStorage.js';
import { redactSecret, parseDatabaseConnectionParams } from '../../../scripts/backup.js';
import { verifyAndReconcileRestore } from '../../../scripts/restore.js';
import { diagnosticController } from '../../modules/ai/observability/diagnostic.controller.js';
import { executionRepository } from '../../modules/ai/execution/execution-repository.js';
import { LlamaCppEmbeddingModel, createEmbeddingModel } from '../../modules/ai/rag/embeddings/embedding-model.js';
import { validateEnv } from '../../config/env.js';

describe('P0 Security Fixes Verification', () => {
  let app: Express;
  let server: http.Server;
  let baseUrl: string;
  let userToken: string;
  let adminToken: string;

  const userId = '11111111-1111-4111-8111-111111111111';
  const adminId = '22222222-2222-4222-8222-222222222222';

  beforeAll(async () => {
    app = express();
    app.use(express.json());
    app.use('/api/v1/ai', aiRoutes);
    app.use('/api/v1/health', healthRoutes);

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address() as { port: number };
        baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;
        resolve();
      });
    });

    userToken = jwt.sign(
      { id: userId, email: 'user@aether.internal', role: 'USER', tokenVersion: 0 },
      securityConfig.jwt.secret,
      { expiresIn: '1h' },
    );

    adminToken = jwt.sign(
      { id: adminId, email: 'admin@aether.internal', role: 'ADMIN', tokenVersion: 0 },
      securityConfig.jwt.secret,
      { expiresIn: '1h' },
    );

    vi.spyOn((db as any).user, 'findUnique').mockImplementation(async ({ where }: any) => {
      if (where?.id === userId || where?.id === adminId) {
        return { id: where.id, tokenVersion: 0, deletedAt: null };
      }
      return null;
    });
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  describe('Internal AI & Health Endpoint Access Control', () => {
    it('blocks unauthenticated and USER access to GET /ai/internal/metrics; allows ADMIN', async () => {
      const rAnon = await fetch(`${baseUrl}/ai/internal/metrics`);
      expect(rAnon.status).toBe(401);

      const rUser = await fetch(`${baseUrl}/ai/internal/metrics`, {
        headers: { Authorization: `Bearer ${userToken}` },
      });
      expect(rUser.status).toBe(403);

      const rAdmin = await fetch(`${baseUrl}/ai/internal/metrics`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(rAdmin.status).toBe(200);
    });

    it('blocks unauthenticated and USER access to GET /ai/internal/health', async () => {
      const rAnon = await fetch(`${baseUrl}/ai/internal/health`);
      expect(rAnon.status).toBe(401);

      const rUser = await fetch(`${baseUrl}/ai/internal/health`, {
        headers: { Authorization: `Bearer ${userToken}` },
      });
      expect(rUser.status).toBe(403);
    });

    it('blocks unauthenticated and USER access to GET /health/email; allows ADMIN', async () => {
      const rAnon = await fetch(`${baseUrl}/health/email`);
      expect(rAnon.status).toBe(401);

      const rUser = await fetch(`${baseUrl}/health/email`, {
        headers: { Authorization: `Bearer ${userToken}` },
      });
      expect(rUser.status).toBe(403);

      const rAdmin = await fetch(`${baseUrl}/health/email`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(rAdmin.status).toBe(200);
    });
  });

  describe('DiagnosticController Admin Role Case Fix', () => {
    it('allows uppercase ADMIN role to inspect another user trace while denying USER', async () => {
      const exec = await executionRepository.createExecution({
        id: 'exec_p0_admin_trace_check',
        planId: 'plan_p0',
        planVersion: 1,
        planHash: 'hash_p0',
        correlationId: 'corr_p0_trace',
        userId: 'owner_p0_user',
        status: 'COMPLETED',
        totalSteps: 1,
        completedStepsCount: 1,
        failedStepsCount: 0,
        completedStepIds: ['step_1'],
        failedStepIds: [],
        blockedStepIds: [],
        replanningRequired: false,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      const invoke = async (id: string, role: string) => {
        let code = 0;
        let body: any = null;
        const req = { params: { id: exec.id }, user: { id, role } } as unknown as Request;
        const res = {
          status(c: number) {
            code = c;
            return this;
          },
          json(b: any) {
            body = b;
            return this;
          },
        } as unknown as Response;
        await diagnosticController.getExecutionTrace(req, res);
        return { code, body };
      };

      const userRes = await invoke('other_regular_user', 'USER');
      expect([403, 404]).toContain(userRes.code);
      expect(userRes.body.success).toBe(false);

      // Note: executionRepository.findById may scope by userId; stub findById to verify controller role check directly
      const findSpy = vi.spyOn(executionRepository, 'findById').mockResolvedValue(exec as any);
      try {
        const deniedRes = await invoke('other_regular_user', 'USER');
        expect(deniedRes.code).toBe(403);

        const adminRes = await invoke(adminId, 'ADMIN');
        expect(adminRes.code).toBe(200);
        expect(adminRes.body.success).toBe(true);
      } finally {
        findSpy.mockRestore();
      }
    });
  });

  describe('LocalStorage Path Traversal Containment', () => {
    it('rejects traversal, null bytes, and absolute paths on getBuffer/delete', async () => {
      const ls = new LocalStorage();
      await expect(ls.getBuffer('../../etc/passwd', 'default')).rejects.toThrow();
      await expect(ls.getBuffer('file.txt', '../outside')).rejects.toThrow();
      await expect(ls.getBuffer(path.resolve('/etc/passwd'), 'default')).rejects.toThrow();
      await expect(ls.getBuffer('bad\0name.txt', 'default')).rejects.toThrow();
      await expect(ls.delete('../../secret.txt', 'default')).rejects.toThrow();
      await expect(ls.upload(Buffer.from('x'), '../../escape.txt', 'default')).rejects.toThrow();
    });
  });

  describe('Embedding Model Auth Headers', () => {
    it('sends X-Aether-Model-Key and Bearer Authorization on embed and health checks when configured', async () => {
      const captured: Array<{ url: string; headers: Record<string, string> }> = [];
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async (input: any, init?: any) => {
        captured.push({ url: String(input), headers: (init?.headers || {}) as Record<string, string> });
        return new Response(JSON.stringify({ embedding: [0.1, 0.2, 0.3] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch;

      try {
        const model = createEmbeddingModel(
          {
            provider: 'llamacpp',
            modelId: 'bge-small-en-v1.5',
            dimensions: 3,
            batchSize: 1,
            cacheEnabled: false,
            cacheTTLMs: 1000,
            cacheMaxSize: 10,
          },
          'https://model.example.com/',
          'embed-secret-key-xyz',
        )!;

        const res = await model.embed('hello');
        expect(res.ok).toBe(true);
        expect(captured[0]?.url).toBe('https://model.example.com/embedding');
        expect(captured[0]?.headers['X-Aether-Model-Key']).toBe('embed-secret-key-xyz');
        expect(captured[0]?.headers['Authorization']).toBe('Bearer embed-secret-key-xyz');

        const avail = await model.isAvailable();
        expect(avail).toBe(true);
        expect(captured[1]?.url).toBe('https://model.example.com/health');
        expect(captured[1]?.headers['X-Aether-Model-Key']).toBe('embed-secret-key-xyz');
        expect(captured[1]?.headers['Authorization']).toBe('Bearer embed-secret-key-xyz');
      } finally {
        globalThis.fetch = origFetch;
      }
    });

    it('omits auth headers when AETHER_MODEL_API_KEY is unset', async () => {
      const captured: Array<Record<string, string>> = [];
      const origFetch = globalThis.fetch;
      const origKey = process.env['AETHER_MODEL_API_KEY'];
      delete process.env['AETHER_MODEL_API_KEY'];
      globalThis.fetch = (async (_input: any, init?: any) => {
        captured.push((init?.headers || {}) as Record<string, string>);
        return new Response(JSON.stringify({ embedding: [0.5] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch;

      try {
        const model = new LlamaCppEmbeddingModel('https://model.example.com', 1);
        const res = await model.embed('test');
        expect(res.ok).toBe(true);
        expect(captured[0]?.['Authorization']).toBeUndefined();
        expect(captured[0]?.['X-Aether-Model-Key']).toBeUndefined();
      } finally {
        globalThis.fetch = origFetch;
        if (origKey !== undefined) process.env['AETHER_MODEL_API_KEY'] = origKey;
      }
    });
  });

  describe('Canonical Model URL Resolution & Production Validation', () => {
    const keys = [
      'NODE_ENV',
      'DATABASE_URL',
      'JWT_SECRET',
      'JWT_REFRESH_SECRET',
      'SESSION_SECRET',
      'CORS_ORIGIN',
      'AETHER_MODEL_BASE_URL',
      'AETHER_MODEL_URL',
      'ALLOW_LOCAL_MODEL_IN_PROD',
    ] as const;

    const withProdEnv = (overrides: Record<string, string | undefined>, fn: () => void) => {
      const saved: Record<string, string | undefined> = {};
      for (const k of keys) saved[k] = process.env[k];
      process.env.NODE_ENV = 'production';
      process.env.DATABASE_URL = 'postgresql://u:p@db.example.com:5432/db';
      process.env.JWT_SECRET = 'prod-test-jwt-secret-0123456789abcdef0123456789';
      process.env.JWT_REFRESH_SECRET = 'prod-test-ref-secret-fedcba9876543210fedcba987654';
      process.env.SESSION_SECRET = 'prod-test-ses-secret-aaaabbbbccccddddeeeeffff0000';
      process.env.CORS_ORIGIN = 'https://aether-fro-lime.vercel.app';
      delete process.env.AETHER_MODEL_BASE_URL;
      delete process.env.AETHER_MODEL_URL;
      process.env.ALLOW_LOCAL_MODEL_IN_PROD = 'false';
      for (const [k, v] of Object.entries(overrides)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      try {
        fn();
      } finally {
        for (const k of keys) {
          if (saved[k] === undefined) delete process.env[k];
          else process.env[k] = saved[k];
        }
      }
    };

    it('accepts ONLY AETHER_MODEL_BASE_URL in production and normalizes both URL fields', () => {
      withProdEnv({ AETHER_MODEL_BASE_URL: 'https://model-svc.onrender.com/' }, () => {
        const cfg = validateEnv();
        expect(cfg.AETHER_MODEL_BASE_URL).toBe('https://model-svc.onrender.com');
        expect(cfg.AETHER_MODEL_URL).toBe('https://model-svc.onrender.com');
      });
    });

    it('accepts ONLY AETHER_MODEL_URL in production and normalizes both URL fields', () => {
      withProdEnv({ AETHER_MODEL_URL: 'https://model-svc.onrender.com/' }, () => {
        const cfg = validateEnv();
        expect(cfg.AETHER_MODEL_BASE_URL).toBe('https://model-svc.onrender.com');
        expect(cfg.AETHER_MODEL_URL).toBe('https://model-svc.onrender.com');
      });
    });

    it('rejects conflicting AETHER_MODEL_BASE_URL and AETHER_MODEL_URL', () => {
      withProdEnv(
        {
          AETHER_MODEL_BASE_URL: 'https://model-a.onrender.com',
          AETHER_MODEL_URL: 'https://model-b.onrender.com',
        },
        () => {
          expect(() => validateEnv()).toThrow(/Conflicting model endpoints/);
        },
      );
    });

    it('rejects localhost default when neither URL var is set in production', () => {
      withProdEnv({}, () => {
        expect(() => validateEnv()).toThrow(/local model endpoint in production/);
      });
    });

    it('rejects explicit localhost AETHER_MODEL_BASE_URL in production', () => {
      withProdEnv({ AETHER_MODEL_BASE_URL: 'http://localhost:5002' }, () => {
        expect(() => validateEnv()).toThrow(/AETHER_MODEL_BASE_URL points to a local model endpoint/);
      });
    });
  });

  describe('Production Test Safety Guards (Supabase Storage)', () => {
    it('forces STORAGE_DRIVER=local during Vitest runs and blocks live Supabase Storage calls', async () => {
      expect(process.env.STORAGE_DRIVER).toBe('local');
      expect(process.env.ALLOW_LIVE_SUPABASE_IN_TESTS).not.toBe('true');

      const sb = new SupabaseStorage();
      await expect(
        sb.upload(Buffer.from('x'), 'test/blocked.txt', 'text/plain', 'aether-uploads'),
      ).rejects.toThrow(/TEST_SAFETY_GUARD/);
      await expect(sb.delete('test/blocked.txt', 'aether-uploads')).rejects.toThrow(
        /TEST_SAFETY_GUARD/,
      );
      await expect(sb.download('test/blocked.txt', 'aether-uploads')).rejects.toThrow(
        /TEST_SAFETY_GUARD/,
      );
    });
  });

  describe('Backup & Restore Safety Fixes (R-01, R-02, R-03)', () => {
    it('R-01: redacts passwords containing regex metacharacters in both raw and URI-encoded forms', () => {
      const trickyPw = 'p@ss+word*?(1)[2]$3\\4';
      const encoded = encodeURIComponent(trickyPw);
      const rawLog = `pg_dump failed for ${trickyPw} and url=${encoded}`;
      const sanitized = redactSecret(rawLog, trickyPw);
      expect(sanitized).not.toContain(trickyPw);
      expect(sanitized).not.toContain(encoded);
      expect(sanitized).toBe('pg_dump failed for ***REDACTED*** and url=***REDACTED***');
    });

    it('R-02: fails closed when live restore omits targetDatabaseUrl', async () => {
      await expect(
        verifyAndReconcileRestore('./nonexistent-dir', {
          isDryRun: false,
          confirmNonProduction: true,
        }),
      ).rejects.toThrow(/RESTORE_ABORTED: targetDatabaseUrl is required/);
    });

    it('R-03: parses DATABASE_URL containing unencoded @ in password without throwing', () => {
      const params = parseDatabaseConnectionParams(
        'postgresql://testuser:my@weird@pass@db.example.com:5432/testdb?sslmode=require',
      );
      expect(params.user).toBe('testuser');
      expect(params.password).toBe('my@weird@pass');
      expect(params.host).toBe('db.example.com');
      expect(params.port).toBe('5432');
      expect(params.database).toBe('testdb');
      expect(params.sslmode).toBe('require');
    });
  });
});
