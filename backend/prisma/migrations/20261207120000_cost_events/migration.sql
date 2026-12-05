-- Everything Sollux pays for, per account: what is not Claude's tokens, the web searches beside them,
-- and the usage allowance the admin sets per account.
CREATE TABLE IF NOT EXISTS "cost_events" (
  "id" TEXT NOT NULL,
  "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "userId" TEXT,
  "kind" TEXT NOT NULL,
  "feature" TEXT NOT NULL,
  "quantity" DOUBLE PRECISION NOT NULL,
  "costUsd" DECIMAL(12,6) NOT NULL,
  CONSTRAINT "cost_events_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "cost_events_at_idx" ON "cost_events"("at");
CREATE INDEX IF NOT EXISTS "cost_events_userId_at_idx" ON "cost_events"("userId", "at");
ALTER TABLE "ai_usage" ADD COLUMN IF NOT EXISTS "webSearches" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "usageAllowanceUsd" DECIMAL(10,2);
