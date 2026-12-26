-- What the owner says of a bank line: for its payee or this line only, the record made from it, and records it is not.
ALTER TABLE "bank_lines" ADD COLUMN IF NOT EXISTS "ownerAll" BOOLEAN;
ALTER TABLE "bank_lines" ADD COLUMN IF NOT EXISTS "ownerRef" TEXT;
ALTER TABLE "bank_lines" ADD COLUMN IF NOT EXISTS "notRefs" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
