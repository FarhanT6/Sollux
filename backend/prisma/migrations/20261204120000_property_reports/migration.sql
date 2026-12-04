-- A deep look at one property: its numbers, taxes and insurance over time, and researched ways to make it earn more.
CREATE TABLE IF NOT EXISTS "property_reports" (
  "id" TEXT NOT NULL,
  "propertyId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'RUNNING',
  "progress" TEXT,
  "model" TEXT,
  "costUsd" DECIMAL(8,4) NOT NULL DEFAULT 0,
  "reportJson" JSONB,
  "error" TEXT,
  "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "finishedAt" TIMESTAMP(3),
  CONSTRAINT "property_reports_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "property_reports_propertyId_startedAt_idx" ON "property_reports"("propertyId", "startedAt");
DO $$ BEGIN
  ALTER TABLE "property_reports" ADD CONSTRAINT "property_reports_propertyId_fkey"
    FOREIGN KEY ("propertyId") REFERENCES "properties"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
