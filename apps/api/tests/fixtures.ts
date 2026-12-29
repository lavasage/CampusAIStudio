import { createHash } from 'node:crypto';
import type { PrismaClient, Role } from '@prisma/client';
import type { StorageAdapter } from '@campus-ai/shared';

const roles = {
  admin: 'SCHOOL_ADMIN',
  teacher: 'TEACHER',
  next: 'TEACHER',
  ta: 'TA',
  student: 'STUDENT',
  peer: 'STUDENT',
  other: 'STUDENT',
  ops: 'PLATFORM_OPS',
  otherOps: 'PLATFORM_OPS',
} as const satisfies Record<string, Role>;

export async function school(
  db: PrismaClient,
  storage: StorageAdapter,
  code: string,
  passwordHash: string,
) {
  const tenant = await db.tenant.create({ data: { code, name: code + ' Academy' } });
  const tenantId = tenant.id;
  const people = {} as Record<keyof typeof roles, string>;
  for (const account of Object.keys(roles) as (keyof typeof roles)[]) {
    const user = await db.user.create({
      data: {
        tenantId,
        account,
        role: roles[account],
        passwordHash,
        displayName: code + '-' + account,
      },
    });
    people[account] = user.id;
  }
  const term = await db.semesterBudget.create({
    data: {
      tenantId,
      termCode: 'FALL',
      totalPoolPoints: 8000,
      reserveAvailPoints: 1000,
      regularAvailPoints: 5000,
    },
  });

  async function createSpace(type: 'COURSE' | 'PROJECT', studentId: string) {
    const space = await db.space.create({
      data: {
        tenantId,
        semesterId: term.id,
        name: code + '-' + type,
        type,
        ownerId: people.teacher,
        budgetPoints: 1000,
        frozenPoints: 11,
        settledPoints: 26,
      },
    });
    const spaceId = space.id;
    await db.spaceMember.createMany({
      data: [studentId, people.peer, people.ta].map((userId) => ({
        tenantId,
        spaceId,
        userId,
        adminFrozenPoints: userId === studentId ? 7 : 0,
        taskFrozenPoints: userId === studentId ? 11 : 0,
      })),
    });
    await db.memberWallet.createMany({
      data: [
        {
          tenantId,
          spaceId,
          userId: studentId,
          availablePoints: type === 'COURSE' ? 83 : 0,
          settledPoints: 13,
          personalLimitPoints: 200,
        },
        {
          tenantId,
          spaceId,
          userId: people.peer,
          availablePoints: type === 'COURSE' ? 97 : 0,
          settledPoints: 13,
          personalLimitPoints: 120,
        },
      ],
    });
    if (type === 'COURSE')
      await db.spaceBalance.create({ data: { tenantId, spaceId, unallocatedPoints: 776 } });
    const assignment = await db.assignment.create({
      data: {
        tenantId,
        spaceId,
        title: code + '-assignment',
        billingUnit: 'PER_STEP',
        allowedModelIds: ['image'],
      },
    });
    async function work(owner: string) {
      const run = await db.workflowRun.create({
        data: {
          tenantId,
          spaceId,
          studentId: owner,
          assignmentId: assignment.id,
          idempotencyKey: owner,
          billingUnit: 'PER_STEP',
          status: 'SUCCEEDED',
          settledPoints: 13,
          accountingFinalized: true,
          traceId: code,
          intentSnapshot: { prompt: code },
        },
      });
      const node = await db.nodeRun.create({
        data: {
          tenantId,
          workflowRunId: run.id,
          stepIndex: 0,
          modelId: 'image',
          status: 'SUCCEEDED',
          accountingFinalized: true,
          settledPoints: 13,
        },
      });
      const bytes = Buffer.from(code + '/' + run.id + '/verified-content');
      const objectKey = [tenantId, spaceId, run.id, 'image.bin'].join('/');
      await storage.upload({
        key: objectKey,
        body: bytes,
        contentType: 'application/octet-stream',
      });
      const asset = await db.assetObject.create({
        data: {
          tenantId,
          nodeRunId: node.id,
          objectKey,
          byteLength: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'),
          contentType: 'application/octet-stream',
        },
      });
      return { run: run.id, node: node.id, asset: asset.id, objectKey, bytes };
    }
    const own = await work(studentId);
    const peer = await work(people.peer);
    const submission = await db.submission.create({
      data: { tenantId, spaceId, assignmentId: assignment.id, studentId, workflowRunId: own.run },
    });
    return { id: spaceId, own, peer, submission: submission.id };
  }
  const course = await createSpace('COURSE', people.student);
  const project = await createSpace('PROJECT', people.other);
  const ticket = await db.opsTicket.create({
    data: {
      tenantId,
      operatorId: people.ops,
      targetTaskId: course.own.run,
      reason: 'Verify delivery',
    },
  });
  return { tenantId, code, people, course, project, ticket: ticket.id, term: term.id };
}
