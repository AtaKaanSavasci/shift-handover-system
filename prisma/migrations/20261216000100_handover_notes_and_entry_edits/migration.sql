-- AlterTable
ALTER TABLE "OperationEntry" ADD COLUMN     "editVersion" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "editedAt" TIMESTAMP(3),
ADD COLUMN     "editedById" INTEGER;

-- AlterTable
ALTER TABLE "Shift" ADD COLUMN     "handoverNote" VARCHAR(2000);

-- CreateIndex
CREATE INDEX "Shift_handover_notes" ON "Shift"("endTime" DESC) WHERE ("handoverNote" IS NOT NULL);

-- AddForeignKey
ALTER TABLE "OperationEntry" ADD CONSTRAINT "OperationEntry_editedById_fkey" FOREIGN KEY ("editedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

