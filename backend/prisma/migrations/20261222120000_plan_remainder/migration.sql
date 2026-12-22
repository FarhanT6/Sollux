-- Where a payment plan's leftover goes (LAST, FIRST, OWN or an installment number).
ALTER TABLE "payment_plans" ADD COLUMN IF NOT EXISTS "remainderOn" TEXT;
