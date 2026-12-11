-- To-dos for each property: added by the owner, read from emails, or made from Sollux's own records.
CREATE TABLE IF NOT EXISTS "property_tasks" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "propertyId" TEXT,
  "title" TEXT NOT NULL,
  "detail" TEXT,
  "category" TEXT NOT NULL DEFAULT 'OTHER',
  "priority" TEXT NOT NULL DEFAULT 'NORMAL',
  "dueDate" TIMESTAMP(3),
  "status" TEXT NOT NULL DEFAULT 'OPEN',
  "source" TEXT NOT NULL DEFAULT 'OWNER',
  "sourceRef" TEXT,
  "sourceFrom" TEXT,
  "sourceSubject" TEXT,
  "sourceUrl" TEXT,
  "sourceAt" TIMESTAMP(3),
  "checkJson" JSONB,
  "utilityAccountId" TEXT,
  "leaseId" TEXT,
  "loanId" TEXT,
  "policyId" TEXT,
  "noticeId" TEXT,
  "repairId" TEXT,
  "taxAssessmentId" TEXT,
  "reviewReason" TEXT,
  "reviewEvidence" TEXT,
  "reviewAt" TIMESTAMP(3),
  "deniedEvidence" TEXT,
  "deniedAt" TIMESTAMP(3),
  "doneAt" TIMESTAMP(3),
  "doneBy" TEXT,
  "doneNote" TEXT,
  "lastCheckedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "property_tasks_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "property_tasks_userId_sourceRef_key" ON "property_tasks"("userId", "sourceRef");
CREATE INDEX IF NOT EXISTS "property_tasks_userId_status_idx" ON "property_tasks"("userId", "status");
CREATE INDEX IF NOT EXISTS "property_tasks_propertyId_status_idx" ON "property_tasks"("propertyId", "status");
CREATE INDEX IF NOT EXISTS "property_tasks_utilityAccountId_idx" ON "property_tasks"("utilityAccountId");
DO $$ BEGIN
  ALTER TABLE "property_tasks" ADD CONSTRAINT "property_tasks_propertyId_fkey" FOREIGN KEY ("propertyId") REFERENCES "properties"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
