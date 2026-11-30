-- AlterTable
ALTER TABLE "Driver" ADD COLUMN     "awaitingDamageAmountId" TEXT;

-- AlterTable
ALTER TABLE "ExchangeRequest" ADD COLUMN     "damageCashDriverId" TEXT,
ADD COLUMN     "damageCashSettledAt" TIMESTAMP(3),
ADD COLUMN     "damagePaidAt" TIMESTAMP(3),
ADD COLUMN     "damagePayMethod" TEXT,
ADD COLUMN     "damageRef" TEXT,
ADD COLUMN     "damageSetBy" TEXT,
ADD COLUMN     "damageStatus" TEXT NOT NULL DEFAULT 'none',
ADD COLUMN     "damageSubmittedAt" TIMESTAMP(3),
ADD COLUMN     "priceDifference" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "resolution" TEXT,
ADD COLUMN     "returnCheckedAt" TIMESTAMP(3),
ADD COLUMN     "returnCheckedBy" TEXT;


-- Backfill: exchanges created before damageStatus existed
UPDATE "ExchangeRequest" SET "damageStatus" = CASE WHEN "damagePaid" AND "damageFee" > 0 THEN 'paid' WHEN "damageFee" > 0 THEN 'due' ELSE 'none' END;
UPDATE "ExchangeRequest" SET "resolution" = 'replacement' WHERE "replacementOrderId" IS NOT NULL;
