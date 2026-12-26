-- A tenant's payment that bounced, kept out of rent_payments; deposits the bank says came back.
CREATE TABLE IF NOT EXISTS "bounced_rent_payments" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "leaseId" TEXT NOT NULL,
  "payments" JSONB NOT NULL,
  "amount" DECIMAL(10,2) NOT NULL,
  "paidDate" TIMESTAMP(3) NOT NULL,
  "periodDate" TIMESTAMP(3) NOT NULL,
  "method" TEXT NOT NULL,
  "bankAccountId" TEXT,
  "returnedOn" TIMESTAMP(3) NOT NULL,
  "reason" TEXT,
  "bankFee" DECIMAL(10,2),
  "bankFeeExpenseId" TEXT,
  "tenantFee" DECIMAL(10,2),
  "tenantFeeChargeId" TEXT,
  "tenantFeeOnBalance" BOOLEAN NOT NULL DEFAULT false,
  "wasPending" BOOLEAN NOT NULL DEFAULT false,
  "source" TEXT NOT NULL DEFAULT 'OWNER',
  "returnedDepositId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "bounced_rent_payments_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "bounced_rent_payments_leaseId_idx" ON "bounced_rent_payments"("leaseId");
CREATE INDEX IF NOT EXISTS "bounced_rent_payments_userId_idx" ON "bounced_rent_payments"("userId");
DO $$ BEGIN
  ALTER TABLE "bounced_rent_payments" ADD CONSTRAINT "bounced_rent_payments_leaseId_fkey" FOREIGN KEY ("leaseId") REFERENCES "leases"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS "returned_deposits" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "bankAccountId" TEXT,
  "amount" DECIMAL(10,2) NOT NULL,
  "returnedOn" TIMESTAMP(3) NOT NULL,
  "checkNumber" TEXT,
  "reason" TEXT,
  "bankFee" DECIMAL(10,2),
  "source" TEXT NOT NULL,
  "refs" TEXT NOT NULL,
  "detail" TEXT,
  "status" TEXT NOT NULL DEFAULT 'WAITING',
  "bouncedId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "returned_deposits_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "returned_deposits_userId_status_idx" ON "returned_deposits"("userId", "status");
