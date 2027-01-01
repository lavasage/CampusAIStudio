import { PrismaClient } from '@prisma/client';

// Read through a separate connection. Only the disposable browser fixture can supply this schema.
export async function persistedBoards(spaceId: string) {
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
    return await db.studioRevision.findMany({
      where: { spaceId },
      select: { assignmentId: true, studentId: true, slot: true, content: true, version: true },
      orderBy: [{ assignmentId: 'asc' }, { slot: 'asc' }],
    });
  } finally {
    await db.$disconnect();
  }
}
