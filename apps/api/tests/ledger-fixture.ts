import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Prisma, type PrismaClient } from '@prisma/client';
import type { BillingUnit, Role, SessionUser, SpaceType, SubmitRun } from '@campus-ai/shared';
import { expect } from 'vitest';
import { openMemberWallets } from '../src/modules/ledger/member-funds.js';
import { ApiError } from '../src/modules/auth-edu/session.js';
import type { Tx } from '../src/modules/ledger/locks.js';

export const testPort = Number(
  process.env.CAIS_LEDGER_TEST_PORT ?? process.env.CAIS_TEST_API_PORT ?? 48156,
);
export type Person = SessionUser & { cookie: string };
export async function school(db: PrismaClient, code: string, count = 2) {
  const { id: tenantId } = await db.tenant.create({ data: { code, name: code } });
  const { id: semesterId } = await db.semesterBudget.create({
    data: {
      tenantId,
      termCode: 'FALL',
      totalPoolPoints: 8_000_000,
      regularAvailPoints: 6_800_000,
      reserveAvailPoints: 1_200_000,
    },
  });
  async function person(account: string, role: Role): Promise<Person> {
    const { id: userId } = await db.user.create({
      data: { tenantId, account, displayName: account, passwordHash: 'fixture', role },
    });
    const token =
      Buffer.from(tenantId).toString('base64url') + '.' + randomBytes(32).toString('base64url');
    await db.session.create({
      data: {
        tenantId,
        userId,
        tokenHash: createHash('sha256').update(token).digest('hex'),
        expiresAt: new Date(Date.now() + 600_000),
      },
    });
    return {
      userId,
      tenantId,
      tenantName: code,
      account,
      displayName: account,
      role,
      cookie: 'campus_session=' + token,
    };
  }
  const admin = await person('admin', 'SCHOOL_ADMIN');
  const teacher = await person('teacher', 'TEACHER');
  const students = await Promise.all(
    Array.from({ length: count }, (_, i) => person('S' + (1000 + i), 'STUDENT')),
  );
  return { tenantId, semesterId, admin, teacher, students, person };
}
export type School = Awaited<ReturnType<typeof school>>;
export function request(
  actor: Person,
  path: string,
  body?: unknown,
  method = body === undefined ? 'GET' : 'POST',
  headers: Record<string, string> = {},
) {
  return fetch('http://127.0.0.1:' + testPort + '/api/v1' + path, {
    method,
    headers: {
      cookie: actor.cookie,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
export async function json(response: Promise<Response>, status = 200) {
  const res = await response;
  const body = await res.text();
  expect(res.status, body).toBe(status);
  return JSON.parse(body);
}

export const image = 'seedream-5.5';
export const video = 'seedance-2.0-mini';
export const steps = [
  { modelId: image, quantity: 1 },
  { modelId: image, quantity: 2 },
  { modelId: video, quantity: 1 },
];
export async function space(
  db: PrismaClient,
  s: School,
  type: SpaceType,
  amount: number,
  students: Person[] = s.students,
  billingUnit: BillingUnit = 'WHOLE_ORDER',
) {
  const { id: spaceId } = await json(
    request(s.teacher, '/spaces', {
      semesterId: s.semesterId,
      type,
      name: s.tenantId + ' ' + type,
    }),
  );
  const path = '/spaces/' + spaceId;
  if (amount)
    await json(
      request(s.admin, path + '/allocations', { points: amount, reason: 'Initial allocation' }),
    );
  if (students.length) {
    await json(
      request(s.teacher, path + '/roster/import', {
        rows: students.map((p) => ({ studentNumber: p.account, name: p.displayName })),
      }),
      type === 'PROJECT' ? 403 : 200,
    );
    if (type === 'PROJECT') {
      // Ledger tests start with accepted members. The target-invitation route has its own integration tests.
      await db.$transaction(async (tx) => {
        await tx.spaceMember.createMany({
          data: students.map((p) => ({ tenantId: s.tenantId, spaceId, userId: p.userId })),
        });
        await openMemberWallets(
          tx,
          s.teacher,
          spaceId,
          students.map((p) => ({ id: p.userId, account: p.account })),
          'fixture-accepted',
        );
      });
      await db.memberWallet.updateMany({
        where: { tenantId: s.tenantId, spaceId },
        data: { personalLimitPoints: 2_000 },
      });
    }
  }
  const { id: assignmentId } = await json(
    request(s.teacher, path + '/assignments', {
      title: 'Studio',
      isClassroomMode: true,
      allowedModelIds: [image, video, 'none'],
      billingUnit,
    }),
  );
  const input: SubmitRun = { spaceId, assignmentId, prompt: 'Courtyard', steps };
  return { spaceId: spaceId as string, assignmentId: assignmentId as string, path, input };
}
export function submit(actor: Person, input: SubmitRun, key: string) {
  return request(actor, '/workflows/runs', input, 'POST', { 'idempotency-key': key });
}
export async function invariant(db: PrismaClient, s: School) {
  const budget = await db.semesterBudget.findUniqueOrThrow({ where: { id: s.semesterId } });
  const spaces = await db.space.findMany({
    where: { tenantId: s.tenantId, semesterId: s.semesterId },
    include: { members: { include: { wallet: true } }, balance: true },
  });
  expect(spaces.length).toBeGreaterThan(0);
  let allocated = 0n;
  for (const v of spaces) {
    allocated += v.budgetPoints;
    expect(v.budgetPoints - v.frozenPoints - v.settledPoints).toBeGreaterThanOrEqual(0n);
    if (v.type === 'COURSE') {
      const packs = v.members.reduce(
        (n, m) => n + m.adminFrozenPoints + (m.wallet?.availablePoints ?? 0n),
        0n,
      );
      expect(v.balance!.unallocatedPoints + packs + v.frozenPoints + v.settledPoints).toBe(
        v.budgetPoints,
      );
    }
  }
  expect(budget.regularAvailPoints + budget.reserveAvailPoints + allocated).toBe(
    budget.totalPoolPoints,
  );
}

function latch() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}
// Start each contender in a distinct PG transaction. When requested, hold the funding rows
// with a separate connection until PostgreSQL reports that all contenders are blocked.
export async function race<T>(
  db: PrismaClient,
  operations: ((tx: Tx) => Promise<T>)[],
  semesters: string | string[] = [],
) {
  const start = Date.now();
  const ready = latch(),
    go = latch(),
    held = latch(),
    release = latch();
  const pids: number[] = [];
  const options = { isolationLevel: 'ReadCommitted' as const, maxWait: 8_000, timeout: 12_000 };
  const semesterIds = typeof semesters === 'string' ? [semesters] : semesters;
  const guard = semesterIds.length
    ? db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "SemesterBudget" WHERE id IN (${Prisma.join(semesterIds)}) ORDER BY id FOR UPDATE`;
        held.open();
        await release.wait;
      }, options)
    : Promise.resolve();
  if (semesterIds.length) await Promise.race([held.wait, guard]);
  const attempts = operations.map((op) =>
    db.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid()::int AS pid`;
      pids.push(row!.pid);
      if (pids.length === operations.length) ready.open();
      await go.wait;
      return op(tx);
    }, options),
  );
  const done = Promise.allSettled(attempts);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      ready.wait,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('PG barrier timeout')), 8_000);
      }),
    ]);
    expect(new Set(pids).size).toBe(operations.length);
    go.open();
    if (semesterIds.length) {
      let blocked = 0;
      const until = Date.now() + 5_000;
      while (blocked < operations.length && Date.now() < until) {
        const [row] = await db.$queryRaw<
          { blocked: number }[]
        >`SELECT count(*)::int AS blocked FROM pg_stat_activity
          WHERE pid IN (${Prisma.join(pids)}) AND cardinality(pg_blocking_pids(pid))>0`;
        blocked = row!.blocked;
        if (blocked < operations.length) await delay(10);
      }
      expect(blocked, 'PG waiters actually contending for the held row').toBe(operations.length);
    }
  } finally {
    clearTimeout(timer);
    go.open();
    release.open();
    await guard;
    await done;
  }
  const outcomes = (await done).map((r) => {
    if (r.status === 'fulfilled') return { ok: true as const, value: r.value };
    if (r.reason instanceof ApiError) return { ok: false as const, code: r.reason.code };
    throw r.reason;
  });
  const elapsedMs = Date.now() - start;
  expect(elapsedMs).toBeLessThan(12_000);
  return {
    outcomes,
    connections: new Set(pids).size,
    attempts: pids.length,
    retries: pids.length - operations.length,
    elapsedMs,
  };
}
