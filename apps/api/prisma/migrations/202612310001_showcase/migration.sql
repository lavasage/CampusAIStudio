CREATE TABLE "ShowcaseWork" (
  "id" TEXT PRIMARY KEY,
  "tenantId" TEXT NOT NULL,
  "submissionId" TEXT NOT NULL,
  "assetId" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "authorName" TEXT NOT NULL,
  "year" INTEGER NOT NULL,
  "mediaType" TEXT NOT NULL CHECK ("mediaType" IN ('image','video')),
  "publishedById" TEXT NOT NULL,
  "publishedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "sortOrder" INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX "ShowcaseWork_tenantId_submissionId_key" ON "ShowcaseWork"("tenantId","submissionId");
