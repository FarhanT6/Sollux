-- A 3-day notice keeps what it said as served: who it was to, the premises, who the rent is paid to.
ALTER TABLE "rent_notices" ADD COLUMN IF NOT EXISTS "detailsJson" JSONB;
