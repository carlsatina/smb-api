-- Brings databases that ran an early version of 20261129100000_daily_stock_counts
-- in line with its final version. Every step is a no-op where the final version ran.

-- Each line records when it was counted (recounts replace only the items they include).
ALTER TABLE "StockCountLine" ADD COLUMN IF NOT EXISTS "countedAt" TIMESTAMP(3);
UPDATE "StockCountLine" AS l
SET "countedAt" = c."countedAt"
FROM "StockCount" AS c
WHERE l."countId" = c."id" AND l."countedAt" IS NULL;
ALTER TABLE "StockCountLine" ALTER COLUMN "countedAt" SET NOT NULL;

DROP INDEX IF EXISTS "StockCountLine_storeId_itemType_itemId_idx";
-- Covered by the unique index below.
DROP INDEX IF EXISTS "StockCountLine_countId_idx";
CREATE INDEX IF NOT EXISTS "StockCountLine_storeId_itemType_itemId_countedAt_idx"
    ON "StockCountLine"("storeId", "itemType", "itemId", "countedAt");
CREATE UNIQUE INDEX IF NOT EXISTS "StockCountLine_countId_itemType_itemId_key"
    ON "StockCountLine"("countId", "itemType", "itemId");
