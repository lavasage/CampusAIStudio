-- AlterTable
ALTER TABLE "Space" ADD COLUMN     "teamRules" JSONB;

-- AlterTable
ALTER TABLE "SpaceMember" ADD COLUMN     "groupId" TEXT,
ADD COLUMN     "leader" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "Assignment" ADD COLUMN     "groupSetKey" TEXT NOT NULL DEFAULT 'default',
ADD COLUMN     "groupWork" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "Submission" ADD COLUMN     "teamSnapshot" JSONB;

-- AlterTable
ALTER TABLE "AssetObject" ADD COLUMN     "sharedGroupId" TEXT,
ADD COLUMN     "sharedScope" TEXT NOT NULL DEFAULT 'PRIVATE';

-- AlterTable
ALTER TABLE "BudgetSupplementRequest" ADD COLUMN     "rejectionReason" TEXT;

-- CreateTable
CREATE TABLE "IdentityClaim" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "studentNumber" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "reason" TEXT,
    "reviewedBy" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "IdentityClaim_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RosterEntry" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "studentNumber" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "userId" TEXT,
    "conflictName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RosterEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Invitation" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "targetId" TEXT,
    "ownerId" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "identity" TEXT NOT NULL DEFAULT '',
    "memberLimit" INTEGER,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Invitation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "JoinRequest" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "invitationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "decidedBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "JoinRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StudioGroup" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "setKey" TEXT NOT NULL DEFAULT 'default',
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StudioGroup_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "IdentityClaim_tenantId_userId_createdAt_idx" ON "IdentityClaim"("tenantId", "userId", "createdAt");

-- CreateIndex
CREATE INDEX "IdentityClaim_tenantId_studentNumber_idx" ON "IdentityClaim"("tenantId", "studentNumber");

-- CreateIndex
CREATE INDEX "RosterEntry_tenantId_studentNumber_idx" ON "RosterEntry"("tenantId", "studentNumber");

-- CreateIndex
CREATE UNIQUE INDEX "RosterEntry_tenantId_spaceId_studentNumber_key" ON "RosterEntry"("tenantId", "spaceId", "studentNumber");

-- CreateIndex
CREATE UNIQUE INDEX "Invitation_code_key" ON "Invitation"("code");

-- CreateIndex
CREATE INDEX "Invitation_tenantId_targetId_status_idx" ON "Invitation"("tenantId", "targetId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "Invitation_tenantId_id_key" ON "Invitation"("tenantId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "JoinRequest_tenantId_invitationId_userId_key" ON "JoinRequest"("tenantId", "invitationId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "StudioGroup_tenantId_spaceId_id_key" ON "StudioGroup"("tenantId", "spaceId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "StudioGroup_tenantId_spaceId_setKey_name_key" ON "StudioGroup"("tenantId", "spaceId", "setKey", "name");

-- AddForeignKey
ALTER TABLE "SpaceMember" ADD CONSTRAINT "SpaceMember_tenantId_spaceId_groupId_fkey" FOREIGN KEY ("tenantId", "spaceId", "groupId") REFERENCES "StudioGroup"("tenantId", "spaceId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IdentityClaim" ADD CONSTRAINT "IdentityClaim_tenantId_userId_fkey" FOREIGN KEY ("tenantId", "userId") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RosterEntry" ADD CONSTRAINT "RosterEntry_tenantId_spaceId_fkey" FOREIGN KEY ("tenantId", "spaceId") REFERENCES "Space"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RosterEntry" ADD CONSTRAINT "RosterEntry_tenantId_userId_fkey" FOREIGN KEY ("tenantId", "userId") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Invitation" ADD CONSTRAINT "Invitation_tenantId_spaceId_fkey" FOREIGN KEY ("tenantId", "spaceId") REFERENCES "Space"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Invitation" ADD CONSTRAINT "Invitation_tenantId_targetId_fkey" FOREIGN KEY ("tenantId", "targetId") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "JoinRequest" ADD CONSTRAINT "JoinRequest_tenantId_invitationId_fkey" FOREIGN KEY ("tenantId", "invitationId") REFERENCES "Invitation"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "JoinRequest" ADD CONSTRAINT "JoinRequest_tenantId_userId_fkey" FOREIGN KEY ("tenantId", "userId") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StudioGroup" ADD CONSTRAINT "StudioGroup_tenantId_spaceId_fkey" FOREIGN KEY ("tenantId", "spaceId") REFERENCES "Space"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE UNIQUE INDEX "Claim_verified_student" ON "IdentityClaim" ("tenantId","studentNumber") WHERE status='VERIFIED';
CREATE UNIQUE INDEX "Claim_verified_user" ON "IdentityClaim" ("tenantId","userId") WHERE status='VERIFIED';
CREATE UNIQUE INDEX "Claim_pending_user" ON "IdentityClaim" ("tenantId","userId") WHERE status='PENDING';
ALTER TABLE "Invitation" ADD CONSTRAINT "Invitation_bounds" CHECK ("memberLimit" IS NULL OR "memberLimit" > 0);
ALTER TABLE "IdentityClaim" ADD CONSTRAINT "Claim_status" CHECK (status IN ('PENDING','VERIFIED','REJECTED','CONFLICT','SUPERSEDED'));
ALTER TABLE "AssetObject" ADD CONSTRAINT "Sharing_policy" CHECK (("sharedScope" IN ('PRIVATE','PROJECT') AND "sharedGroupId" IS NULL) OR ("sharedScope"='GROUP' AND "sharedGroupId" IS NOT NULL));
INSERT INTO "StudioGroup" (id,"tenantId","spaceId","name")
SELECT md5(random()::text || clock_timestamp()::text), a.* FROM (SELECT DISTINCT "tenantId","spaceId","groupName" FROM "SpaceMember" WHERE "groupName" IS NOT NULL) a;
UPDATE "SpaceMember" m SET "groupId"=g.id FROM "StudioGroup" g WHERE g."tenantId"=m."tenantId" AND g."spaceId"=m."spaceId" AND g.name=m."groupName";
