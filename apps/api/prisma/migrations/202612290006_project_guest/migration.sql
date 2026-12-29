ALTER TABLE "Invitation" ADD COLUMN "recipientHash" CHAR(64), ADD COLUMN "maskedRecipient" TEXT;
ALTER TABLE "Invitation" ADD CONSTRAINT "invitation_sms_target" CHECK (("recipientHash" IS NULL AND "maskedRecipient" IS NULL) OR ("recipientHash" IS NOT NULL AND "maskedRecipient" IS NOT NULL AND mode='TARGET'));
CREATE INDEX "Invitation_tenantId_recipientHash_status_idx" ON "Invitation"("tenantId","recipientHash",status);
