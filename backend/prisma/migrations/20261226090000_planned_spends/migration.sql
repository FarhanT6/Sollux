-- One-time costs still to pay, shown on Where it went until paid.
CREATE TABLE IF NOT EXISTS "planned_spends" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "amount" DECIMAL(12,2) NOT NULL,
  "dueDate" TIMESTAMP(3) NOT NULL,
  "description" TEXT NOT NULL,
  "category" TEXT,
  "propertyId" TEXT,
  "projectId" TEXT,
  "personal" BOOLEAN NOT NULL DEFAULT false,
  "payee" TEXT,
  "paidAt" TIMESTAMP(3),
  "paidRef" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "planned_spends_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "planned_spends_userId_dueDate_idx" ON "planned_spends"("userId", "dueDate");
