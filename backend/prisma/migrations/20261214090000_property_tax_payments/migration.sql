-- Property tax payments: each part of a payment to the county, on the parcel it paid.
CREATE TABLE IF NOT EXISTS "property_tax_payments" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "propertyId" TEXT NOT NULL,
  "groupId" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "taxYear" TEXT NOT NULL,
  "taxAssessmentId" TEXT,
  "installment" INTEGER,
  "taxDefaultId" TEXT,
  "amount" DECIMAL(12,2) NOT NULL,
  "fee" DECIMAL(12,2),
  "date" TIMESTAMP(3) NOT NULL,
  "method" TEXT,
  "confirmation" TEXT,
  "bankAccountId" TEXT,
  "notes" TEXT,
  "undoJson" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "property_tax_payments_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "property_tax_payments_userId_groupId_idx" ON "property_tax_payments"("userId", "groupId");
CREATE INDEX IF NOT EXISTS "property_tax_payments_propertyId_date_idx" ON "property_tax_payments"("propertyId", "date");
DO $$ BEGIN
  ALTER TABLE "property_tax_payments" ADD CONSTRAINT "property_tax_payments_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "property_tax_payments" ADD CONSTRAINT "property_tax_payments_propertyId_fkey" FOREIGN KEY ("propertyId") REFERENCES "properties"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "property_tax_payments" ADD CONSTRAINT "property_tax_payments_taxAssessmentId_fkey" FOREIGN KEY ("taxAssessmentId") REFERENCES "tax_assessments"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "property_tax_payments" ADD CONSTRAINT "property_tax_payments_taxDefaultId_fkey" FOREIGN KEY ("taxDefaultId") REFERENCES "tax_defaults"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
