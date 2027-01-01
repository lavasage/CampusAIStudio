import { PrismaClient } from '@prisma/client';

// Read through a separate connection. Only the disposable browser fixture can supply this schema.
export async function teachingReceipt(spaceId: string, submissionId: string, assetId: string) {
  const schema = process.env.CAIS_E2E_SCHEMA;
  const url = new URL(process.env.DATABASE_URL!);
  if (
    !schema ||
    !/^cais_wp5_[0-9a-f]{32}$/.test(schema) ||
    url.hostname !== '127.0.0.1' ||
    url.port !== '48170' ||
    !process.env.CAIS_E2E_PROJECT ||
    process.env.PLAYWRIGHT_BASE_URL
  ) {
    throw Error('Expected isolated browser database');
  }
  url.searchParams.set('schema', schema);
  url.searchParams.set('connection_limit', '1');
  const db = new PrismaClient({ datasourceUrl: url.href });
  try {
    const sub = await db.submission.findFirstOrThrow({
      where: { spaceId, id: submissionId },
      include: {
        review: true,
        workflowRun: {
          select: {
            id: true,
            accountingFinalized: true,
            frozenPoints: true,
            settledPoints: true,
            studentId: true,
          },
        },
      },
    });
    const asset = await db.assetObject.findFirstOrThrow({
      where: {
        id: assetId,
        tenantId: sub.tenantId,
        nodeRun: { workflowRunId: sub.workflowRunId! },
      },
    });
    const audit = await db.auditLog.count({
      where: { tenantId: sub.tenantId, action: 'SUBMISSION_GRADED', resourceId: sub.id },
    });
    return {
      submissionId,
      assetId,
      run: sub.workflowRun,
      review: sub.review,
      audit,
      sha: asset.sha256,
    };
  } finally {
    await db.$disconnect();
  }
}
