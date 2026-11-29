-- CreateEnum
CREATE TYPE "StockCountCategory" AS ENUM ('RAW_MATERIAL', 'PACKAGING', 'SUPPLY', 'PRODUCT');

-- CreateEnum
CREATE TYPE "StockCountLineStatus" AS ENUM ('OPEN', 'ADJUSTED', 'DISMISSED');

-- AlterTable
ALTER TABLE "Store" ADD COLUMN     "countVariancePct" DECIMAL(5,2) NOT NULL DEFAULT 5;

-- AlterTable
ALTER TABLE "Product" ADD COLUMN     "countVarianceMinQty" DECIMAL(12,4),
ADD COLUMN     "countVariancePct" DECIMAL(5,2);

-- AlterTable
ALTER TABLE "Ingredient" ADD COLUMN     "countVarianceMinQty" DECIMAL(12,4),
ADD COLUMN     "countVariancePct" DECIMAL(5,2);

-- CreateTable
CREATE TABLE "StockCount" (
    "id" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "category" "StockCountCategory" NOT NULL,
    "countedAt" TIMESTAMP(3) NOT NULL,
    "countedById" TEXT NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StockCount_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StockCountLine" (
    "id" TEXT NOT NULL,
    "countId" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "itemType" "ItemType" NOT NULL,
    "itemId" TEXT NOT NULL,
    "itemName" TEXT NOT NULL,
    "unit" TEXT NOT NULL,
    "countedAt" TIMESTAMP(3) NOT NULL,
    "expectedQty" DECIMAL(12,4) NOT NULL,
    "countedQty" DECIMAL(12,4) NOT NULL,
    "variance" DECIMAL(12,4) NOT NULL,
    "baselineQty" DECIMAL(12,4) NOT NULL,
    "newVariance" DECIMAL(12,4) NOT NULL,
    "unitCost" DECIMAL(12,4),
    "thresholdPct" DECIMAL(5,2) NOT NULL,
    "thresholdMinQty" DECIMAL(12,4) NOT NULL DEFAULT 0,
    "flagged" BOOLEAN NOT NULL DEFAULT false,
    "status" "StockCountLineStatus" NOT NULL DEFAULT 'OPEN',
    "resolvedById" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "resolutionNote" TEXT,
    "adjustmentMovementId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StockCountLine_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Notification" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "link" TEXT,
    "referenceId" TEXT,
    "readAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Notification_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "StockCount_storeId_date_idx" ON "StockCount"("storeId", "date");

-- CreateIndex
CREATE UNIQUE INDEX "StockCount_storeId_date_category_key" ON "StockCount"("storeId", "date", "category");

-- CreateIndex
CREATE INDEX "StockCountLine_storeId_itemType_itemId_countedAt_idx" ON "StockCountLine"("storeId", "itemType", "itemId", "countedAt");

-- CreateIndex
CREATE UNIQUE INDEX "StockCountLine_countId_itemType_itemId_key" ON "StockCountLine"("countId", "itemType", "itemId");

-- CreateIndex
CREATE INDEX "Notification_userId_readAt_createdAt_idx" ON "Notification"("userId", "readAt", "createdAt");

-- CreateIndex
CREATE INDEX "Notification_referenceId_idx" ON "Notification"("referenceId");

-- AddForeignKey
ALTER TABLE "StockCount" ADD CONSTRAINT "StockCount_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StockCount" ADD CONSTRAINT "StockCount_countedById_fkey" FOREIGN KEY ("countedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StockCountLine" ADD CONSTRAINT "StockCountLine_countId_fkey" FOREIGN KEY ("countId") REFERENCES "StockCount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StockCountLine" ADD CONSTRAINT "StockCountLine_resolvedById_fkey" FOREIGN KEY ("resolvedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE CASCADE ON UPDATE CASCADE;

