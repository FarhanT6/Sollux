-- Things financed through a bill account (a phone on the carrier's installment plan), paid on its bills.
CREATE TABLE IF NOT EXISTS "financed_items" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "utilityAccountId" TEXT NOT NULL,
  "label" TEXT NOT NULL,
  "lineLast4" TEXT,
  "monthly" DECIMAL(12,2) NOT NULL,
  "totalAmount" DECIMAL(12,2),
  "paymentsMade" INTEGER NOT NULL,
  "paymentsTotal" INTEGER NOT NULL,
  "remaining" DECIMAL(12,2),
  "asOf" TIMESTAMP(3) NOT NULL,
  "paidOffAt" TIMESTAMP(3),
  "notes" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "financed_items_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "financed_items_utilityAccountId_idx" ON "financed_items"("utilityAccountId");
DO $$ BEGIN
  ALTER TABLE "financed_items" ADD CONSTRAINT "financed_items_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "financed_items" ADD CONSTRAINT "financed_items_utilityAccountId_fkey" FOREIGN KEY ("utilityAccountId") REFERENCES "utility_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
