CREATE TABLE IF NOT EXISTS "activity_logs" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "branchId" TEXT,
  "actorType" TEXT NOT NULL,
  "actorId" TEXT,
  "source" TEXT NOT NULL,
  "event" TEXT NOT NULL,
  "method" TEXT,
  "path" TEXT NOT NULL,
  "target" TEXT,
  "details" JSONB,
  "status" INTEGER,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "activity_logs_createdAt_id_idx" ON "activity_logs" ("createdAt", "id");
CREATE INDEX IF NOT EXISTS "activity_logs_branchId_createdAt_idx" ON "activity_logs" ("branchId", "createdAt");
CREATE INDEX IF NOT EXISTS "activity_logs_actorType_actorId_createdAt_idx" ON "activity_logs" ("actorType", "actorId", "createdAt");
