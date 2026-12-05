-- Who gives a website's verification code: Sollux from the inbox, or only the owner.
ALTER TABLE "utility_accounts" ADD COLUMN IF NOT EXISTS "codeFrom" TEXT;
ALTER TABLE "utility_accounts" ADD COLUMN IF NOT EXISTS "codeFromSetBy" TEXT;
