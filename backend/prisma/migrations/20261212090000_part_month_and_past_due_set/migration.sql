-- The part month charged the month after move-in (the move-in month in full).
ALTER TABLE "leases" ADD COLUMN IF NOT EXISTS "proratedNextMonth" BOOLEAN NOT NULL DEFAULT false;

-- The past due set by hand right after a payment.
CREATE TABLE IF NOT EXISTS "back_rent_adjustments" (
  "id" TEXT NOT NULL,
  "leaseId" TEXT NOT NULL,
  "amount" DECIMAL(10,2) NOT NULL,
  "setTo" DECIMAL(10,2) NOT NULL,
  "afterPaymentId" TEXT,
  "onDate" DATE NOT NULL,
  "afterCreatedAt" TIMESTAMP(3) NOT NULL,
  "note" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "back_rent_adjustments_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "back_rent_adjustments_leaseId_idx" ON "back_rent_adjustments"("leaseId");
DO $$ BEGIN
  ALTER TABLE "back_rent_adjustments" ADD CONSTRAINT "back_rent_adjustments_leaseId_fkey" FOREIGN KEY ("leaseId") REFERENCES "leases"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
