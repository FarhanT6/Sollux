-- Refinances: a loan paid off from a new loan, cross-collateral and released properties.
ALTER TABLE "loans" ADD COLUMN IF NOT EXISTS "paidOffAt" TIMESTAMP(3);
ALTER TABLE "loans" ADD COLUMN IF NOT EXISTS "payoffAmount" DECIMAL(14,2);
ALTER TABLE "loans" ADD COLUMN IF NOT EXISTS "endReason" TEXT;
ALTER TABLE "loans" ADD COLUMN IF NOT EXISTS "refinancedById" TEXT;

CREATE TABLE IF NOT EXISTS "loan_collateral" (
  "id" TEXT NOT NULL,
  "loanId" TEXT NOT NULL,
  "propertyId" TEXT NOT NULL,
  "releasedAt" TIMESTAMP(3),
  "releaseNote" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "loan_collateral_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "loan_collateral_loanId_propertyId_key" ON "loan_collateral"("loanId", "propertyId");
CREATE INDEX IF NOT EXISTS "loan_collateral_propertyId_idx" ON "loan_collateral"("propertyId");
DO $$ BEGIN
  ALTER TABLE "loan_collateral" ADD CONSTRAINT "loan_collateral_loanId_fkey" FOREIGN KEY ("loanId") REFERENCES "loans"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "loan_collateral" ADD CONSTRAINT "loan_collateral_propertyId_fkey" FOREIGN KEY ("propertyId") REFERENCES "properties"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS "loan_refinances" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "date" TIMESTAMP(3) NOT NULL,
  "newLoanId" TEXT NOT NULL,
  "newLoanCreated" BOOLEAN NOT NULL DEFAULT false,
  "newAmount" DECIMAL(14,2) NOT NULL,
  "paidOffJson" JSONB NOT NULL,
  "usesJson" JSONB NOT NULL,
  "collateralJson" JSONB NOT NULL,
  "notes" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "loan_refinances_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "loan_refinances_userId_date_idx" ON "loan_refinances"("userId", "date");
