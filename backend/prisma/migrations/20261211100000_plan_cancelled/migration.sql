-- A payment arrangement ended before it was paid off: when, by whom (OWNER or PROVIDER) and why.
ALTER TABLE "payment_plans" ADD COLUMN IF NOT EXISTS "cancelledAt" TIMESTAMP(3);
ALTER TABLE "payment_plans" ADD COLUMN IF NOT EXISTS "cancelledBy" TEXT;
ALTER TABLE "payment_plans" ADD COLUMN IF NOT EXISTS "cancelReason" TEXT;
