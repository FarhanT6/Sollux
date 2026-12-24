-- Later years left unpaid that a tax default's redemption also pays (California adds each to the parcel's default).
ALTER TABLE "tax_defaults" ADD COLUMN IF NOT EXISTS "coversYears" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
