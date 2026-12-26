/**
 * AETHER P0 — Encrypted Supabase Storage Binary Backup Engine
 *
 * Read-only export of all objects in a Supabase Storage bucket (default: `aether-uploads`):
 * - Recursively lists objects with pagination (limit 1000).
 * - Downloads binaries strictly read-only and computes per-object SHA-256 checksums.
 * - Packs binaries into a deterministic gzipped bundle (`AETHER_STORAGE_V1`).
 * - Encrypts BOTH the binary bundle AND the object metadata JSON with existing
 *   authenticated AES-256-GCM PBKDF2 (100,000 iterations) from `./backup`.
 * - Signs `storage_manifest.json` with HMAC-SHA256 (zero object names/URLs/PII).
 * - Cleans up all plaintext temporary files in `finally`.
 * - Enforces MAX_STORAGE_BACKUP_BYTES (default 500 MB) and TEST_SAFETY_GUARD.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import {
  canonicalizeJson,
  computeFileSha256,
  encryptFileWithAes256,
} from './backup';

export const STORAGE_BUNDLE_MAGIC = Buffer.from('AETHER_STORAGE_V1\n');
export const DEFAULT_MAX_STORAGE_BACKUP_BYTES = 500 * 1024 * 1024; // 500 MB

export interface StorageObjectMetadata {
  readonly key: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly contentType: string | null;
  readonly etag: string | null;
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
}

export interface StorageBundleHeader {
  readonly format: 'AETHER_STORAGE_V1';
  readonly bucket: string;
  readonly createdAt: string;
  readonly entries: ReadonlyArray<{
    readonly key: string;
    readonly sizeBytes: number;
    readonly sha256: string;
    readonly offset: number;
  }>;
}

export interface StorageBackupManifest {
  readonly version: '1.1.0';
  readonly type: 'supabase_storage_binary_backup';
  readonly timestamp: string;
  readonly environment: string;
  readonly bucket: string;
  readonly objectCount: number;
  readonly totalBytes: number;
  readonly filesArchived: true;
  readonly storageMetadataOnly: false;
  readonly keyMode: 'env_secret' | 'ephemeral_drill_only' | 'caller_provided';
  readonly encryption: 'AES-256-GCM-PBKDF2';
  readonly checksumAlgorithm: 'sha256';
  readonly artifacts: {
    readonly bundle: {
      readonly filename: string;
      readonly encryptedSizeBytes: number;
      readonly encryptedSha256: string;
      readonly rawSizeBytes: number;
      readonly rawSha256: string;
    };
    readonly metadata: {
      readonly filename: string;
      readonly encryptedSizeBytes: number;
      readonly encryptedSha256: string;
      readonly rawSizeBytes: number;
      readonly rawSha256: string;
    };
  };
  readonly signatureAlgorithm?: 'HMAC-SHA256';
  readonly hmacSignature?: string;
  readonly status: 'COMPLETED' | 'FAILED';
  readonly error?: string;
}

export interface StorageObjectListItem {
  readonly path: string;
  readonly sizeBytes: number;
  readonly contentType: string | null;
  readonly etag: string | null;
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
}

export interface StorageBackupClient {
  listObjects(prefix: string, bucket: string): Promise<StorageObjectListItem[]>;
  downloadObject(key: string, bucket: string): Promise<Buffer>;
}

export interface StorageBackupOptions {
  readonly outputBaseDir?: string;
  readonly bucket?: string;
  readonly prefix?: string;
  readonly encryptionKey?: string;
  readonly hmacSecret?: string;
  readonly keyMode?: StorageBackupManifest['keyMode'];
  readonly maxBytes?: number;
  readonly supabaseUrl?: string;
  readonly serviceRoleKey?: string;
  readonly client?: StorageBackupClient;
  readonly env?: string;
}

export const computeStorageManifestHmac = (
  manifest: StorageBackupManifest,
  secret: string,
): string => {
  const { hmacSignature: _sig, signatureAlgorithm: _alg, ...unsigned } = manifest;
  return crypto.createHmac('sha256', secret).update(canonicalizeJson(unsigned), 'utf8').digest('hex');
};

export const isSafeStorageKey = (key: string): boolean => {
  if (!key || typeof key !== 'string') return false;
  if (key.includes('\0') || key.includes('\\')) return false;
  if (path.posix.isAbsolute(key) || /^[A-Za-z]:/.test(key)) return false;
  const parts = key.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return false;
  return true;
};

export const createSupabaseStorageBackupClient = (
  supabaseUrl: string,
  serviceRoleKey: string,
): StorageBackupClient => {
  const isTest = process.env.NODE_ENV === 'test' || process.env.VITEST === 'true';
  if (isTest && process.env.ALLOW_LIVE_SUPABASE_IN_TESTS !== 'true') {
    throw new Error(
      'TEST_SAFETY_GUARD: Refusing live Supabase Storage backup during tests. Pass a mocked client.',
    );
  }
  const client: SupabaseClient = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  return {
    async listObjects(prefix: string, bucket: string): Promise<StorageObjectListItem[]> {
      const pageSize = 1000;
      const items: StorageObjectListItem[] = [];
      const walk = async (cur: string): Promise<void> => {
        let offset = 0;
        while (true) {
          const { data, error } = await client.storage.from(bucket).list(cur, {
            limit: pageSize,
            offset,
            sortBy: { column: 'name', order: 'asc' },
          });
          if (error) throw new Error(`STORAGE_LIST_FAILED: ${error.message}`);
          if (!data || data.length === 0) break;
          for (const entry of data) {
            const fullPath = cur ? `${cur}/${entry.name}` : entry.name;
            if (entry.id === null) {
              await walk(fullPath);
            } else {
              const meta = (entry.metadata || {}) as Record<string, unknown>;
              items.push({
                path: fullPath,
                sizeBytes: Number(meta.size || 0),
                contentType: typeof meta.mimetype === 'string' ? meta.mimetype : null,
                etag: typeof meta.eTag === 'string' ? meta.eTag : null,
                createdAt: typeof entry.created_at === 'string' ? entry.created_at : null,
                updatedAt: typeof entry.updated_at === 'string' ? entry.updated_at : null,
              });
            }
          }
          if (data.length < pageSize) break;
          offset += pageSize;
        }
      };
      await walk(prefix.replace(/^\/+|\/+$/g, ''));
      return items;
    },

    async downloadObject(key: string, bucket: string): Promise<Buffer> {
      const { data, error } = await client.storage.from(bucket).download(key);
      if (error || !data) {
        throw new Error(`STORAGE_DOWNLOAD_FAILED: ${error?.message || 'empty response'}`);
      }
      return Buffer.from(await data.arrayBuffer());
    },
  };
};

export const packStorageBundle = (
  bucket: string,
  createdAt: string,
  objects: ReadonlyArray<{ readonly meta: StorageObjectMetadata; readonly data: Buffer }>,
): Buffer => {
  const sorted = [...objects].sort((a, b) => a.meta.key.localeCompare(b.meta.key));
  const payloadChunks: Buffer[] = [];
  const entries: Array<{ key: string; sizeBytes: number; sha256: string; offset: number }> = [];
  let offset = 0;

  for (const obj of sorted) {
    if (!isSafeStorageKey(obj.meta.key)) {
      throw new Error('UNSAFE_STORAGE_KEY: Refusing to pack invalid object key.');
    }
    entries.push({
      key: obj.meta.key,
      sizeBytes: obj.data.length,
      sha256: obj.meta.sha256,
      offset,
    });
    payloadChunks.push(obj.data);
    offset += obj.data.length;
  }

  const header: StorageBundleHeader = {
    format: 'AETHER_STORAGE_V1',
    bucket,
    createdAt,
    entries,
  };
  const headerBuf = Buffer.from(canonicalizeJson(header), 'utf8');
  const headerLenBuf = Buffer.alloc(4);
  headerLenBuf.writeUInt32BE(headerBuf.length, 0);

  const raw = Buffer.concat([STORAGE_BUNDLE_MAGIC, headerLenBuf, headerBuf, ...payloadChunks]);
  return zlib.gzipSync(raw, { level: 6 });
};

const safeUnlink = (filePath: string): void => {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // Ignore cleanup errors
  }
};

export const runStorageBackup = async (
  options: StorageBackupOptions = {},
): Promise<{ backupDir: string; manifest: StorageBackupManifest }> => {
  const encryptionKey =
    options.encryptionKey || process.env.BACKUP_ENCRYPTION_KEY || '';
  const hmacSecret =
    options.hmacSecret ||
    process.env.BACKUP_HMAC_SECRET ||
    process.env.AETHER_BACKUP_HMAC_SECRET ||
    process.env.BACKUP_SIGNING_KEY ||
    '';

  if (!encryptionKey.trim()) {
    throw new Error('BACKUP_ENCRYPTION_KEY_MISSING: Encrypted storage backup requires BACKUP_ENCRYPTION_KEY.');
  }
  if (!hmacSecret.trim()) {
    throw new Error('BACKUP_HMAC_SECRET_MISSING: Signed storage manifest requires BACKUP_HMAC_SECRET.');
  }

  const bucket = options.bucket || process.env.SUPABASE_STORAGE_BUCKET || 'aether-uploads';
  const prefix = options.prefix || '';
  const maxBytes = options.maxBytes ?? (Number(process.env.MAX_STORAGE_BACKUP_BYTES) || DEFAULT_MAX_STORAGE_BACKUP_BYTES);
  const keyMode: StorageBackupManifest['keyMode'] =
    options.keyMode || (options.encryptionKey ? 'caller_provided' : 'env_secret');
  const timestamp = new Date().toISOString();
  const dirStamp = timestamp.replace(/[:.]/g, '-');
  const backupDir =
    options.outputBaseDir ||
    path.resolve(process.cwd(), 'backups', `storage_backup_${dirStamp}`);

  const client =
    options.client ||
    (() => {
      const url = options.supabaseUrl || process.env.SUPABASE_URL || '';
      const key = options.serviceRoleKey || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
      if (!url || !key) {
        throw new Error('SUPABASE_CREDENTIALS_MISSING: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required.');
      }
      return createSupabaseStorageBackupClient(url, key);
    })();

  if (!fs.existsSync(backupDir)) {
    fs.mkdirSync(backupDir, { recursive: true });
  }

  const rawBundlePath = path.join(backupDir, '.tmp_aether_storage.bundle.gz');
  const encBundlePath = path.join(backupDir, 'aether_storage.bundle.enc');
  const rawMetaPath = path.join(backupDir, '.tmp_storage_objects_metadata.json');
  const encMetaPath = path.join(backupDir, 'storage_objects_metadata.enc');
  const manifestPath = path.join(backupDir, 'storage_manifest.json');

  try {
    const listed = await client.listObjects(prefix, bucket);
    let totalBytes = 0;
    const objects: Array<{ meta: StorageObjectMetadata; data: Buffer }> = [];

    for (const item of listed) {
      if (!isSafeStorageKey(item.path)) {
        throw new Error('UNSAFE_STORAGE_KEY: Listed object key failed path safety validation.');
      }
      const data = await client.downloadObject(item.path, bucket);
      totalBytes += data.length;
      if (totalBytes > maxBytes) {
        throw new Error(
          `STORAGE_BACKUP_LIMIT_EXCEEDED: Bucket bytes (${totalBytes}) exceed limit (${maxBytes}).`,
        );
      }
      const sha256 = crypto.createHash('sha256').update(data).digest('hex');
      objects.push({
        data,
        meta: {
          key: item.path,
          sizeBytes: data.length,
          sha256,
          contentType: item.contentType,
          etag: item.etag,
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
        },
      });
    }

    const bundleBuf = packStorageBundle(bucket, timestamp, objects);
    fs.writeFileSync(rawBundlePath, bundleBuf);
    const rawBundleSha256 = computeFileSha256(rawBundlePath);
    const rawBundleSize = fs.statSync(rawBundlePath).size;

    const metadataDoc = {
      format: 'AETHER_STORAGE_METADATA_V1',
      bucket,
      timestamp,
      objectCount: objects.length,
      totalBytes,
      objects: objects.map((o) => o.meta),
    };
    fs.writeFileSync(rawMetaPath, canonicalizeJson(metadataDoc), 'utf8');
    const rawMetaSha256 = computeFileSha256(rawMetaPath);
    const rawMetaSize = fs.statSync(rawMetaPath).size;

    encryptFileWithAes256(rawBundlePath, encBundlePath, encryptionKey);
    encryptFileWithAes256(rawMetaPath, encMetaPath, encryptionKey);

    const encBundleSha256 = computeFileSha256(encBundlePath);
    const encBundleSize = fs.statSync(encBundlePath).size;
    const encMetaSha256 = computeFileSha256(encMetaPath);
    const encMetaSize = fs.statSync(encMetaPath).size;

    const unsignedManifest: StorageBackupManifest = {
      version: '1.1.0',
      type: 'supabase_storage_binary_backup',
      timestamp,
      environment: options.env || process.env.NODE_ENV || 'production',
      bucket,
      objectCount: objects.length,
      totalBytes,
      filesArchived: true,
      storageMetadataOnly: false,
      keyMode,
      encryption: 'AES-256-GCM-PBKDF2',
      checksumAlgorithm: 'sha256',
      artifacts: {
        bundle: {
          filename: path.basename(encBundlePath),
          encryptedSizeBytes: encBundleSize,
          encryptedSha256: encBundleSha256,
          rawSizeBytes: rawBundleSize,
          rawSha256: rawBundleSha256,
        },
        metadata: {
          filename: path.basename(encMetaPath),
          encryptedSizeBytes: encMetaSize,
          encryptedSha256: encMetaSha256,
          rawSizeBytes: rawMetaSize,
          rawSha256: rawMetaSha256,
        },
      },
      status: 'COMPLETED',
    };

    const hmacSignature = computeStorageManifestHmac(unsignedManifest, hmacSecret);
    const signedManifest: StorageBackupManifest = {
      ...unsignedManifest,
      signatureAlgorithm: 'HMAC-SHA256',
      hmacSignature,
    };

    fs.writeFileSync(manifestPath, JSON.stringify(signedManifest, null, 2), 'utf8');
    console.log(
      `[AETHER Storage Backup] COMPLETED: objects=${signedManifest.objectCount} bytes=${signedManifest.totalBytes} keyMode=${signedManifest.keyMode}`,
    );
    return { backupDir, manifest: signedManifest };
  } catch (err: any) {
    safeUnlink(encBundlePath);
    safeUnlink(encMetaPath);
    const msg = err?.message || 'Storage backup failed';
    throw new Error(msg);
  } finally {
    // Always wipe plaintext temporary files
    safeUnlink(rawBundlePath);
    safeUnlink(rawMetaPath);
  }
};

if (process.argv[1] && process.argv[1].endsWith('storage-backup.ts')) {
  runStorageBackup()
    .then(({ manifest }) => {
      console.log(
        JSON.stringify({
          status: manifest.status,
          objectCount: manifest.objectCount,
          totalBytes: manifest.totalBytes,
          keyMode: manifest.keyMode,
          bundleEncryptedSha256: manifest.artifacts.bundle.encryptedSha256,
          metadataEncryptedSha256: manifest.artifacts.metadata.encryptedSha256,
        }),
      );
    })
    .catch((err) => {
      console.error('STORAGE_BACKUP_FAILED:', err.message);
      process.exit(1);
    });
}
