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
}
