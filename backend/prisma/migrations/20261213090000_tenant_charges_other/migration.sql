-- Charges other than the late fee (a pet fee, parking, damage, keys…): what each was for and when it was charged.
ALTER TABLE "rent_charges" ADD COLUMN IF NOT EXISTS "note" TEXT;
ALTER TABLE "rent_charges" ADD COLUMN IF NOT EXISTS "chargedOn" DATE;
-- Several of them can fall in one month; the late fee stays one a month.
DROP INDEX IF EXISTS "rent_charges_leaseId_periodDate_kind_key";
CREATE INDEX IF NOT EXISTS "rent_charges_leaseId_periodDate_idx" ON "rent_charges"("leaseId", "periodDate");
CREATE UNIQUE INDEX IF NOT EXISTS "rent_charges_late_fee_once" ON "rent_charges"("leaseId", "periodDate") WHERE "kind" = 'LATE_FEE';
