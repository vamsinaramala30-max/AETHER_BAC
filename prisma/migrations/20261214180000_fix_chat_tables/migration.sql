-- Chat conversations must be allowed without a project (schema.prisma says projectId is optional).
ALTER TABLE "conversations" ALTER COLUMN "project_id" DROP NOT NULL;

-- messages.role is a database enum in production, but schema.prisma uses plain text.
-- Converting enum -> text keeps every existing value. Skipped if it is already text.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'messages'
      AND column_name = 'role'
      AND udt_name <> 'text'
  ) THEN
    ALTER TABLE "messages" ALTER COLUMN "role" DROP DEFAULT;
    ALTER TABLE "messages" ALTER COLUMN "role" TYPE TEXT USING "role"::text;
    ALTER TABLE "messages" ALTER COLUMN "role" SET DEFAULT 'USER';
  END IF;
END $$;
