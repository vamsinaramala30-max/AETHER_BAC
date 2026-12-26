import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { env, logger } from '../config';

export class SupabaseStorage {
  private client: SupabaseClient | null = null;
  private defaultBucket: string;

  private isBlockedInTestMode(): boolean {
    const isTest = process.env.NODE_ENV === 'test' || process.env.VITEST === 'true';
    return isTest && process.env.ALLOW_LIVE_SUPABASE_IN_TESTS !== 'true';
  }

  private assertSafeForOperation(operation: string): void {
    if (this.isBlockedInTestMode()) {
      throw new Error(
        `TEST_SAFETY_GUARD: Refusing live Supabase Storage ${operation} during tests. Mock StorageService or set ALLOW_LIVE_SUPABASE_IN_TESTS=true for an explicit isolated test bucket.`,
      );
    }
    if (!this.client) {
      throw new Error('Supabase client is not initialized.');
    }
  }

  constructor() {
    this.defaultBucket = env.SUPABASE_STORAGE_BUCKET || 'aether-assets';

    if (this.isBlockedInTestMode()) {
      logger.info('Supabase storage client disabled during tests (TEST_SAFETY_GUARD).');
      return;
    }

    if (env.SUPABASE_URL && (env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_ANON_KEY)) {
      this.client = createClient(
        env.SUPABASE_URL,
        env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_ANON_KEY!,
      );
    } else {
      logger.warn('Supabase storage credentials missing. Cloud operations will be disabled.');
    }
  }

  public async upload(
    fileBuffer: Buffer,
    filePath: string,
    mimeType: string,
    bucket: string = this.defaultBucket,
  ): Promise<{ path: string; url: string }> {
    this.assertSafeForOperation('upload');

    const { data, error } = await this.client!.storage.from(bucket).upload(filePath, fileBuffer, {
      contentType: mimeType,
      upsert: true,
    });

    if (error) {
      logger.error(`Supabase upload error for path '${filePath}':`, error);
      throw error;
    }

    const { data: publicUrlData } = this.client!.storage.from(bucket).getPublicUrl(data.path);

    return {
      path: data.path,
      url: publicUrlData.publicUrl,
    };
  }

  public async delete(filePath: string, bucket: string = this.defaultBucket): Promise<void> {
    this.assertSafeForOperation('delete');

    const { error } = await this.client!.storage.from(bucket).remove([filePath]);
    if (error) {
      logger.error(`Supabase file deletion error for path '${filePath}':`, error);
      throw error;
    }
  }

  public async download(filePath: string, bucket: string = this.defaultBucket): Promise<Buffer> {
    this.assertSafeForOperation('download');

    const { data, error } = await this.client!.storage.from(bucket).download(filePath);
    if (error || !data) {
      logger.error(`Supabase download error for path '${filePath}':`, error);
      throw error || new Error('File download failed.');
    }

    const arrayBuffer = await data.arrayBuffer();
    return Buffer.from(arrayBuffer);
  }

  /**
   * Read-only paginated recursive object listing for a bucket.
   * Folders are identified by `item.id === null` per Supabase Storage API.
   */
  public async listObjects(
    prefix: string = '',
    bucket: string = this.defaultBucket,
    pageSize: number = 1000,
  ): Promise<
    Array<{
      path: string;
      sizeBytes: number;
      contentType: string | null;
      etag: string | null;
      createdAt: string | null;
      updatedAt: string | null;
    }>
  > {
    this.assertSafeForOperation('listObjects');
    const safePageSize = Math.min(Math.max(1, pageSize), 1000);
    const results: Array<{
      path: string;
      sizeBytes: number;
      contentType: string | null;
      etag: string | null;
      createdAt: string | null;
      updatedAt: string | null;
    }> = [];

    const walk = async (currentPrefix: string): Promise<void> => {
      let offset = 0;
      while (true) {
        const { data, error } = await this.client!.storage
          .from(bucket)
          .list(currentPrefix, {
            limit: safePageSize,
            offset,
            sortBy: { column: 'name', order: 'asc' },
          });

        if (error) {
          logger.error(`Supabase list error at prefix '${currentPrefix}':`, error);
          throw error;
        }
        if (!data || data.length === 0) break;

        for (const item of data) {
          const fullPath = currentPrefix ? `${currentPrefix}/${item.name}` : item.name;
          if (item.id === null) {
            await walk(fullPath);
          } else {
            const meta = (item.metadata || {}) as Record<string, unknown>;
            results.push({
              path: fullPath,
              sizeBytes: Number(meta.size || 0),
              contentType: typeof meta.mimetype === 'string' ? meta.mimetype : null,
              etag: typeof meta.eTag === 'string' ? meta.eTag : null,
              createdAt: typeof item.created_at === 'string' ? item.created_at : null,
              updatedAt: typeof item.updated_at === 'string' ? item.updated_at : null,
            });
          }
        }

        if (data.length < safePageSize) break;
        offset += safePageSize;
      }
    };

    await walk(prefix.replace(/^\/+|\/+$/g, ''));
    return results;
  }

  /**
   * Read-only bucket metadata lookup (public flag, limits, allowed MIME types).
   */
  public async getBucketInfo(bucket: string = this.defaultBucket): Promise<{
    id: string;
    name: string;
    public: boolean;
    fileSizeLimit: number | null;
    allowedMimeTypes: string[] | null;
  }> {
    this.assertSafeForOperation('getBucketInfo');
    const { data, error } = await this.client!.storage.getBucket(bucket);
    if (error || !data) {
      logger.error(`Supabase getBucket error for '${bucket}':`, error);
      throw error || new Error(`Bucket '${bucket}' metadata unavailable.`);
    }
    return {
      id: data.id,
      name: data.name,
      public: Boolean(data.public),
      fileSizeLimit: data.file_size_limit ?? null,
      allowedMimeTypes: data.allowed_mime_types ?? null,
    };
  }
}
