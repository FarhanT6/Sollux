-- A payment arrangement's down payment with its own due date, and when (and by which payment) it was paid.
ALTER TABLE "payment_plans" ADD COLUMN IF NOT EXISTS "downPaymentDue" TIMESTAMP(3);
ALTER TABLE "payment_plans" ADD COLUMN IF NOT EXISTS "downPaymentPaidAt" TIMESTAMP(3);
ALTER TABLE "payment_plans" ADD COLUMN IF NOT EXISTS "downPaymentPaymentId" TEXT;
