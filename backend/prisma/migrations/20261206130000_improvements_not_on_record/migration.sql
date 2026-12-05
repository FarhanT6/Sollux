-- Changes the owner made that the county's record does not show, and what each added to the building.
ALTER TABLE "improvements" ADD COLUMN IF NOT EXISTS "notOnRecord" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "improvements" ADD COLUMN IF NOT EXISTS "permitted" BOOLEAN;
ALTER TABLE "improvements" ADD COLUMN IF NOT EXISTS "addedSqft" INTEGER;
ALTER TABLE "improvements" ADD COLUMN IF NOT EXISTS "addedBedrooms" DOUBLE PRECISION;
ALTER TABLE "improvements" ADD COLUMN IF NOT EXISTS "addedBathrooms" DOUBLE PRECISION;
ALTER TABLE "improvements" ADD COLUMN IF NOT EXISTS "addedUnits" INTEGER;
