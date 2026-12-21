-- The owner's note of what a cash, check or app entry was for.
ALTER TABLE "wallet_movements" ADD COLUMN IF NOT EXISTS "note" TEXT;
