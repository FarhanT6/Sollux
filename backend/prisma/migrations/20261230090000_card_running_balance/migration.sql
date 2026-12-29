-- Card records can be edited, and a card's balance follows its use between statements.
ALTER TABLE "credit_cards" ADD COLUMN IF NOT EXISTS "balanceSetAt" TIMESTAMP(3);

ALTER TABLE "card_statements" ADD COLUMN IF NOT EXISTS "ownerEdited" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "card_payments" ADD COLUMN IF NOT EXISTS "printedDate" TIMESTAMP(3);
ALTER TABLE "card_payments" ADD COLUMN IF NOT EXISTS "printedAmount" DECIMAL(12,2);
ALTER TABLE "card_payments" ADD COLUMN IF NOT EXISTS "paidLineId" TEXT;
ALTER TABLE "card_payments" ADD COLUMN IF NOT EXISTS "cardLineId" TEXT;
ALTER TABLE "card_payments" ADD COLUMN IF NOT EXISTS "pending" BOOLEAN NOT NULL DEFAULT false;
CREATE UNIQUE INDEX IF NOT EXISTS "card_payments_paidLineId_key" ON "card_payments"("paidLineId");
CREATE UNIQUE INDEX IF NOT EXISTS "card_payments_cardLineId_key" ON "card_payments"("cardLineId");

ALTER TABLE "card_transactions" ADD COLUMN IF NOT EXISTS "cardLineId" TEXT;
ALTER TABLE "card_transactions" ADD COLUMN IF NOT EXISTS "pending" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "card_transactions" ADD COLUMN IF NOT EXISTS "ownerEdited" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "card_transactions" ADD COLUMN IF NOT EXISTS "printedKey" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "card_transactions_cardLineId_key" ON "card_transactions"("cardLineId");

ALTER TABLE "bank_balances" ADD COLUMN IF NOT EXISTS "syncedAt" TIMESTAMP(3);
