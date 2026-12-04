-- What each fetch came to, and what Sollux learns about each kind of billing portal.
CREATE TABLE IF NOT EXISTS "fetch_outcomes" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "utilityAccountId" TEXT NOT NULL,
  "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "code" TEXT NOT NULL,
  "detail" TEXT,
  "host" TEXT,
  "vendor" TEXT,
  "via" TEXT,
  CONSTRAINT "fetch_outcomes_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "fetch_outcomes_utilityAccountId_at_idx" ON "fetch_outcomes"("utilityAccountId", "at");
CREATE INDEX IF NOT EXISTS "fetch_outcomes_userId_at_idx" ON "fetch_outcomes"("userId", "at");
CREATE INDEX IF NOT EXISTS "fetch_outcomes_vendor_code_at_idx" ON "fetch_outcomes"("vendor", "code", "at");
DO $$ BEGIN
  ALTER TABLE "fetch_outcomes" ADD CONSTRAINT "fetch_outcomes_utilityAccountId_fkey"
    FOREIGN KEY ("utilityAccountId") REFERENCES "utility_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS "portal_playbooks" (
  "key" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "givesPdfs" BOOLEAN,
  "pdfRoute" JSONB,
  "triedNoPdf" JSONB,
  "pdfRuns" INTEGER NOT NULL DEFAULT 0,
  "pageRuns" INTEGER NOT NULL DEFAULT 0,
  "failedRuns" INTEGER NOT NULL DEFAULT 0,
  "lastCode" TEXT,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "portal_playbooks_pkey" PRIMARY KEY ("key")
);
