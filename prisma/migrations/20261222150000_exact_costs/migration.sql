-- Unit costs keep fractions of a cent. Every existing whole-cent value is unchanged.
ALTER TABLE "Ingredient" ALTER COLUMN "lastCostCents" SET DATA TYPE DOUBLE PRECISION, ALTER COLUMN "avgCostCents" SET DATA TYPE DOUBLE PRECISION;
ALTER TABLE "InventoryMovement" ALTER COLUMN "unitCostCents" SET DATA TYPE DOUBLE PRECISION, ADD COLUMN "sourceItemId" TEXT, ADD COLUMN "prevAvgCostCents" DOUBLE PRECISION, ADD COLUMN "prevLastCostCents" DOUBLE PRECISION;
ALTER TABLE "PurchaseOrderItem" ALTER COLUMN "unitCostCents" SET DATA TYPE DOUBLE PRECISION;
ALTER TABLE "InvoiceItem" ALTER COLUMN "unitCostCents" SET DATA TYPE DOUBLE PRECISION;
ALTER TABLE "Invoice" ADD COLUMN "manualSubtotalCents" INTEGER;
