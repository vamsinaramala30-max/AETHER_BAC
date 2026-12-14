-- 1) Make sure every column the Prisma model expects exists.
--    (Production already has some of these; a fresh database does not.)
ALTER TABLE "oauth_accounts"
  ADD COLUMN IF NOT EXISTS "userId" UUID,
  ADD COLUMN IF NOT EXISTS "providerAccountId" TEXT,
  ADD COLUMN IF NOT EXISTS "accessToken" TEXT,
  ADD COLUMN IF NOT EXISTS "refreshToken" TEXT,
  ADD COLUMN IF NOT EXISTS "expiresAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "createdAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "updatedAt" TIMESTAMP(3);

-- 2) Copy data from the old snake_case columns, only where both columns exist
--    and the new cell is still empty. Nothing is deleted or overwritten.
DO $$
DECLARE
  pair text[];
BEGIN
  FOREACH pair SLICE 1 IN ARRAY ARRAY[
    ['user_id', 'userId'],
    ['provider_account_id', 'providerAccountId'],
    ['access_token', 'accessToken'],
    ['refresh_token', 'refreshToken'],
    ['created_at', 'createdAt'],
    ['updated_at', 'updatedAt']
  ] LOOP
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema = 'public' AND table_name = 'oauth_accounts' AND column_name = pair[1])
       AND EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema = 'public' AND table_name = 'oauth_accounts' AND column_name = pair[2]) THEN
      EXECUTE format(
        'UPDATE "oauth_accounts" SET %I = %I WHERE %I IS NULL AND %I IS NOT NULL',
        pair[2], pair[1], pair[2], pair[1]
      );
    END IF;
  END LOOP;

  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = 'oauth_accounts' AND column_name = 'expires_at') THEN
    UPDATE "oauth_accounts"
      SET "expiresAt" = ("expires_at"::timestamptz AT TIME ZONE 'UTC')
      WHERE "expiresAt" IS NULL AND "expires_at" IS NOT NULL;
  END IF;
END $$;

-- 3) Fill anything still empty, and set defaults
UPDATE "oauth_accounts" SET "createdAt" = CURRENT_TIMESTAMP WHERE "createdAt" IS NULL;
UPDATE "oauth_accounts" SET "updatedAt" = CURRENT_TIMESTAMP WHERE "updatedAt" IS NULL;
ALTER TABLE "oauth_accounts" ALTER COLUMN "createdAt" SET DEFAULT CURRENT_TIMESTAMP;

-- 4) The app no longer writes the old columns, so stop them blocking new inserts
DO $$ BEGIN
  ALTER TABLE "oauth_accounts" ALTER COLUMN "created_at" DROP NOT NULL;
  ALTER TABLE "oauth_accounts" ALTER COLUMN "created_at" SET DEFAULT CURRENT_TIMESTAMP;
EXCEPTION WHEN OTHERS THEN RAISE NOTICE 'skipped created_at change: %', SQLERRM;
END $$;

DO $$ BEGIN
  ALTER TABLE "oauth_accounts" ALTER COLUMN "updated_at" DROP NOT NULL;
  ALTER TABLE "oauth_accounts" ALTER COLUMN "updated_at" SET DEFAULT CURRENT_TIMESTAMP;
EXCEPTION WHEN OTHERS THEN RAISE NOTICE 'skipped updated_at change: %', SQLERRM;
END $$;

-- 5) Hardening: each step is skipped (not failed) if existing data blocks it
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
