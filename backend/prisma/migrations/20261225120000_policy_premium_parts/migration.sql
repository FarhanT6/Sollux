-- A policy's premium part by part, its agency fee, every limit printed, and the account whose documents gave it.
ALTER TABLE "insurance_policies" ADD COLUMN IF NOT EXISTS "premiumLinesJson" JSONB;
ALTER TABLE "insurance_policies" ADD COLUMN IF NOT EXISTS "agencyFee" DECIMAL(10,2);
ALTER TABLE "insurance_policies" ADD COLUMN IF NOT EXISTS "coverageJson" JSONB;
ALTER TABLE "insurance_policies" ADD COLUMN IF NOT EXISTS "accountRef" TEXT;
