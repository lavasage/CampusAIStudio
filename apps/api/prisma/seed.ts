import '../src/environment.js';
import { PrismaClient, type Role } from '@prisma/client';
import { hashPassword } from '../src/modules/auth-edu/password.js';
import { SEMESTER_BUDGET_DEFAULTS } from '@campus-ai/shared';

const target = new URL(process.env.DATABASE_URL!);
if (
  process.env.NODE_ENV === 'production' ||
  target.hostname !== '127.0.0.1' ||
  target.port !== '48170' ||
  !(process.env.AI_GATEWAY_PROVIDER === undefined || process.env.AI_GATEWAY_PROVIDER === 'mock')
)
  throw new Error('Demo seed requires an isolated local test database and mock provider');
const db = new PrismaClient();
const accounts = [
  ['ADM01', '试点校管理员', 'SCHOOL_ADMIN'],
  ['T001', '项目负责人', 'TEACHER'],
  ['TA01', '教学助理', 'TA'],
  ['S2401', 'Student', 'STUDENT'],
  ['OPS01', '试点运维', 'PLATFORM_OPS'],
] as const satisfies readonly (readonly [string, string, Role])[];

async function seed() {
  // Conflict handling preserves existing password changes, account state and sessions on replay.
  const users = await Promise.all(
    accounts.map(async ([account, displayName, role]) => ({
      account,
      displayName,
      role,
      passwordHash: await hashPassword('CampusDemo2026'),
    })),
  );
  await db.$transaction(async (tx) => {
    const tenant = await tx.tenant.upsert({
      where: { code: 'BFA' },
      create: { code: 'BFA', name: '北京电影学院' },
      update: {},
    });
    await tx.user.createMany({
      data: users.map((user) => ({ ...user, tenantId: tenant.id })),
      skipDuplicates: true,
    });
    const demo = await tx.user.findFirstOrThrow({
      where: { tenantId: tenant.id, account: 'S2401', role: 'STUDENT' },
    });
    if (
      process.env.NODE_ENV === 'test' &&
      process.env.CAS_DEMO_ACCOUNTS === '1' &&
      !(await tx.identityClaim.count({ where: { tenantId: tenant.id, userId: demo.id } }))
    )
      await tx.identityClaim.create({
        data: {
          tenantId: tenant.id,
          userId: demo.id,
          studentNumber: demo.account,
          name: demo.displayName,
          status: 'VERIFIED',
          reviewedAt: new Date(),
          reason: 'ISOLATED_DEMO',
        },
      });
    const { totalPoolPoints, regularPoolPoints, reservePoolPoints } = SEMESTER_BUDGET_DEFAULTS;
    const key = { tenantId: tenant.id, termCode: '2026-FALL' };
    await tx.semesterBudget.upsert({
      where: { tenantId_termCode: key },
      update: {},
      create: {
        ...key,
        totalPoolPoints,
        regularAvailPoints: regularPoolPoints,
        reserveAvailPoints: reservePoolPoints,
      },
    });
  });
}

try {
  await seed();
} finally {
  await db.$disconnect();
}
