-- Forward-only, non-destructive additive migration.
-- Adds the missing nullable pgvector column expected by prisma/schema.prisma
-- (model KnowledgeBase -> @@map("knowledge_base")).
-- Do NOT apply to production until verified encrypted backup/recovery drill passes.
ALTER TABLE "public"."knowledge_base"
  ADD COLUMN IF NOT EXISTS "embedding" vector;
