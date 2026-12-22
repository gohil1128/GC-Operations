-- The sales log: every Square order line with the moment it sold and the moment
-- it was recorded here. Additive only; no existing row changes.
CREATE TABLE "SaleLine" (
    "id" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "businessDate" TIMESTAMP(3) NOT NULL,
    "soldAt" TIMESTAMP(3) NOT NULL,
    "orderId" TEXT NOT NULL,
    "lineKey" TEXT NOT NULL,
    "itemName" TEXT NOT NULL,
    "qty" DOUBLE PRECISION NOT NULL,
    "netSalesCents" INTEGER NOT NULL,
    "taxCents" INTEGER NOT NULL DEFAULT 0,
    "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SaleLine_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "SaleLine_locationId_businessDate_soldAt_idx" ON "SaleLine"("locationId", "businessDate", "soldAt");
CREATE UNIQUE INDEX "SaleLine_locationId_orderId_lineKey_key" ON "SaleLine"("locationId", "orderId", "lineKey");
ALTER TABLE "SaleLine" ADD CONSTRAINT "SaleLine_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "Location"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "SquareConnection" ADD COLUMN "saleLogFromDay" TEXT;
