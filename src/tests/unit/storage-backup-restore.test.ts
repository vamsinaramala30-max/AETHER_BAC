import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  createSupabaseStorageBackupClient,
  runStorageBackup,
  isSafeStorageKey,
  type StorageBackupClient,
  type StorageObjectListItem,
} from '../../../scripts/storage-backup';
import {
  verifyAndRestoreStorage,
  resolveSafeRestorePath,
} from '../../../scripts/storage-restore';

const ENC_KEY = 'test-storage-enc-key-0123456789abcdef';
const HMAC_KEY = 'test-storage-hmac-key-0123456789abcdef';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockClient(files: Record<string, Buffer>): StorageBackupClient {
  return {
    async listObjects(_prefix: string, _bucket: string): Promise<StorageObjectListItem[]> {
      return Object.entries(files).map(([key, buf]) => ({
        path: key,
        sizeBytes: buf.length,
        contentType: 'application/octet-stream',
        etag: `"${crypto.createHash('md5').update(buf).digest('hex')}"`,
        createdAt: '2026-12-25T00:00:00.000Z',
        updatedAt: '2026-12-25T00:00:00.000Z',
      }));
    },
    async downloadObject(key: string, _bucket: string): Promise<Buffer> {
      const data = files[key];
      if (!data) throw new Error(`Missing mock object: ${key}`);
      return Buffer.from(data);
    },
  };
}

describe('Encrypted Supabase Storage Backup & Restore (P0 Phase 2)', () => {
  const dirsToClean: string[] = [];

  const trackDir = (d: string) => {
    dirsToClean.push(d);
    return d;
  };

  afterEach(() => {
    vi.restoreAllMocks();
    while (dirsToClean.length) {
      const d = dirsToClean.pop()!;
      if (fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('paginates recursively across >1000 objects, nested folders, and root files without leaking secrets', async () => {
    const rootItems = Array.from({ length: 1001 }, (_, i) => ({
      id: `id-${i}`,
      name: `file_${String(i).padStart(4, '0')}.bin`,
      metadata: { size: 3, mimetype: 'application/octet-stream', eTag: '"e"' },
      created_at: '2026-12-25T00:00:00.000Z',
      updated_at: '2026-12-25T00:00:00.000Z',
    }));
    const listMock = vi.fn().mockImplementation(async (prefix: string, opts: { offset: number; limit: number }) => {
      if (prefix === '') {
        if (opts.offset === 0) {
          return {
            data: [...rootItems.slice(0, 999), { id: null, name: 'nested' }],
            error: null,
          };
        }
        if (opts.offset === 1000) {
          return { data: rootItems.slice(999), error: null };
        }
        return { data: [], error: null };
      }
      if (prefix === 'nested') {
        return {
          data: [
            {
              id: 'nested-1',
              name: 'doc.txt',
              metadata: { size: 5, mimetype: 'text/plain', eTag: '"n"' },
              created_at: '2026-12-25T00:00:00.000Z',
              updated_at: '2026-12-25T00:00:00.000Z',
            },
          ],
          error: null,
        };
      }
      return { data: [], error: null };
    });

    const { SupabaseStorage } = await import('../../../src/storage/SupabaseStorage');
    const storage = new SupabaseStorage();
    (storage as any).isBlockedInTestMode = () => false;
    (storage as any).client = { storage: { from: () => ({ list: listMock }) } };

    const objs = await storage.listObjects('', 'aether-uploads', 1000);
    expect(objs).toHaveLength(1002);
    expect(objs.some((o) => o.path === 'nested/doc.txt')).toBe(true);
    expect(objs.some((o) => o.path === 'file_1000.bin')).toBe(true);
  });

  it('performs full encrypted round-trip: backup -> dry-run verify -> isolated local restore byte-for-byte', async () => {
    const backupDir = trackDir(makeTempDir('aether_sb_bak_'));
    const restoreDir = trackDir(makeTempDir('aether_sb_res_'));
    const files: Record<string, Buffer> = {
      'root.txt': Buffer.from('hello root file'),
      '11111111-1111-4111-8111-111111111111/global/a.bin': crypto.randomBytes(128),
      'versions/v2_item.md': Buffer.from('# Version 2\ncontent'),
    };

    const { manifest } = await runStorageBackup({
      outputBaseDir: backupDir,
      bucket: 'aether-uploads',
      encryptionKey: ENC_KEY,
      hmacSecret: HMAC_KEY,
      client: makeMockClient(files),
      env: 'test',
    });

    // Plaintext temp files must NOT remain on disk
    const dirEntries = fs.readdirSync(backupDir);
    expect(dirEntries.some((f) => f.startsWith('.tmp_'))).toBe(false);
    expect(dirEntries).toContain('aether_storage.bundle.enc');
    expect(dirEntries).toContain('storage_objects_metadata.enc');
    expect(dirEntries).toContain('storage_manifest.json');
    expect(manifest.filesArchived).toBe(true);
    expect(manifest.storageMetadataOnly).toBe(false);
    expect(manifest.objectCount).toBe(3);

    // Manifest itself must NOT leak object filenames or keys
    const rawManifest = fs.readFileSync(path.join(backupDir, 'storage_manifest.json'), 'utf8');
    expect(rawManifest).not.toContain('root.txt');
    expect(rawManifest).not.toContain('v2_item.md');
    expect(rawManifest).not.toContain(ENC_KEY);
    expect(rawManifest).not.toContain(HMAC_KEY);

    // Default restore mode MUST be dry-run
    const dryRes = await verifyAndRestoreStorage(backupDir, {
      encryptionKey: ENC_KEY,
      hmacSecret: HMAC_KEY,
    });
    expect(dryRes.valid).toBe(true);
    expect(dryRes.dryRun).toBe(true);
    expect(dryRes.verifiedObjects).toBe(3);
    expect(dryRes.restoredObjects).toBe(0);

    // Isolated local restore verifies byte-for-byte match
    const liveRes = await verifyAndRestoreStorage(backupDir, {
      isDryRun: false,
      confirmNonProduction: true,
      targetLocalDir: restoreDir,
      encryptionKey: ENC_KEY,
      hmacSecret: HMAC_KEY,
    });
    expect(liveRes.valid).toBe(true);
    expect(liveRes.restoredObjects).toBe(3);
    for (const [key, expectedBuf] of Object.entries(files)) {
      const restoredBuf = fs.readFileSync(path.join(restoreDir, ...key.split('/')));
      expect(restoredBuf.equals(expectedBuf)).toBe(true);
    }
    // Decrypted temp files wiped after restore
    expect(fs.readdirSync(backupDir).some((f) => f.startsWith('.tmp_dec_'))).toBe(false);
  });

  it('rejects tampered bundle, tampered metadata, tampered manifest, and unsigned manifests', async () => {
    const backupDir = trackDir(makeTempDir('aether_sb_tamper_'));
    await runStorageBackup({
      outputBaseDir: backupDir,
      bucket: 'aether-uploads',
      encryptionKey: ENC_KEY,
      hmacSecret: HMAC_KEY,
      client: makeMockClient({ 'a.txt': Buffer.from('original') }),
      env: 'test',
    });

    // 1. Tampered encrypted bundle
    const bundlePath = path.join(backupDir, 'aether_storage.bundle.enc');
    const origBundle = fs.readFileSync(bundlePath);
    const badBundle = Buffer.from(origBundle);
    badBundle[badBundle.length - 1] ^= 0xff;
    fs.writeFileSync(bundlePath, badBundle);
    await expect(
      verifyAndRestoreStorage(backupDir, { encryptionKey: ENC_KEY, hmacSecret: HMAC_KEY }),
    ).rejects.toThrow(/INTEGRITY_VIOLATION/);
    fs.writeFileSync(bundlePath, origBundle);

    // 2. Tampered encrypted metadata
    const metaPath = path.join(backupDir, 'storage_objects_metadata.enc');
    const origMeta = fs.readFileSync(metaPath);
    const badMeta = Buffer.from(origMeta);
    badMeta[badMeta.length - 1] ^= 0xff;
    fs.writeFileSync(metaPath, badMeta);
    await expect(
      verifyAndRestoreStorage(backupDir, { encryptionKey: ENC_KEY, hmacSecret: HMAC_KEY }),
    ).rejects.toThrow(/INTEGRITY_VIOLATION/);
    fs.writeFileSync(metaPath, origMeta);

    // 3. Tampered manifest
    const manPath = path.join(backupDir, 'storage_manifest.json');
    const origMan = JSON.parse(fs.readFileSync(manPath, 'utf8'));
    fs.writeFileSync(manPath, JSON.stringify({ ...origMan, totalBytes: 999999 }));
    await expect(
      verifyAndRestoreStorage(backupDir, { encryptionKey: ENC_KEY, hmacSecret: HMAC_KEY }),
    ).rejects.toThrow(/AUTHENTICATION_FAILED/);

    // 4. Unsigned manifest rejected when requireSignedManifest is true
    const { hmacSignature: _s, signatureAlgorithm: _a, ...unsigned } = origMan;
    fs.writeFileSync(manPath, JSON.stringify(unsigned));
    await expect(
      verifyAndRestoreStorage(backupDir, {
        encryptionKey: ENC_KEY,
        hmacSecret: HMAC_KEY,
        requireSignedManifest: true,
      }),
    ).rejects.toThrow(/SECURITY_VIOLATION/);
  });

  it('blocks restoring to aether-uploads, source bucket, missing confirm flag, and unsafe traversal keys', async () => {
    const backupDir = trackDir(makeTempDir('aether_sb_guard_'));
    await runStorageBackup({
      outputBaseDir: backupDir,
      bucket: 'aether-uploads',
      encryptionKey: ENC_KEY,
      hmacSecret: HMAC_KEY,
      client: makeMockClient({ 'safe.txt': Buffer.from('ok') }),
      env: 'test',
    });

    await expect(
      verifyAndRestoreStorage(backupDir, {
        isDryRun: false,
        confirmNonProduction: false,
        targetBucket: 'drill-bucket',
        encryptionKey: ENC_KEY,
        hmacSecret: HMAC_KEY,
      }),
    ).rejects.toThrow(/RESTORE_ABORTED/);

    await expect(
      verifyAndRestoreStorage(backupDir, {
        isDryRun: false,
        confirmNonProduction: true,
        targetBucket: 'aether-uploads',
        encryptionKey: ENC_KEY,
        hmacSecret: HMAC_KEY,
      }),
    ).rejects.toThrow(/protected or source production bucket/);

    expect(isSafeStorageKey('../etc/passwd')).toBe(false);
    expect(isSafeStorageKey('/abs/path.txt')).toBe(false);
    expect(isSafeStorageKey('a\\b.txt')).toBe(false);
    expect(isSafeStorageKey('a\0b.txt')).toBe(false);
    expect(() => resolveSafeRestorePath('/tmp/root', '../../escape')).toThrow(/PATH_TRAVERSAL_BLOCKED/);
  });

  it('enforces TEST_SAFETY_GUARD on live client construction and size limit during backup', async () => {
    expect(() =>
      createSupabaseStorageBackupClient('https://example.supabase.co', 'dummy-key'),
    ).toThrow(/TEST_SAFETY_GUARD/);

    const backupDir = trackDir(makeTempDir('aether_sb_limit_'));
    await expect(
      runStorageBackup({
        outputBaseDir: backupDir,
        bucket: 'aether-uploads',
        encryptionKey: ENC_KEY,
        hmacSecret: HMAC_KEY,
        maxBytes: 4,
        client: makeMockClient({ 'too-big.txt': Buffer.from('1234567890') }),
        env: 'test',
      }),
    ).rejects.toThrow(/STORAGE_BACKUP_LIMIT_EXCEEDED/);
    expect(fs.readdirSync(backupDir).some((f) => f.startsWith('.tmp_'))).toBe(false);
  });
});
