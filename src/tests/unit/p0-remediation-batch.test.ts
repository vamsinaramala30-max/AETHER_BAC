import { describe, it, expect } from 'vitest';
import { createAutomationSchema } from '../../modules/automation/automation.validator';
import { chatSchema } from '../../validators/ai.validator';
import { paginationQuerySchema } from '../../validators/common.validator';
import { UpdateWidgetConfigSchema } from '../../modules/home/widgets/widgets.dto';
import { DateRangeDtoSchema } from '../../modules/analytics/dto/DateRangeDto';
import { ExportAnalyticsDtoSchema } from '../../modules/analytics/dto/ExportAnalyticsDto';
import { AIRecommendationDtoSchema } from '../../modules/analytics/dto/AIRecommendationDto';
import { ExecuteQuickActionSchema } from '../../modules/home/quick-actions/quick-actions.dto';
import { validate } from '../../middleware/validation.middleware';
import { upload } from '../../middleware/upload.middleware';

describe('P0 Remediation Batch — Zod v4, Array Caps & Multer 2.x', () => {
  it('enforces Zod v4 .max() array bounds on automation nodes/actions', () => {
    const tooManyNodes = Array.from({ length: 201 }, (_, i) => ({ id: i }));
    const res = createAutomationSchema.safeParse({
      body: { name: 'test', trigger: 'manual', actions: [], nodes: tooManyNodes },
    });
    expect(res.success).toBe(false);

    const tooManyActions = Array.from({ length: 101 }, (_, i) => ({ id: i }));
    const res2 = createAutomationSchema.safeParse({
      body: { name: 'test', trigger: 'manual', actions: tooManyActions },
    });
    expect(res2.success).toBe(false);

    const ok = createAutomationSchema.safeParse({
      body: { name: 'valid', trigger: 'manual', actions: [{ type: 'notify' }], nodes: [{ id: 1 }], triggerConfig: { k: 'v' } },
    });
    expect(ok.success).toBe(true);
  });

  it('enforces Zod v4 .max() array bounds on chat messages and widgets', () => {
    const tooManyMsgs = Array.from({ length: 201 }, () => ({ role: 'user', content: 'hi' }));
    expect(chatSchema.safeParse({ body: { messages: tooManyMsgs } }).success).toBe(false);

    const tooManyWidgets = Array.from({ length: 101 }, (_, i) => ({
      id: String(i),
      widgetKey: 'k',
      title: 't',
      enabled: true,
      order: i,
    }));
    expect(UpdateWidgetConfigSchema.safeParse({ widgets: tooManyWidgets }).success).toBe(false);
  });

  it('preserves pagination defaults and analytics DTO enum/preprocess behavior in Zod v4', () => {
    const p = paginationQuerySchema.parse({ query: {} });
    expect(p.query.page).toBe(1);
    expect(p.query.limit).toBe(20);
    expect(p.query.sortOrder).toBe('desc');

    const dr = DateRangeDtoSchema.parse({});
    expect(dr.preset).toBeDefined();

    const ex = ExportAnalyticsDtoSchema.parse({ includeGoals: 'false' });
    expect(ex.includeGoals).toBe(false);
    expect(ex.includeProductivity).toBe(true);

    const ai = AIRecommendationDtoSchema.parse({ minImpactScore: '42' });
    expect(ai.minImpactScore).toBe(42);

    const qa = ExecuteQuickActionSchema.safeParse({
      actionKey: 'run',
      workspaceId: '11111111-1111-4111-8111-111111111111',
      payload: { foo: 'bar' },
    });
    expect(qa.success).toBe(true);
  });

  it('validate middleware formats Zod v4 error.issues cleanly as HTTP 400', async () => {
    const mw = validate(chatSchema);
    const req: any = { body: {}, query: {}, params: {} };
    let statusCode = 0;
    let payload: any;
    const res: any = {
      status(code: number) {
        statusCode = code;
        return this;
      },
      json(body: any) {
        payload = body;
        return this;
      },
    };
    let nextCalled = false;
    await mw(req, res, () => { nextCalled = true; });
    expect(nextCalled).toBe(false);
    expect(statusCode).toBe(400);
    expect(payload?.error?.code).toBe('VALIDATION_ERROR');
    expect(Array.isArray(payload?.error?.details)).toBe(true);
    expect(payload.error.details.length).toBeGreaterThan(0);
  });

  it('multer 2.x export remains functional with hardened batch limit', () => {
    expect(typeof upload.single).toBe('function');
    expect(typeof upload.array).toBe('function');
    expect((upload as any).limits.files).toBe(10);
  });

  it('UploadService persists Supabase cloudKey into DB storagePath when driver is supabase', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { vi } = await import('vitest');
    const { env } = await import('../../config');
    const { db } = await import('../../database/client');
    const { StorageService } = await import('../../storage/StorageService');
    const { UploadService } = await import('../../modules/upload/upload.service');

    const prevDriver = env.STORAGE_DRIVER;
    (env as any).STORAGE_DRIVER = 'supabase';
    const tmpFile = path.join(os.tmpdir(), 'p0_cloudkey_test.txt');
    fs.writeFileSync(tmpFile, 'hello world');

    let uploadedKey = '';
    let persistedPath = '';
    const uploadSpy = vi.spyOn(StorageService.prototype, 'upload').mockImplementation(async (_buf, key) => {
      uploadedKey = key;
      return { path: key, url: `https://example.invalid/${key}`, driver: 'supabase' };
    });
    const findManySpy = vi.spyOn(db.file, 'findMany').mockResolvedValue([] as any);
    const aggSpy = vi.spyOn(db.file, 'aggregate').mockResolvedValue({ _sum: { size: 0 } } as any);
    const createSpy = vi.spyOn(db.file, 'create').mockImplementation((async (args: any) => {
      persistedPath = args.data.storagePath;
      return { id: '22222222-2222-4222-8222-222222222222', ...args.data, createdAt: new Date(), updatedAt: new Date() };
    }) as any);

    try {
      const svc = new UploadService();
      await svc.handleSingleUpload(
        {
          originalname: 'cloud.txt',
          mimetype: 'text/plain',
          size: 11,
          buffer: Buffer.from('hello world'),
        } as Express.Multer.File,
        '11111111-1111-4111-8111-111111111111',
      );
      expect(uploadedKey).toContain('11111111-1111-4111-8111-111111111111/global/');
      expect(persistedPath).toBe(uploadedKey);

      // Verify full download/path round-trip when local ephemeral disk file is missing
      const getBufSpy = vi.spyOn(StorageService.prototype, 'getFileBuffer').mockImplementation(async (key) => {
        expect(key).toBe(persistedPath);
        return Buffer.from('hello world');
      });
      try {
        const result = await svc.getFileStreamOrBuffer({
          id: '22222222-2222-4222-8222-222222222222',
          storagePath: persistedPath,
          fullPath: path.join(os.tmpdir(), 'definitely_missing_ephemeral_file.txt'),
        });
        expect(result.fullPath).toBeUndefined();
        expect(result.buffer?.toString('utf8')).toBe('hello world');
        expect(getBufSpy).toHaveBeenCalledWith(persistedPath);
      } finally {
        getBufSpy.mockRestore();
      }
    } finally {
      (env as any).STORAGE_DRIVER = prevDriver;
      uploadSpy.mockRestore();
      findManySpy.mockRestore();
      aggSpy.mockRestore();
      createSpy.mockRestore();
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    }
  });

  it('multer 2.x handles malformed multipart requests, empty fieldnames, batch overflow, and blocked extensions safely', async () => {
    const express = (await import('express')).default;
    const http = await import('node:http');
    const app = express();
    app.post('/upload', upload.array('files', 10), (_req, res) => {
      res.status(200).json({ ok: true });
    });
    app.use((err: any, _req: any, res: any, _next: any) => {
      res.status(400).json({ error: err?.code || 'MULTIPART_ERROR', message: err?.message });
    });

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const url = `http://127.0.0.1:${addr.port}/upload`;

    try {
      // 1. Malformed multipart with missing closing boundary / empty field name
      const boundary = '----AetherP0Boundary';
      const emptyFieldBody =
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name=""; filename="a.txt"\r\n` +
        `Content-Type: text/plain\r\n\r\nhello\r\n` +
        `--${boundary}--\r\n`;
      const r1 = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        body: emptyFieldBody,
      });
      expect(r1.status).toBe(400);

      // 2. Truncated malformed multipart stream (no terminating boundary)
      const r2 = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        body: `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="cut.txt"\r\n\r\npartial`,
      });
      expect(r2.status).toBe(400);

      // 3. Exceeds batch limit of 10 files
      const fd = new FormData();
      for (let i = 0; i < 11; i++) {
        fd.append('files', new Blob(['x'], { type: 'text/plain' }), `f${i}.txt`);
      }
      const r3 = await fetch(url, { method: 'POST', body: fd });
      expect(r3.status).toBe(400);
      const body3 = (await r3.json()) as any;
      expect(body3.error).toBe('LIMIT_FILE_COUNT');

      // 4. Blocked executable extension
      const exeFd = new FormData();
      exeFd.append('files', new Blob(['MZ'], { type: 'application/octet-stream' }), 'payload.exe');
      const r4 = await fetch(url, { method: 'POST', body: exeFd });
      expect(r4.status).toBe(400);
      const body4 = (await r4.json()) as any;
      expect(body4.message).toMatch(/prohibited/i);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('validateQuery, validateBody, and validateEventPayload format Zod v4 error.issues cleanly', async () => {
    const { z } = await import('zod');
    const { validateQuery } = await import('../../modules/analytics/analytics.validators');
    const { validateBody } = await import('../../modules/workspace/calendar/calendar.validators');
    const { validateEventPayload } = await import('../../modules/workspace/calendar/events/event.validators');

    const runMw = async (mw: any, req: any) => {
      let statusCode = 0;
      let body: any;
      let nextCalled = false;
      const res: any = {
        status(code: number) { statusCode = code; return this; },
        json(payload: any) { body = payload; return this; },
      };
      await mw(req, res, () => { nextCalled = true; });
      return { statusCode, body, nextCalled };
    };

    const qRes = await runMw(validateQuery(DateRangeDtoSchema), { query: { startDate: 'not-a-date' } });
    expect(qRes.nextCalled).toBe(false);
    expect(qRes.statusCode).toBe(400);
    expect(qRes.body.errors[0].field).toBe('startDate');

    const bRes = await runMw(validateBody(z.object({ title: z.string().min(2) })), { body: { title: 'x' } });
    expect(bRes.nextCalled).toBe(false);
    expect(bRes.statusCode).toBe(400);
    expect(Array.isArray(bRes.body.details)).toBe(true);
    expect(bRes.body.details[0].path).toEqual(['title']);

    const eRes = await runMw(validateEventPayload(z.object({ name: z.string() })), { body: { name: 123 } });
    expect(eRes.nextCalled).toBe(false);
    expect(eRes.statusCode).toBe(400);
    expect(Array.isArray(eRes.body.details)).toBe(true);
    expect(eRes.body.details[0].path).toEqual(['name']);
  });

  it('RAGEngine honors AETHER_MODEL_URL and prefers AETHER_MODEL_BASE_URL when both are set', async () => {
    const { RAGEngine } = await import('../../modules/ai/rag/rag-engine');
    const { buildDefaultAIConfig } = await import('../../modules/ai/ai-config');

    const saved = {
      emb: process.env['AETHER_EMBEDDING_BASE_URL'],
      base: process.env['AETHER_MODEL_BASE_URL'],
      url: process.env['AETHER_MODEL_URL'],
      local: process.env['LOCAL_LLM_BASE_URL'],
    };
    try {
      delete process.env['AETHER_EMBEDDING_BASE_URL'];
      delete process.env['AETHER_MODEL_BASE_URL'];
      delete process.env['LOCAL_LLM_BASE_URL'];
      process.env['AETHER_MODEL_URL'] = 'https://model-url-only.example.com';

      const cfg1 = buildDefaultAIConfig();
      const rag1 = new RAGEngine(cfg1);
      expect((rag1 as any).embeddingEngine?.model?.serverUrl).toBe('https://model-url-only.example.com');

      process.env['AETHER_MODEL_BASE_URL'] = 'https://base-url-wins.example.com';
      const cfg2 = buildDefaultAIConfig();
      const rag2 = new RAGEngine(cfg2);
      expect((rag2 as any).embeddingEngine?.model?.serverUrl).toBe('https://base-url-wins.example.com');
    } finally {
      for (const [envKey, val] of [
        ['AETHER_EMBEDDING_BASE_URL', saved.emb],
        ['AETHER_MODEL_BASE_URL', saved.base],
        ['AETHER_MODEL_URL', saved.url],
        ['LOCAL_LLM_BASE_URL', saved.local],
      ] as const) {
        if (val === undefined) delete process.env[envKey];
        else process.env[envKey] = val;
      }
    }
  });

  it('env.ts permits non-localhost HTTPS URLs on port 5002 in production', async () => {
    const { spawnSync } = await import('node:child_process');
    const code = `
      process.env.NODE_ENV='production';
      process.env.DATABASE_URL='postgresql://u:p@db.example.com:5432/app';
      process.env.JWT_SECRET='a'.repeat(40);
      process.env.JWT_REFRESH_SECRET='b'.repeat(40);
      process.env.SESSION_SECRET='c'.repeat(40);
      process.env.CORS_ORIGIN='https://app.example.com';
      process.env.AETHER_MODEL_BASE_URL='https://model.internal.example.com:5002';
      process.env.ALLOW_LOCAL_MODEL_IN_PROD='false';
      import('./src/config/env').then((m) => {
        if (m.env.AETHER_MODEL_BASE_URL !== 'https://model.internal.example.com:5002') process.exit(2);
        process.exit(0);
      }).catch((e) => { console.error(e.message); process.exit(1); });
    `;
    const res = spawnSync(process.execPath, ['--import', 'tsx', '-e', code], {
      cwd: process.cwd(),
      encoding: 'utf8',
    });
    expect(res.status, res.stderr).toBe(0);
  });

  it('observability health check redacts model baseUrl in production errors', async () => {
    const { vi } = await import('vitest');
    const { HealthChecker } = await import('../../modules/ai/observability/health');
    const prevNodeEnv = process.env.NODE_ENV;
    const prevUrl = process.env.AETHER_MODEL_BASE_URL;
    process.env.NODE_ENV = 'production';
    process.env.AETHER_MODEL_BASE_URL = 'https://secret-internal-host.example:5002';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('boom'));
    try {
      const hs = HealthChecker.getInstance();
      const result = await (hs as any).checkModelProvider();
      expect(result.status).toBe('DOWN');
      expect(result.message).not.toContain('secret-internal-host.example');
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      if (prevUrl === undefined) delete process.env.AETHER_MODEL_BASE_URL;
      else process.env.AETHER_MODEL_BASE_URL = prevUrl;
      fetchSpy.mockRestore();
    }
  });
});
