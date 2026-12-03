-- Accounts on the provider's autopay: each bill is recorded paid on its autopay date.
ALTER TABLE "utility_accounts" ADD COLUMN IF NOT EXISTS "autopay" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "utility_accounts" ADD COLUMN IF NOT EXISTS "autopayBankAccountId" TEXT;
ALTER TABLE "utility_accounts" ADD COLUMN IF NOT EXISTS "autopayDaysBefore" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "utility_accounts" ADD COLUMN IF NOT EXISTS "autopaySince" TIMESTAMP(3);

DO $$ BEGIN
  ALTER TABLE "utility_accounts" ADD CONSTRAINT "utility_accounts_autopayBankAccountId_fkey"
    FOREIGN KEY ("autopayBankAccountId") REFERENCES "bank_accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
