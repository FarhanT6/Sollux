-- Where on the county's site a tax lookup read each year, shown with the year's breakdown on the Taxes page.
ALTER TABLE "tax_assessments" ADD COLUMN IF NOT EXISTS "sourceNote" TEXT;
