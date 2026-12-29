-- Which account a bill payment came from, found among the bank's own lines when it was logged without one.
ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "accountBy" TEXT;
ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "bankLineId" TEXT;
