-- A checking or savings account can be the owner's or a household member's own, listed on Personal under whose it is.
ALTER TABLE "bank_accounts" ADD COLUMN IF NOT EXISTS "isPersonal" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "bank_accounts" ADD COLUMN IF NOT EXISTS "memberId" TEXT;
