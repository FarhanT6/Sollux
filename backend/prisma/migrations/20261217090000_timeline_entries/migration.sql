-- What happened, as the owner logged it: a call, a text, something a tenant did or said (Rent & tenants → Timeline).
CREATE TABLE IF NOT EXISTS "timeline_entries" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "propertyId" TEXT,
  "leaseId" TEXT,
  "tenantId" TEXT,
  "occurredAt" TIMESTAMP(3) NOT NULL,
  "hasTime" BOOLEAN NOT NULL DEFAULT false,
  "kind" TEXT NOT NULL DEFAULT 'NOTE',
  "who" TEXT,
  "whoName" TEXT,
  "title" TEXT NOT NULL,
  "detail" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "timeline_entries_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "timeline_entries_userId_occurredAt_idx" ON "timeline_entries"("userId", "occurredAt");
CREATE INDEX IF NOT EXISTS "timeline_entries_propertyId_idx" ON "timeline_entries"("propertyId");
CREATE INDEX IF NOT EXISTS "timeline_entries_leaseId_idx" ON "timeline_entries"("leaseId");
CREATE INDEX IF NOT EXISTS "timeline_entries_tenantId_idx" ON "timeline_entries"("tenantId");
DO $$ BEGIN
  ALTER TABLE "timeline_entries" ADD CONSTRAINT "timeline_entries_propertyId_fkey" FOREIGN KEY ("propertyId") REFERENCES "properties"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
