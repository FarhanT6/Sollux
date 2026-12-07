-- What applying an incoming payment recorded (rent, utility and deposit ids), so Undo removes exactly that.
ALTER TABLE "incoming_transactions" ADD COLUMN IF NOT EXISTS "appliedRefsJson" JSONB;
