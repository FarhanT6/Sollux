-- The late penalty and cost charged on each property tax installment, paid or owed: a year paid late kept only its
-- installments, so its penalty was in no figure.
ALTER TABLE "tax_assessments" ADD COLUMN IF NOT EXISTS "installment1Penalty" DECIMAL(12,2);
ALTER TABLE "tax_assessments" ADD COLUMN IF NOT EXISTS "installment2Penalty" DECIMAL(12,2);
