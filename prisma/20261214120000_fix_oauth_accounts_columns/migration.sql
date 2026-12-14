-- Add the missing token columns the Prisma model expects
ALTER TABLE "oauth_accounts"
  ADD COLUMN IF NOT EXISTS "accessToken" TEXT,
  ADD COLUMN IF NOT EXISTS "refreshToken" TEXT,
  ADD COLUMN IF NOT EXISTS "expiresAt" TIMESTAMP(3);

-- Copy existing data from the old snake_case columns (only fills empty cells)
UPDATE "oauth_accounts" SET "accessToken" = "access_token"
  WHERE "accessToken" IS NULL AND "access_token" IS NOT NULL;

UPDATE "oauth_accounts" SET "refreshToken" = "refresh_token"
  WHERE "refreshToken" IS NULL AND "refresh_token" IS NOT NULL;

UPDATE "oauth_accounts" SET "expiresAt" = ("expires_at" AT TIME ZONE 'UTC')
  WHERE "expiresAt" IS NULL AND "expires_at" IS NOT NULL;

UPDATE "oauth_accounts" SET "userId" = "user_id"
  WHERE "userId" IS NULL AND "user_id" IS NOT NULL;

UPDATE "oauth_accounts" SET "providerAccountId" = "provider_account_id"
  WHERE "providerAccountId" IS NULL AND "provider_account_id" IS NOT NULL;

UPDATE "oauth_accounts" SET "createdAt" = "created_at"
  WHERE "createdAt" IS NULL AND "created_at" IS NOT NULL;

UPDATE "oauth_accounts" SET "updatedAt" = "updated_at"
  WHERE "updatedAt" IS NULL AND "updated_at" IS NOT NULL;

UPDATE "oauth_accounts" SET "createdAt" = CURRENT_TIMESTAMP WHERE "createdAt" IS NULL;
UPDATE "oauth_accounts" SET "updatedAt" = CURRENT_TIMESTAMP WHERE "updatedAt" IS NULL;

ALTER TABLE "oauth_accounts" ALTER COLUMN "createdAt" SET DEFAULT CURRENT_TIMESTAMP;

-- The app no longer writes the old columns, so stop them blocking new inserts
ALTER TABLE "oauth_accounts"
  ALTER COLUMN "created_at" DROP NOT NULL,
  ALTER COLUMN "updated_at" DROP NOT NULL;

ALTER TABLE "oauth_accounts"
  ALTER COLUMN "created_at" SET DEFAULT CURRENT_TIMESTAMP,
  ALTER COLUMN "updated_at" SET DEFAULT CURRENT_TIMESTAMP;

-- Hardening steps: each is skipped (not failed) if existing data blocks it
DO $$ BEGIN
  ALTER TABLE "oauth_accounts" ALTER COLUMN "userId" SET NOT NULL;
EXCEPTION WHEN OTHERS THEN RAISE NOTICE 'skipped userId NOT NULL: %', SQLERRM;
END $$;

DO $$ BEGIN
  ALTER TABLE "oauth_accounts" ALTER COLUMN "providerAccountId" SET NOT NULL;
EXCEPTION WHEN OTHERS THEN RAISE NOTICE 'skipped providerAccountId NOT NULL: %', SQLERRM;
END $$;

DO $$ BEGIN
  ALTER TABLE "oauth_accounts" ALTER COLUMN "createdAt" SET NOT NULL;
  ALTER TABLE "oauth_accounts" ALTER COLUMN "updatedAt" SET NOT NULL;
EXCEPTION WHEN OTHERS THEN RAISE NOTICE 'skipped timestamp NOT NULL: %', SQLERRM;
END $$;

DO $$ BEGIN
  CREATE UNIQUE INDEX IF NOT EXISTS "oauth_accounts_provider_providerAccountId_key"
    ON "oauth_accounts"("provider", "providerAccountId");
EXCEPTION WHEN OTHERS THEN RAISE NOTICE 'skipped unique index: %', SQLERRM;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'oauth_accounts_userId_fkey') THEN
    ALTER TABLE "oauth_accounts"
      ADD CONSTRAINT "oauth_accounts_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "users"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
EXCEPTION WHEN OTHERS THEN RAISE NOTICE 'skipped userId foreign key: %', SQLERRM;
END $$;
