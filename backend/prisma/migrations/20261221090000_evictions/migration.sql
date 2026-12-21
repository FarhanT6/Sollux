-- An eviction's steps on its legal matter's events, and why a lease ended.
ALTER TABLE "legal_events" ADD COLUMN IF NOT EXISTS "step" TEXT;
ALTER TABLE "leases" ADD COLUMN IF NOT EXISTS "endReason" TEXT;
