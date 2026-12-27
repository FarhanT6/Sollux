-- A bill several tenants share goes on an invoice of each: once on an invoice, not once in all.
DROP INDEX IF EXISTS "reimbursement_invoice_lines_statementId_key";
CREATE UNIQUE INDEX IF NOT EXISTS "reimbursement_invoice_lines_invoiceId_statementId_key" ON "reimbursement_invoice_lines"("invoiceId", "statementId");
CREATE INDEX IF NOT EXISTS "reimbursement_invoice_lines_statementId_idx" ON "reimbursement_invoice_lines"("statementId");
-- The month whose bill a tenant's utility payment is for, when it is matched to none.
ALTER TABLE "reimbursement_payments" ADD COLUMN IF NOT EXISTS "forMonth" TEXT;
