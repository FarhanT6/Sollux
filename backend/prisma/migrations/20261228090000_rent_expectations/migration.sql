-- The owner's own figure for what a tenant will pay, for one month or every month (lib/rentForecast.ts).
CREATE TABLE IF NOT EXISTS "rent_expectations" (
  "id" TEXT NOT NULL,
  "leaseId" TEXT NOT NULL,
  "periodDate" TIMESTAMP(3),
  "amount" DECIMAL(10,2) NOT NULL,
  "note" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "rent_expectations_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "rent_expectations_leaseId_periodDate_idx" ON "rent_expectations"("leaseId", "periodDate");
CREATE UNIQUE INDEX IF NOT EXISTS "rent_expectations_one_a_month" ON "rent_expectations"("leaseId", "periodDate") WHERE "periodDate" IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "rent_expectations_one_every_month" ON "rent_expectations"("leaseId") WHERE "periodDate" IS NULL;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'rent_expectations_leaseId_fkey') THEN
    ALTER TABLE "rent_expectations" ADD CONSTRAINT "rent_expectations_leaseId_fkey"
      FOREIGN KEY ("leaseId") REFERENCES "leases"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
