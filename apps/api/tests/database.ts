import '../src/environment.js';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { PrismaClient } from '@prisma/client';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const prisma = createRequire(import.meta.url).resolve('prisma/build/index.js');

export async function createTestDatabase(suite: 'wp2' | 'wp3' | 'wp4' | 'wp5' = 'wp2') {
  const url = new URL(process.env.DATABASE_URL!);
  if (url.hostname !== '127.0.0.1' || url.port !== '48170')
    throw new Error('Integration tests require PostgreSQL at 127.0.0.1:48170');
  const schema = 'cais_' + suite + '_' + randomUUID().replaceAll('-', '');
  const admin = new PrismaClient({ datasourceUrl: url.href });
  await admin.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
  url.searchParams.set('schema', schema);
  url.searchParams.set('connection_limit', suite === 'wp2' ? '4' : '24');
  const db = new PrismaClient({ datasourceUrl: url.href });
  const command = (...args: string[]) =>
    execFileSync(process.execPath, [prisma, ...args], {
      cwd,
      env: { ...process.env, DATABASE_URL: url.href, PRISMA_SCHEMA_DISABLE_ADVISORY_LOCK: '1' },
      timeout: 90_000,
      stdio: 'pipe',
    });
  const dispose = async () => {
    await db.$disconnect();
    try {
      await admin.$executeRawUnsafe(`DROP SCHEMA "${schema}" CASCADE`);
      const [check] = await admin.$queryRaw<
        { present: boolean }[]
      >`SELECT EXISTS(SELECT 1 FROM pg_namespace WHERE nspname=${schema}) AS present`;
      if (check?.present !== false) throw new Error('Test schema cleanup failed: ' + schema);
    } finally {
      await admin.$disconnect();
    }
  };
  try {
    if (suite !== 'wp2') {
      command('migrate', 'deploy');
      return { db, url: url.href, seed: () => command('db', 'seed'), dispose };
    }
    const baseline = '202612030000_bootstrap';
    command(
      'db',
      'execute',
      '--schema',
      'prisma/schema.prisma',
      '--file',
      'prisma/migrations/' + baseline + '/migration.sql',
    );
    command('migrate', 'resolve', '--applied', baseline);
    // Exercise the upgrade with a genuine pre-WP-2 task and unsettled history.
    await db.$transaction([
      db.$executeRaw`INSERT INTO "Tenant" (id, code, name) VALUES ('legacy', 'LEGACY', 'Prior pilot')`,
      db.$executeRaw`INSERT INTO "SemesterBudget" (id, "tenantId", "termCode", "totalPoolPoints", "regularAvailPoints", "reserveAvailPoints", "updatedAt")
        VALUES ('term', 'legacy', 'FALL', 100, 40, 20, now())`,
      db.$executeRaw`INSERT INTO "Space" (id, "tenantId", "semesterId", type, name, "budgetPoints", "frozenPoints", "updatedAt")
        VALUES ('class', 'legacy', 'term', 'COURSE', 'Original class', 40, 13, now())`,
      db.$executeRaw`INSERT INTO "GenerationTask" (id, "tenantId", "spaceId", "studentId", "idempotencyKey", "frozenPoints", "updatedAt")
        VALUES ('original', 'legacy', 'class', 'prior-student', 'request', 13, now())`,
      db.$executeRaw`INSERT INTO "WalletLedgerEntry" ("tenantId", "spaceId", "actorId", "taskId", "eventType", "deltaPoints", reason)
        VALUES ('legacy', 'class', 'prior-student', 'original', 'FREEZE', 13, 'Original request')`,
      db.$executeRaw`INSERT INTO "TransactionalOutbox" (id, "tenantId", "aggregateType", "aggregateId", "eventType", "payloadJson")
        VALUES ('old-event', 'legacy', 'GenerationTask', 'original', 'QUEUED', '{"taskId":"original"}')`,
    ]);
    command('migrate', 'deploy');
    return { db, url: url.href, seed: () => command('db', 'seed'), dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}
