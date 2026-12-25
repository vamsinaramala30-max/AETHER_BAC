import fs from 'fs/promises';
import path from 'path';
import { appConfig, logger } from '../config';

export class LocalStorage {
  private baseDir: string;

  constructor() {
    this.baseDir = path.resolve(process.cwd(), 'uploads');
    this.ensureBaseDirectory();
  }

  private async ensureBaseDirectory(): Promise<void> {
    try {
      await fs.mkdir(this.baseDir, { recursive: true });
    } catch (error) {
      logger.error('Failed to create local upload directory:', error);
    }
  }

  private resolveSafePath(bucket: string, filePath: string): { fullPath: string; relativePath: string } {
    if (
      !bucket ||
      !filePath ||
      bucket.includes('\0') ||
      filePath.includes('\0') ||
      path.isAbsolute(bucket) ||
      path.isAbsolute(filePath)
    ) {
      throw new Error('Invalid local storage path');
    }

    const basePrefix = this.baseDir.endsWith(path.sep)
      ? this.baseDir
      : `${this.baseDir}${path.sep}`;
    const bucketDir = path.resolve(this.baseDir, bucket);
    if (!bucketDir.startsWith(basePrefix)) {
      throw new Error('Invalid storage bucket path');
    }

    const fullPath = path.resolve(bucketDir, filePath);
    const bucketPrefix = bucketDir.endsWith(path.sep) ? bucketDir : `${bucketDir}${path.sep}`;
    if (!fullPath.startsWith(bucketPrefix)) {
      throw new Error('Path traversal detected in local storage path');
    }

    const relativePath = path.relative(this.baseDir, fullPath).replace(/\\/g, '/');
    return { fullPath, relativePath };
  }

  public async upload(
    fileBuffer: Buffer,
    filePath: string,
    bucket: string = 'default',
  ): Promise<{ path: string; url: string }> {
    const { fullPath, relativePath } = this.resolveSafePath(bucket, filePath);
    const targetDir = path.dirname(fullPath);

    await fs.mkdir(targetDir, { recursive: true });
    await fs.writeFile(fullPath, fileBuffer);

    const url = `${appConfig.url}/uploads/${relativePath}`;

    return { path: relativePath, url };
  }

  public async delete(filePath: string, bucket: string = 'default'): Promise<void> {
    const { fullPath } = this.resolveSafePath(bucket, filePath);
    try {
      await fs.unlink(fullPath);
    } catch (error) {
      logger.warn(
        `LocalStorage file deletion failed or file not found at path ${fullPath}:`,
        error,
      );
    }
  }

  public async getBuffer(filePath: string, bucket: string = 'default'): Promise<Buffer> {
    const { fullPath } = this.resolveSafePath(bucket, filePath);
    return fs.readFile(fullPath);
  }
}
