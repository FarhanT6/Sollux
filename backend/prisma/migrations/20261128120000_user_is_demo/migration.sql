-- The demo portfolio account (src/demo): invented data, left out of fetching and the nightly AI passes.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "isDemo" BOOLEAN NOT NULL DEFAULT false;
