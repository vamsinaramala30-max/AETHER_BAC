/**
 * AETHER P0 — Encrypted Supabase Storage Binary Restore & Verification Engine
 *
 * Security & Safety Guarantees:
 * - Defaults strictly to `--dry-run` (verifies manifest, decrypts, verifies EVERY object SHA-256).
 * - Requires explicit `--confirm-non-production` + target (`--target-local-dir` OR `--target-bucket`).
 * - HARD BLOCKS restoring to `aether-uploads` or any bucket matching the backup's source bucket.
 * - Guards local extraction against path traversal (`\0`, `\\`, absolute paths, `..`, prefix escapes).
 * - Verifies HMAC-SHA256 manifest signature with `crypto.timingSafeEqual` (fail-closed).
 * - Reuses `decryptFileWithAes256` (AES-256-GCM PBKDF2) from `./restore`.
 * - Always wipes all decrypted temporary files in `finally`.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { createClient } from '@supabase/supabase-js';
import { computeFileSha256 } from './backup';
import { decryptFileWithAes256 } from './restore';
import {
  STORAGE_BUNDLE_MAGIC,
  computeStorageManifestHmac,
  isSafeStorageKey,
  type StorageBackupManifest,
  type StorageBundleHeader,
  type StorageObjectMetadata,
} from './storage-backup';

const PROTECTED_BUCKETS = new Set(['aether-uploads']);

export interface StorageRestoreTargetClient {
  uploadObject(key: string, data: Buffer, contentType: string, bucket: string): Promise<void>;
}

export interface StorageRestoreOptions {
  readonly isDryRun?: boolean;
  readonly confirmNonProduction?: boolean;
  readonly targetLocalDir?: string;
  readonly targetBucket?: string;
  readonly targetClient?: StorageRestoreTargetClient;
  readonly supabaseUrl?: string;
  readonly serviceRoleKey?: string;
  readonly encryptionKey?: string;
  readonly hmacSecret?: string;
  readonly requireSignedManifest?: boolean;
}

export interface StorageRestoreResult {
  readonly valid: boolean;
  readonly dryRun: boolean;
  readonly objectCount: number;
  readonly totalBytes: number;
  readonly verifiedObjects: number;
  readonly restoredObjects: number;
  readonly manifest: StorageBackupManifest;
}

export const unpackStorageBundle = (
  gzippedBundle: Buffer,
): { header: StorageBundleHeader; objects: Map<string, Buffer> } => {
  const raw = zlib.gunzipSync(gzippedBundle);
  if (raw.length < STORAGE_BUNDLE_MAGIC.length + 4) {
    throw new Error('INTEGRITY_VIOLATION: Storage bundle truncated before magic header.');
  }
  const magic = raw.subarray(0, STORAGE_BUNDLE_MAGIC.length);
  if (!magic.equals(STORAGE_BUNDLE_MAGIC)) {
    throw new Error('INTEGRITY_VIOLATION: Invalid storage bundle magic header.');
  }
  const lenOffset = STORAGE_BUNDLE_MAGIC.length;
  const headerLen = raw.readUInt32BE(lenOffset);
  const headerStart = lenOffset + 4;
  const headerEnd = headerStart + headerLen;
  if (headerEnd > raw.length) {
    throw new Error('INTEGRITY_VIOLATION: Storage bundle header length exceeds buffer size.');
  }

  const header = JSON.parse(raw.subarray(headerStart, headerEnd).toString('utf8')) as StorageBundleHeader;
  if (header.format !== 'AETHER_STORAGE_V1' || !Array.isArray(header.entries)) {
    throw new Error('INTEGRITY_VIOLATION: Malformed storage bundle header.');
  }

  const payload = raw.subarray(headerEnd);
  const objects = new Map<string, Buffer>();
  let expectedOffset = 0;

  for (const entry of header.entries) {
    if (!isSafeStorageKey(entry.key)) {
      throw new Error('UNSAFE_STORAGE_KEY: Bundle contains unsafe object key.');
    }
    if (objects.has(entry.key)) {
      throw new Error('INTEGRITY_VIOLATION: Duplicate object key in storage bundle.');
    }
    if (entry.offset !== expectedOffset || entry.offset + entry.sizeBytes > payload.length) {
      throw new Error('INTEGRITY_VIOLATION: Storage bundle entry offset/size mismatch.');
    }
    const slice = payload.subarray(entry.offset, entry.offset + entry.sizeBytes);
    const actualSha = crypto.createHash('sha256').update(slice).digest('hex');
    if (actualSha !== entry.sha256) {
      throw new Error('INTEGRITY_VIOLATION: Object SHA-256 mismatch inside storage bundle.');
    }
    objects.set(entry.key, Buffer.from(slice));
    expectedOffset += entry.sizeBytes;
  }

  if (expectedOffset !== payload.length) {
    throw new Error('INTEGRITY_VIOLATION: Trailing unindexed bytes detected in storage bundle.');
  }

  return { header, objects };
};

export const resolveSafeRestorePath = (baseDir: string, objectKey: string): string => {
  if (!isSafeStorageKey(objectKey)) {
    throw new Error('PATH_TRAVERSAL_BLOCKED: Unsafe storage object key rejected.');
  }
  const root = path.resolve(baseDir);
  const target = path.resolve(root, ...objectKey.split('/'));
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  if (!target.startsWith(prefix)) {
    throw new Error('PATH_TRAVERSAL_BLOCKED: Target path escapes restore directory.');
  }
  return target;
};

const verifyStorageManifestSignature = (
  manifest: StorageBackupManifest,
  hmacSecret?: string,
  requireSigned = true,
): void => {
  const secret =
    hmacSecret ||
    process.env.BACKUP_HMAC_SECRET ||
    process.env.AETHER_BACKUP_HMAC_SECRET ||
    process.env.BACKUP_SIGNING_KEY ||
    '';

  if (manifest.type !== 'supabase_storage_binary_backup' || manifest.version !== '1.1.0') {
    throw new Error('INTEGRITY_VIOLATION: Unsupported or invalid storage backup manifest.');
  }

  if (!manifest.hmacSignature) {
    if (requireSigned) {
      throw new Error('SECURITY_VIOLATION: Unsigned storage backup manifest rejected.');
    }
    return;
  }
  if (!secret) {
    throw new Error(
      'AUTHENTICATION_FAILED: Storage manifest is signed but BACKUP_HMAC_SECRET was not supplied.',
    );
  }
  const expected = computeStorageManifestHmac(manifest, secret);
  const actualBuf = Buffer.from(manifest.hmacSignature, 'hex');
  const expectedBuf = Buffer.from(expected, 'hex');
  if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    throw new Error('AUTHENTICATION_FAILED: Storage manifest HMAC-SHA256 verification failed.');
  }
};

const safeUnlink = (filePath: string): void => {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // Ignore cleanup errors
  }
};

export const verifyAndRestoreStorage = async (
  backupDir: string,
  options: StorageRestoreOptions = {},
): Promise<StorageRestoreResult> => {
  const isDryRun = options.isDryRun ?? true;
  const encryptionKey = options.encryptionKey || process.env.BACKUP_ENCRYPTION_KEY || '';
  if (!encryptionKey.trim()) {
    throw new Error('BACKUP_ENCRYPTION_KEY_MISSING: BACKUP_ENCRYPTION_KEY is required for verification/restore.');
  }

  const manifestPath = path.join(backupDir, 'storage_manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`MANIFEST_NOT_FOUND: Missing storage_manifest.json in ${backupDir}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as StorageBackupManifest;

  // 1. Fail-closed manifest authenticity verification
  verifyStorageManifestSignature(manifest, options.hmacSecret, options.requireSignedManifest ?? true);

  // 2. Non-dry-run safety gates
  if (!isDryRun) {
    if (!options.confirmNonProduction) {
      throw new Error(
        'RESTORE_ABORTED: Refusing live storage restore without explicit --confirm-non-production flag.',
      );
    }
    if (!options.targetLocalDir && !options.targetBucket) {
      throw new Error(
        'RESTORE_ABORTED: Live restore requires either --target-local-dir or --target-bucket.',
      );
    }
    if (options.targetBucket) {
      const normalizedTarget = options.targetBucket.trim().toLowerCase();
      if (
        PROTECTED_BUCKETS.has(normalizedTarget) ||
        normalizedTarget === manifest.bucket.trim().toLowerCase()
      ) {
        throw new Error(
          'RESTORE_ABORTED: Refusing to restore into protected or source production bucket.',
        );
      }
      const isTest = process.env.NODE_ENV === 'test' || process.env.VITEST === 'true';
      if (isTest && !options.targetClient && process.env.ALLOW_LIVE_SUPABASE_IN_TESTS !== 'true') {
        throw new Error('TEST_SAFETY_GUARD: Refusing live Supabase upload during tests.');
      }
    }
  }

  const encBundlePath = path.join(backupDir, manifest.artifacts.bundle.filename);
  const encMetaPath = path.join(backupDir, manifest.artifacts.metadata.filename);
  if (!fs.existsSync(encBundlePath) || !fs.existsSync(encMetaPath)) {
    throw new Error('INTEGRITY_VIOLATION: Encrypted storage backup artifacts are missing.');
  }

  // 3. Encrypted artifact checksum checks
  if (computeFileSha256(encBundlePath) !== manifest.artifacts.bundle.encryptedSha256) {
    throw new Error('INTEGRITY_VIOLATION: Encrypted bundle SHA-256 mismatch.');
  }
  if (computeFileSha256(encMetaPath) !== manifest.artifacts.metadata.encryptedSha256) {
    throw new Error('INTEGRITY_VIOLATION: Encrypted metadata SHA-256 mismatch.');
  }

  const decBundlePath = path.join(backupDir, `.tmp_dec_${Date.now()}_bundle.gz`);
  const decMetaPath = path.join(backupDir, `.tmp_dec_${Date.now()}_metadata.json`);

  try {
    // 4. Authenticated AES-256-GCM decryption
    decryptFileWithAes256(encBundlePath, decBundlePath, encryptionKey);
    decryptFileWithAes256(encMetaPath, decMetaPath, encryptionKey);

    // 5. Raw decrypted artifact checksum checks
    if (computeFileSha256(decBundlePath) !== manifest.artifacts.bundle.rawSha256) {
      throw new Error('INTEGRITY_VIOLATION: Decrypted bundle SHA-256 mismatch.');
    }
    if (computeFileSha256(decMetaPath) !== manifest.artifacts.metadata.rawSha256) {
      throw new Error('INTEGRITY_VIOLATION: Decrypted metadata SHA-256 mismatch.');
    }

    const metadataDoc = JSON.parse(fs.readFileSync(decMetaPath, 'utf8')) as {
      bucket: string;
      objectCount: number;
      totalBytes: number;
      objects: StorageObjectMetadata[];
    };

    const { header, objects } = unpackStorageBundle(fs.readFileSync(decBundlePath));
    if (header.bucket !== manifest.bucket || metadataDoc.bucket !== manifest.bucket) {
      throw new Error('INTEGRITY_VIOLATION: Bucket mismatch across manifest, metadata, and bundle.');
    }
    if (objects.size !== manifest.objectCount || metadataDoc.objects.length !== manifest.objectCount) {
      throw new Error('INTEGRITY_VIOLATION: Object count mismatch across manifest, metadata, and bundle.');
    }

    // 6. Verify EVERY object's byte size and SHA-256 BEFORE any restoration write
    let totalBytes = 0;
    const verifiedList: Array<{ meta: StorageObjectMetadata; data: Buffer }> = [];
    for (const meta of metadataDoc.objects) {
      if (!isSafeStorageKey(meta.key)) {
        throw new Error('PATH_TRAVERSAL_BLOCKED: Metadata contains unsafe object key.');
      }
      const data = objects.get(meta.key);
      if (!data) {
        throw new Error('INTEGRITY_VIOLATION: Object listed in metadata is missing from bundle.');
      }
      if (data.length !== meta.sizeBytes) {
        throw new Error('INTEGRITY_VIOLATION: Object byte-size mismatch against metadata.');
      }
      const actualSha = crypto.createHash('sha256').update(data).digest('hex');
      if (actualSha !== meta.sha256) {
        throw new Error('INTEGRITY_VIOLATION: Object SHA-256 mismatch against metadata.');
      }
      totalBytes += data.length;
      verifiedList.push({ meta, data });
    }
    if (totalBytes !== manifest.totalBytes) {
      throw new Error('INTEGRITY_VIOLATION: Total verified bytes mismatch manifest.');
    }

    if (isDryRun) {
      console.log(
        `[AETHER Storage Restore] DRY_RUN VERIFIED: objects=${verifiedList.length} bytes=${totalBytes}`,
      );
      return {
        valid: true,
        dryRun: true,
        objectCount: manifest.objectCount,
        totalBytes,
        verifiedObjects: verifiedList.length,
        restoredObjects: 0,
        manifest,
      };
    }

    // 7. Restore verified objects ONLY to isolated target
    let restoredObjects = 0;
    if (options.targetLocalDir) {
      const targetRoot = path.resolve(options.targetLocalDir);
      fs.mkdirSync(targetRoot, { recursive: true });
      for (const item of verifiedList) {
        const destPath = resolveSafeRestorePath(targetRoot, item.meta.key);
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.writeFileSync(destPath, item.data);
        restoredObjects += 1;
      }
    } else if (options.targetBucket) {
      const targetClient: StorageRestoreTargetClient =
        options.targetClient ||
        (() => {
          const url = options.supabaseUrl || process.env.SUPABASE_URL || '';
          const key = options.serviceRoleKey || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
          if (!url || !key) {
            throw new Error('SUPABASE_CREDENTIALS_MISSING: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY required.');
          }
          const supa = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
          return {
            async uploadObject(objKey: string, data: Buffer, contentType: string, bucket: string) {
              const { error } = await supa.storage.from(bucket).upload(objKey, data, {
                contentType,
                upsert: true,
              });
              if (error) throw new Error(`STORAGE_RESTORE_UPLOAD_FAILED: ${error.message}`);
            },
          };
        })();

      for (const item of verifiedList) {
        await targetClient.uploadObject(
          item.meta.key,
          item.data,
          item.meta.contentType || 'application/octet-stream',
          options.targetBucket,
        );
        restoredObjects += 1;
      }
    }

    console.log(
      `[AETHER Storage Restore] RESTORED: objects=${restoredObjects} bytes=${totalBytes}`,
    );
    return {
      valid: true,
      dryRun: false,
      objectCount: manifest.objectCount,
      totalBytes,
      verifiedObjects: verifiedList.length,
      restoredObjects,
      manifest,
    };
  } finally {
    safeUnlink(decBundlePath);
    safeUnlink(decMetaPath);
  }
};

if (process.argv[1] && process.argv[1].endsWith('storage-restore.ts')) {
  const backupDir = process.argv[2];
  if (!backupDir) {
    console.error(
      'Usage: tsx scripts/storage-restore.ts <backup_dir> [--dry-run] [--confirm-non-production] [--target-local-dir <dir>] [--target-bucket <bucket>]',
    );
    process.exit(1);
  }
  const confirmed = process.argv.includes('--confirm-non-production');
  const explicitDryRun = process.argv.includes('--dry-run');
  const localIdx = process.argv.indexOf('--target-local-dir');
  const targetLocalDir = localIdx !== -1 ? process.argv[localIdx + 1] : undefined;
  const bucketIdx = process.argv.indexOf('--target-bucket');
  const targetBucket = bucketIdx !== -1 ? process.argv[bucketIdx + 1] : undefined;

  verifyAndRestoreStorage(backupDir, {
    isDryRun: explicitDryRun || !confirmed,
    confirmNonProduction: confirmed,
    targetLocalDir,
    targetBucket,
  })
    .then((res) => {
      console.log(
        JSON.stringify({
          valid: res.valid,
          dryRun: res.dryRun,
          objectCount: res.objectCount,
          verifiedObjects: res.verifiedObjects,
          restoredObjects: res.restoredObjects,
          totalBytes: res.totalBytes,
        }),
      );
    })
    .catch((err) => {
      console.error('STORAGE_RESTORE_FAILED:', err.message);
      process.exit(1);
    });
}
