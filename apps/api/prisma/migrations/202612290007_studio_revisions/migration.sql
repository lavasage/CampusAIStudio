CREATE TABLE "StudioRevision" (
  "id" TEXT PRIMARY KEY,
  "tenantId" TEXT NOT NULL,
  "spaceId" TEXT NOT NULL,
  "assignmentId" TEXT NOT NULL,
  "studentId" TEXT NOT NULL,
  "slot" TEXT NOT NULL,
  "version" INTEGER NOT NULL CHECK ("version" > 0),
  "content" JSONB NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CHECK ("slot" = 'draft' OR "slot" = 'share-' || "version"::text),
  FOREIGN KEY ("tenantId","spaceId","assignmentId") REFERENCES "Assignment"("tenantId","spaceId",id) ON UPDATE CASCADE ON DELETE RESTRICT,
  FOREIGN KEY ("tenantId","spaceId","studentId") REFERENCES "SpaceMember"("tenantId","spaceId","userId") ON UPDATE CASCADE ON DELETE RESTRICT
);
CREATE UNIQUE INDEX "StudioRevision_tenantId_spaceId_assignmentId_studentId_slot_key" ON "StudioRevision"("tenantId","spaceId","assignmentId","studentId","slot");
