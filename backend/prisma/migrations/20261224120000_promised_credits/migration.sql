-- A credit a provider promised on an account (a charge waived), checked against the next bill.
CREATE TABLE IF NOT EXISTS "promised_credits" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "utilityAccountId" TEXT NOT NULL,
  "amount" DECIMAL(10,2) NOT NULL,
  "reason" TEXT NOT NULL,
  "forStatementId" TEXT,
  "promisedOn" TIMESTAMP(3) NOT NULL,
  "expectedBy" TIMESTAMP(3),
  "reference" TEXT,
  "notes" TEXT,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "checkedStatementId" TEXT,
  "checkedAt" TIMESTAMP(3),
  "checkNote" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "promised_credits_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "promised_credits_utilityAccountId_status_idx" ON "promised_credits"("utilityAccountId", "status");
DO $$ BEGIN
  ALTER TABLE "promised_credits" ADD CONSTRAINT "promised_credits_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "promised_credits" ADD CONSTRAINT "promised_credits_utilityAccountId_fkey" FOREIGN KEY ("utilityAccountId") REFERENCES "utility_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
