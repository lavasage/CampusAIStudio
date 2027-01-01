// Run from apps/api with pnpm exec tsx scripts/seed-realistic-preview.ts.
// Requires the local BFA pilot accounts and semester. Use the preview API's local object root.
import '../src/environment.js';
import { PrismaClient, type Prisma } from '@prisma/client';
import { MODEL_CATALOG } from '@campus-ai/shared';
import { hashPassword } from '../src/modules/auth-edu/password.js';
import { createStorageAdapter } from '../src/adapters/storage/index.js';
import { frame } from './preview-frame.js';

const url = new URL(process.env.DATABASE_URL!);
if (
  url.protocol !== 'postgresql:' ||
  url.hostname !== '127.0.0.1' ||
  url.port !== '48170' ||
  url.pathname !== '/cas_r4_preview' ||
  [...url.searchParams].some(([k, v]) => k !== 'schema' || v !== 'public') ||
  process.env.NODE_ENV === 'production' ||
  (process.env.AI_GATEWAY_PROVIDER ?? 'mock') !== 'mock' ||
  (process.env.STORAGE_PROVIDER ?? 'local') !== 'local'
)
  throw Error('Only local cas_r4_preview / public with mock services is supported');
const db = new PrismaClient({ datasourceUrl: url.href });
const storage = createStorageAdapter(process.env);
const courses = [
  '动画分镜与视听语言',
  '角色概念设计实验班',
  '影视光影与镜头设计',
  '短片项目 · 墨韵山海',
  '数字影像毕业联创 Studio B',
];
const titles = [
  ['街口的视线匹配', '无对白追逐段落', '长镜头调度', '期末分镜册'],
  ['角色剪影探索', '表情与动作设计', '角色三视图', '角色设定集'],
  ['冷暖光线练习', '夜景逆光肖像', '室内长镜头', '光影短片'],
  ['山海经意象采集', '水墨山林关键帧', '镜头衔接测试', '短片终审'],
  ['影像提案', '毕业短片样片', '声音与剪辑', '联合展映母版'],
];
type Tx = Prisma.TransactionClient;
type Scope = { tenantId: string; spaceId: string; ownerId: string; semesterId: string };
const model = MODEL_CATALOG.find((m) => m.category === 'img' && m.classroomAllowed)!;
const day = 86400000;
const date = (days: number) => new Date(Date.now() + days * day);
async function students(tx: Tx, tenantId: string) {
  const passwordHash = await hashPassword('CampusDemo2026');
  const names = ['雨桐', '明远', '知夏', '清和', '一帆', '星野', '舒宁', '云舟', '青岚', '子墨'];
  const users = [];
  for (let i = 0; i < 35; i++) {
    const account = 'S' + (2401 + i);
    const displayName = '林陈王许'[Math.floor(i / 10)]! + names[i % 10];
    const user = await tx.user.upsert({
      where: { tenantId_account: { tenantId, account } },
      create: { tenantId, account, displayName, passwordHash, role: 'STUDENT' },
      update: {},
    });
    if (user.role !== 'STUDENT') throw Error('Unexpected preview account role');
    const pending = i >= 32;
    const studentNumber = pending ? 'P' + (2600 + i) : account;
    const name = user.displayName;
    const claim = await tx.identityClaim.findFirst({
      where: { tenantId, userId: user.id },
      orderBy: { createdAt: 'desc' },
    });
    if (!claim)
      await tx.identityClaim.create({
        data: {
          tenantId,
          userId: user.id,
          studentNumber,
          name,
          status: pending ? 'PENDING' : 'VERIFIED',
          reviewedAt: pending ? null : date(-30),
        },
      });
    else if (!pending && (claim.status !== 'VERIFIED' || claim.studentNumber !== account))
      throw Error('Existing identity needs manual review');
    users.push({ userId: user.id, name, studentNumber });
  }
  return users;
}
type People = Awaited<ReturnType<typeof students>>;
async function membership(
  tx: Tx,
  scope: Scope,
  people: People,
  project: boolean,
  submissions: number,
) {
  const { tenantId, spaceId, ownerId } = scope;
  for (const [i, person] of people.entries()) {
    const key = { tenantId, spaceId, userId: person.userId };
    const settledPoints = i < submissions ? model.points : 0;
    await tx.spaceMember.create({ data: key });
    if (!project) await tx.rosterEntry.create({ data: { tenantId, spaceId, ...person } });
    await tx.memberWallet.create({
      data: {
        ...key,
        settledPoints,
        availablePoints: project ? 0 : 600 - settledPoints,
        personalLimitPoints: project ? 600 : 0,
      },
    });
    await tx.walletLedgerEntry.create({
      data: {
        tenantId,
        spaceId,
        actorId: ownerId,
        targetStudent: person.userId,
        eventType: project ? 'PROJECT_LIMIT' : 'COURSE_GRANT',
        deltaPoints: 600,
        reason: '课堂练习额度',
        createdAt: date(-20),
      },
    });
  }
}
async function deliver(
  tx: Tx,
  scope: Scope,
  studentId: string,
  assignmentId: string,
  index: number,
  offset: number,
) {
  const { tenantId, spaceId, ownerId } = scope;
  const submittedAt = date(-offset - index / 100);
  const run = await tx.workflowRun.create({
    data: {
      tenantId,
      spaceId,
      studentId,
      assignmentId,
      idempotencyKey: spaceId + '-' + index,
      traceId: spaceId + '-' + index,
      intentSnapshot: { prompt: '暮色山脊，逆光剪影，镜头 ' + (index + 1) },
      billingUnit: 'PER_STEP',
      status: 'SUCCEEDED',
      accountingFinalized: true,
      settledPoints: model.points,
      enqueuedAt: submittedAt,
    },
  });
  const node = await tx.nodeRun.create({
    data: {
      tenantId,
      workflowRunId: run.id,
      modelId: model.id,
      stepIndex: 0,
      status: 'SUCCEEDED',
      accountingFinalized: true,
      settledPoints: model.points,
    },
  });
  const contentType = 'image/png';
  const objectKey = tenantId + '/r9-preview/' + spaceId + '/' + index + '.png';
  const media = await storage.upload({
    key: objectKey,
    body: frame(index + spaceId.charCodeAt(spaceId.length - 1)),
    contentType,
  });
  await tx.assetObject.create({
    data: {
      tenantId,
      nodeRunId: node.id,
      objectKey,
      contentType,
      byteLength: media.byteLength!,
      sha256: media.sha256!,
      createdAt: submittedAt,
    },
  });
  const work = await tx.submission.create({
    data: { tenantId, spaceId, studentId, assignmentId, workflowRunId: run.id, submittedAt },
  });
  if (index % 3 !== 0)
    await tx.submissionReview.create({
      data: {
        tenantId,
        spaceId,
        submissionId: work.id,
        reviewerId: ownerId,
        score: index % 3 === 1 ? 92 : 65,
        recommended: index % 3 === 1,
        comment:
          index % 3 === 1
            ? '景别转换自然，主体轮廓清楚。'
            : '退回修改：请补足反打镜头，检查运动方向。',
      },
    });
  await tx.walletLedgerEntry.createMany({
    data: ['FROZEN', 'SETTLED'].map((eventType) => ({
      tenantId,
      spaceId,
      actorId: studentId,
      targetStudent: studentId,
      taskId: run.id,
      nodeRunId: node.id,
      eventType,
      deltaPoints: model.points,
      reason: '分镜草图',
      createdAt: submittedAt,
    })),
  });
}
async function createSpace(tx: Tx, scope: Scope, users: People, index: number) {
  const { spaceId, tenantId, semesterId, ownerId } = scope;
  const project = index >= 3;
  const people = users.slice(0, [30, 28, 32, 16, 18][index]);
  const count = people.length - 4;
  const budgetPoints = project ? 12000 : people.length * 600 + (index === 1 ? 60 : 2400);
  const reserved = await tx.semesterBudget.updateMany({
    where: { id: semesterId, tenantId, regularAvailPoints: { gte: budgetPoints } },
    data: { regularAvailPoints: { decrement: budgetPoints } },
  });
  if (!reserved.count) throw Error('Insufficient preview budget');
  await tx.space.create({
    data: {
      id: spaceId,
      tenantId,
      semesterId,
      ownerId,
      name: courses[index]!,
      type: project ? 'PROJECT' : 'COURSE',
      budgetPoints,
      settledPoints: count * model.points,
    },
  });
  await tx.spaceBalance.create({
    data: {
      tenantId,
      spaceId,
      unallocatedPoints: project ? 0 : budgetPoints - people.length * 600,
    },
  });
  await tx.walletLedgerEntry.create({
    data: {
      tenantId,
      spaceId,
      semesterId,
      actorId: ownerId,
      eventType: 'REGULAR_ALLOCATION',
      deltaPoints: budgetPoints,
      reason: '学期创作计划',
      createdAt: date(-21),
    },
  });
  await membership(tx, scope, people, project, count);
  if (!project) {
    const person = users[32 + index]!;
    await tx.rosterEntry.create({
      data: { tenantId, spaceId, name: person.name, studentNumber: person.studentNumber },
    });
  }
  const tasks = [];
  for (const [i, title] of titles[index]!.entries()) {
    tasks.push(
      await tx.assignment.create({
        data: {
          tenantId,
          spaceId,
          title,
          isOpen: i === 1 || i === 2,
          dueAt: date([-10, 3 + index, -2, 20][i]!),
          requirements: i === 3 ? '草稿 · 待发布' : '提交分镜草图和镜头说明',
          stage: project ? '阶段 ' + (i + 1) : null,
          billingUnit: 'PER_STEP',
          allowedModelIds: [model.id],
          createdAt: date(-18 + i),
        },
      }),
    );
  }
  for (let i = 0; i < count; i++) {
    const slot = i % 6 === 4 ? 0 : i % 6 === 5 ? 2 : 1;
    await deliver(tx, scope, people[i]!.userId, tasks[slot]!.id, i, [11, 0.1, 3][slot]!);
  }
}
async function restoreFrames(tx: Tx, tenantId: string, spaceId: string) {
  const prefix = 'r9-preview/' + spaceId + '/';
  const assets = await tx.assetObject.findMany({
    where: {
      tenantId,
      nodeRun: { workflowRun: { spaceId } },
      OR: [
        { objectKey: { startsWith: prefix } },
        { objectKey: { startsWith: tenantId + '/' + prefix } },
      ],
    },
  });
  for (const asset of assets) {
    const index = Number(asset.objectKey.split('/').at(-1)?.split('.')[0]);
    if (!Number.isSafeInteger(index)) continue;
    const key = tenantId + '/' + prefix + index + '.png';
    const body = frame(index + spaceId.charCodeAt(spaceId.length - 1));
    const saved = await storage.upload({ key, body, contentType: 'image/png' });
    if (saved.sha256 !== asset.sha256) throw Error('Preview media mismatch');
    if (asset.objectKey !== key)
      await tx.assetObject.update({ where: { id: asset.id }, data: { objectKey: key } });
  }
}
async function seed(tx: Tx) {
  const { id: tenantId } = await tx.tenant.findUniqueOrThrow({ where: { code: 'BFA' } });
  const { id: ownerId } = await tx.user.findFirstOrThrow({
    where: { tenantId, account: 'T001', role: 'TEACHER' },
  });
  const { id: semesterId } = await tx.semesterBudget.findFirstOrThrow({
    where: { tenantId, termCode: '2026-FALL' },
  });
  const users = await students(tx, tenantId);
  for (const index of courses.keys()) {
    const spaceId = 'r9previewspace' + index;
    if (await tx.space.findFirst({ where: { id: spaceId, tenantId, ownerId } })) {
      await restoreFrames(tx, tenantId, spaceId);
      continue;
    }
    await createSpace(tx, { tenantId, spaceId, ownerId, semesterId }, users, index);
  }
}
try {
  await db.$transaction(seed, { timeout: 120000 });
} finally {
  await db.$disconnect();
}
