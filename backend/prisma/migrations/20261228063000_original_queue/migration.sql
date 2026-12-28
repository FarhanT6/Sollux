CREATE TABLE "OriginalTask" (
 "id" TEXT PRIMARY KEY, "userId" TEXT NOT NULL, "propertyId" TEXT NOT NULL,
 "tokenId" TEXT NOT NULL, "source" TEXT NOT NULL, "category" TEXT NOT NULL,
 "priority" INTEGER NOT NULL, "status" TEXT NOT NULL DEFAULT 'queued',
 "attempts" INTEGER NOT NULL DEFAULT 0, "available" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 "claim" TEXT, "documentId" TEXT, "reason" TEXT, "ocrPages" INTEGER NOT NULL DEFAULT 0,
 "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "OriginalTask_status_available_idx" ON "OriginalTask" ("status","available");
CREATE INDEX "OriginalTask_userId_propertyId_idx" ON "OriginalTask" ("userId","propertyId");
