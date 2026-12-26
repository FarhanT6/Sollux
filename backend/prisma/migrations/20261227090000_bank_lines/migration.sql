-- Every line the bank reports on the owner's connected accounts, for Where it went → Bank check.
CREATE TABLE IF NOT EXISTS "bank_lines" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "bankAccountId" TEXT NOT NULL,
  "plaidTransactionId" TEXT NOT NULL,
  "date" TIMESTAMP(3) NOT NULL,
  "amount" DECIMAL(12,2) NOT NULL,
  "name" TEXT NOT NULL,
  "merchantName" TEXT,
  "category" TEXT,
  "detailedCategory" TEXT,
  "channel" TEXT,
  "checkNumber" TEXT,
  "pending" BOOLEAN NOT NULL DEFAULT false,
  "ownerKind" TEXT,
  "ownerNote" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "bank_lines_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "bank_lines_plaidTransactionId_key" ON "bank_lines"("plaidTransactionId");
CREATE INDEX IF NOT EXISTS "bank_lines_userId_date_idx" ON "bank_lines"("userId", "date");
CREATE INDEX IF NOT EXISTS "bank_lines_bankAccountId_date_idx" ON "bank_lines"("bankAccountId", "date");
DO $$ BEGIN
  ALTER TABLE "bank_lines" ADD CONSTRAINT "bank_lines_bankAccountId_fkey" FOREIGN KEY ("bankAccountId") REFERENCES "bank_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
