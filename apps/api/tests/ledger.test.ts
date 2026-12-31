import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { LocalStorageAdapter } from '../src/adapters/storage/index.js';
import { admitRun } from '../src/modules/workflow/admission.js';
import { finalizeNode, type FinalizeRequest } from '../src/modules/workflow/finalize.js';
import { lockFundingSpace, lockMember, type Tx } from '../src/modules/ledger/locks.js';
import { adjustMember, moveMemberFunds } from '../src/modules/ledger/member-funds.js';
import { COPY, type MemberChange, type SubmitRun } from '@campus-ai/shared';
import { createTestDatabase } from './database.js';
import {
  image,
  invariant,
  json,
  race,
  request,
  school,
  space,
  steps,
  submit,
  testPort,
  video,
  type Person,
  type School,
} from './ledger-fixture.js';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let db: typeof database.db;
let app: Awaited<ReturnType<typeof buildApp>>;
let storage: LocalStorageAdapter;
let directory: string;
beforeAll(async () => {
  database = await createTestDatabase('wp3');
  db = database.db;
  const parent = join(process.cwd(), 'node_modules', '.cache');
  await mkdir(parent, { recursive: true });
  directory = await mkdtemp(join(parent, 'wp3-proof-'));
  storage = new LocalStorageAdapter({ root: directory });
  app = await buildApp({ db, storageAdapter: storage });
  await app.listen({ host: '127.0.0.1', port: testPort });
}, 120_000);
afterAll(async () => {
  try {
    await app?.close();
  } finally {
    try {
      await database?.dispose();
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  }
});

describe('PostgreSQL education, governance and audit routes', () => {
  it('matches actor keywords by ledger ID in JSON and CSV only for authorized readers', async () => {
    const s = await school(db, 'ACTOR', 1);
    const student = s.students[0]!;
    await db.user.update({
      where: { id: s.teacher.userId },
      data: { displayName: '项目负责人', account: 'T001' },
    });
    await db.user.update({
      where: { id: s.admin.userId },
      data: { displayName: '试点校管理员', account: 'ADM01' },
    });
    const c = await space(db, s, 'COURSE', 100);
    await json(adjust(s.teacher, c.path, student, 'GRANT', 3));
    await json(
      request(
        s.admin,
        memberPath(c.path, student) + '/interventions',
        {
          action: 'GRANT',
          points: 2,
          reason: 'EQA-Budget',
          approver: 'Office',
        },
        'POST',
        { 'idempotency-key': 'actor-test' },
      ),
    );
    expect(await json(request(s.admin, '/spaces'))).toMatchObject([
      { ownerUserId: s.teacher.userId },
    ]);
    for (const reader of [student, s.teacher])
      expect((await json(request(reader, '/spaces')))[0]).not.toHaveProperty('ownerUserId');
    type Entry = {
      id: string;
      actorId: string;
      actorAccount: string | null;
      eventType: string;
      reason: string;
    };
    await db.walletLedgerEntry.create({
      data: {
        tenantId: s.tenantId,
        spaceId: c.spaceId,
        actorId: 'SYSTEM',
        targetStudent: student.userId,
        eventType: 'SETTLED',
        deltaPoints: 13,
        reason: 'Settlement',
      },
    });
    const all: Entry[] = await json(request(s.admin, '/ledger'));
    for (const date of ['from=2099-01-01T00:00:00.000Z', 'until=1999-01-01T00:00:00.000Z']) {
      expect(await json(request(s.admin, '/ledger?' + date))).toEqual([]);
      const csv = await request(s.admin, '/ledger/export.csv?' + date);
      expect(csv.status).toBe(200);
      expect((await csv.text()).trim().split('\r\n')).toHaveLength(1);
    }
    expect(all.filter((row) => row.actorAccount === 'ADM01')).toHaveLength(2);
    const personal: Entry[] = await json(request(student, '/ledger'));
    expect(personal.length).toBeGreaterThan(0);
    for (const row of personal) expect(row).toMatchObject({ actorId: '', actorAccount: null });
    const eventQuery = new URLSearchParams({
      spaceId: c.spaceId,
      q: COPY.campus.ledgerEvents.SETTLED,
    });
    const settled = all.filter((r) => r.eventType === 'SETTLED').map((r) => r.id);
    expect(settled).toHaveLength(1);
    expect((await json(request(s.admin, '/ledger?' + eventQuery))).map((r: Entry) => r.id)).toEqual(
      settled,
    );
    const exported = await request(s.admin, '/ledger/export.csv?' + eventQuery);
    expect(
      (await exported.text())
        .split('\r\n')
        .slice(1)
        .map((r) => r.split('"')[1]),
    ).toEqual(settled);
    for (const [q, actorId, eventType] of [
      [COPY.campus.systemActor, 'SYSTEM', ''],
      ['SyStEm', 'SYSTEM', ''],
      ['系', 'SYSTEM', ''],
      ['项目负责人', s.teacher.userId, ''],
      ['t001', s.teacher.userId, ''],
      ['试点校管理员', s.admin.userId, ''],
      ['ADM01', s.admin.userId, ''],
      ['adm01', s.admin.userId, ''],
      ['ADM01', s.admin.userId, 'COURSE_GRANT'],
      ['EQA-Budget', '', ''],
      ['missing-keyword', '', ''],
      ['T001', s.teacher.userId, 'COURSE_GRANT'],
    ] as const) {
      const params = new URLSearchParams({
        q,
        spaceId: c.spaceId,
        ...(eventType ? { eventType, actorId } : {}),
      });
      const expected = all
        .filter(
          (row) =>
            (actorId ? row.actorId === actorId : row.reason === q) &&
            (!eventType || row.eventType === eventType),
        )
        .map((row) => row.id);
      if (q !== 'missing-keyword') expect(expected.length).toBeGreaterThan(0);
      for (const reader of [s.admin, s.teacher]) {
        const rows: Entry[] = await json(request(reader, '/ledger?' + params));
        expect(rows.map((row) => row.id)).toEqual(expected);
        if (q.toLowerCase() === 'adm01') {
          expect(rows).toHaveLength(eventType ? 1 : 2);
          for (const row of rows) expect(row.actorAccount).toBe('ADM01');
        }
      }
      const csv = await request(s.admin, '/ledger/export.csv?' + params);
      expect(csv.status).toBe(200);
      expect(
        (await csv.text())
          .split('\r\n')
          .slice(1)
          .map((line) => line.split('"')[1]),
      ).toEqual(expected);
      params.delete('actorId');
      expect(await json(request(student, '/ledger?' + params))).toEqual([]);
      await json(request(student, '/ledger/export.csv?' + params), 403);
    }
  });
  it('posts the campus funding intent once across simultaneous retries and rejects changed terms', async () => {
    const s = await school(db, 'WEB-FUND', 1),
      course = await space(db, s, 'COURSE', 0);
    for (const reserve of [false, true]) {
      const path = course.path + (reserve ? '/reserve-allocations' : '/allocations'),
        headers = { 'idempotency-key': 'fund-' + reserve };
      const send = (points: number) =>
        request(
          s.admin,
          path,
          { points, ...(reserve ? { evidence: 'voucher' } : { reason: 'course' }) },
          'POST',
          headers,
        );
      const [first, replay] = await Promise.all([json(send(300)), json(send(300))]);
      expect(first).toEqual(replay);
      expect((await json(send(301), 409)).code).toBe('IDEMPOTENCY_CONFLICT');
    }
    expect((await json(request(s.admin, course.path))).budgetPoints).toBe('600');
    await invariant(db, s);
  });

  it('keeps the original fee claim frozen across callbacks until an authorized, funded approval', async () => {
    const s = await school(db, 'FEES', 1),
      p = s.students[0]!,
      c = await space(db, s, 'COURSE', 40);
    await json(adjust(s.teacher, c.path, p, 'GRANT', 13));
    const { runId } = await json(submit(p, { ...c.input, steps: [steps[0]!] }, 'price'), 202);
    const { id: nodeId } = await db.nodeRun.findFirstOrThrow({ where: { workflowRunId: runId } });
    await evidence(s.tenantId, runId, nodeId, 1);
    const verified: FinalizeRequest = {
      tenantId: s.tenantId,
      runId,
      nodeId,
      evidence: 'VERIFIED_DELIVERY',
      traceId: 'verified',
    };
    expect(await close({ ...verified, actualPoints: 20 })).toMatchObject({
      posted: 0,
      disposition: 'FEE_RECONCILIATION_REQUIRED',
    });
    const approve = (actor: Person) =>
      request(actor, '/workflows/runs/' + runId + '/nodes/' + nodeId + '/fee-approval', {
        approver: '学院',
        reason: '核对回执',
      });
    await json(approve(s.teacher), 403);
    expect((await json(approve(s.admin), 409)).code).toBe('INSUFFICIENT_FEE_CREDIT');
    await json(adjust(s.teacher, c.path, p, 'GRANT', 7));
    expect(await close(verified)).toMatchObject({
      posted: 0,
      disposition: 'FEE_RECONCILIATION_REQUIRED',
    });
    expect(await getSpace(c.spaceId)).toMatchObject({ settledPoints: 0n, frozenPoints: 13n });
    await json(approve(s.admin));
    await json(approve(s.admin));
    expect(await getSpace(c.spaceId)).toMatchObject({ settledPoints: 20n, frozenPoints: 0n });
    expect(
      await db.walletLedgerEntry.count({
        where: { taskId: runId, eventType: 'SETTLED', deltaPoints: 20 },
      }),
    ).toBe(1);
    expect(
      await db.walletLedgerEntry.count({
        where: { taskId: runId, eventType: 'FEE_APPROVED', approver: '学院' },
      }),
    ).toBe(1);
    await invariant(db, s);
  });

  it('serializes the last student slot even when neither semester nor space is shared by contenders', async () => {
    const s = await school(db, 'CROSS_TERM', 1),
      p = s.students[0]!;
    const second = await db.semesterBudget.create({
      data: {
        tenantId: s.tenantId,
        termCode: 'SPRING',
        totalPoolPoints: 8_000_000,
        regularAvailPoints: 6_800_000,
        reserveAvailPoints: 1_200_000,
      },
    });
    const s2 = { ...s, semesterId: second.id };
    const a = await space(db, s, 'PROJECT', 1_000),
      b = await space(db, s2, 'PROJECT', 1_000);
    await json(submit(p, a.input, 'existing'), 202);
    const { outcomes: out } = await race(db, [
      attempt(p, a.input, 'one'),
      attempt(p, b.input, 'two'),
    ]);
    expect(out.filter((r) => r.ok)).toHaveLength(1);
    expect(out.filter((r) => !r.ok)).toEqual([{ ok: false, code: 'CONCURRENCY_LIMIT' }]);
    expect(await counts(s)).toMatchObject({ freezes: 2, held: 574n });
    await invariant(db, s);
    await invariant(db, s2);
  });
  it('uses the same four filters in JSON and CSV, escapes each formula prefix and quotes, and redacts student audit data', async () => {
    const s = await school(db, 'CSV', 1),
      p = s.students[0]!,
      c = await space(db, s, 'COURSE', 100);
    const other = await space(db, s, 'COURSE', 100);
    for (const [i, prefix] of ['=', '+', '-', '@'].entries()) {
      await json(
        request(
          s.admin,
          memberPath(c.path, p) + '/interventions',
          {
            action: 'GRANT',
            points: i + 1,
            reason: prefix + '1, "依据"\n第二行',
            approver: '@审批处',
          },
          'POST',
          { 'idempotency-key': 'csv-' + i },
        ),
      );
    }
    await json(adjust(s.teacher, c.path, p, 'GRANT', 3));
    await json(
      request(
        s.admin,
        memberPath(other.path, p) + '/interventions',
        {
          action: 'GRANT',
          points: 2,
          reason: '=1, "依据"',
          approver: '校办',
        },
        'POST',
        { 'idempotency-key': 'other-csv' },
      ),
    );
    const filters = new URLSearchParams({
      spaceId: c.spaceId,
      actorId: s.admin.userId,
      eventType: 'COURSE_GRANT',
      q: '依据',
      sort: 'amount_asc',
    });
    const rows = await json(request(s.teacher, '/ledger?' + filters));
    expect(rows.map((r: { deltaPoints: number }) => r.deltaPoints)).toEqual([1, 2, 3, 4]);
    const byLabel = new URLSearchParams(filters);
    byLabel.set('q', COPY.campus.ledgerEvents.COURSE_GRANT);
    expect(await json(request(s.teacher, '/ledger?' + byLabel))).toEqual(rows);
    expect(rows[0]).toMatchObject({
      spaceId: c.spaceId,
      actorId: s.admin.userId,
      studentNumber: p.account,
      approver: '@审批处',
    });
    const csv = await request(s.admin, '/ledger/export.csv?' + filters);
    expect(csv.status).toBe(200);
    expect(csv.headers.get('content-type')).toContain('text/csv');
    const bytes = Buffer.from(await csv.arrayBuffer());
    expect([...bytes.subarray(0, 3)]).toEqual([239, 187, 191]);
    const text = bytes.toString('utf8');
    expect(text).toContain(
      '"流水号","绝对时间","空间","操作人ID","事项","点数","任务号","学号","依据"',
    );
    for (const prefix of ['=', '+', '-', '@'])
      expect(text).toContain(`"'${prefix}1, ""依据""\n第二行"`);
    const labeledCsv = await request(s.admin, '/ledger/export.csv?' + byLabel);
    expect(Buffer.from(await labeledCsv.arrayBuffer())).toEqual(bytes);
    expect(text.match(/"'@审批处"/g)).toHaveLength(4);
    expect(text).not.toContain(other.spaceId);
    expect(text).toContain(p.account);
    await db.walletLedgerEntry.create({
      data: {
        tenantId: s.tenantId,
        spaceId: c.spaceId,
        actorId: 'prior',
        eventType: 'HISTORICAL',
        deltaPoints: -3,
        reason: '\t  =1+1',
        traceId: 'legacy-csv',
      },
    });
    const historic = await request(s.admin, '/ledger/export.csv?eventType=HISTORICAL');
    expect(await historic.text()).toContain(`"'\t  =1+1","-3"`);
    await json(request(s.teacher, '/ledger/export.csv?' + filters), 403);
    const ownRows = await json(
      request(p, '/ledger?spaceId=' + c.spaceId + '&eventType=COURSE_GRANT'),
    );
    expect(ownRows).toHaveLength(5);
    expect(JSON.stringify(ownRows)).not.toContain('审批处');
    expect(
      await json(request(p, '/ledger?spaceId=' + c.spaceId + '&q=' + encodeURIComponent('依据'))),
    ).toEqual([]);
    const b = await school(db, 'FOREIGN', 1);
    const visible = await json(request(p, '/spaces'));
    expect(visible.map((row: { id: string }) => row.id).sort()).toEqual(
      [c.spaceId, other.spaceId].sort(),
    );
    expect(await json(request(b.admin, '/spaces'))).toEqual([]);
    expect(await json(request(b.admin, '/ledger?' + filters))).toEqual([]);
    await json(
      request(b.admin, c.path + '/allocations', { points: 1, reason: 'Wrong tenant' }),
      403,
    );
    const spec = await json(fetch('http://127.0.0.1:' + testPort + '/openapi.json'));
    expect(spec.openapi).toBe('3.1.0');
    const intervention =
      spec.paths['/api/v1/spaces/{spaceId}/members/{studentId}/interventions'].post;
    expect(intervention.parameters).toContainEqual(
      expect.objectContaining({
        in: 'header',
        name: 'idempotency-key',
        required: true,
        schema: expect.objectContaining({ type: 'string', minLength: 1, pattern: '\\S' }),
      }),
    );
    expect(spec.paths['/api/v1/ledger/export.csv'].get.responses['200'].content).toHaveProperty(
      'text/csv',
    );
    expect(
      spec.paths['/api/v1/workflows/runs'].post.responses['202'].content[
        'application/json'
      ].schema.required.sort(),
    ).toEqual(['availablePoints', 'frozenPoints', 'runId']);
    await invariant(db, s);
  });

  it('settles per step, rechecks the latest retry policy, grades delivered work and keeps archived refunds in the regular pool', async () => {
    const s = await school(db, 'PER_STEP'),
      p = s.students[0]!,
      peer = s.students[1]!;
    const c = await space(db, s, 'COURSE', 1_000, s.students, 'PER_STEP');
    await json(adjust(s.teacher, c.path, p, 'GRANT', 600));
    const { runId } = await json(submit(p, c.input, 'first'), 202);
    const batch = await nodes(runId);
    for (const n of batch.slice(0, 2)) {
      await evidence(s.tenantId, runId, n.id, steps[n.stepIndex]!.quantity);
      await close({
        tenantId: s.tenantId,
        runId,
        nodeId: n.id,
        evidence: 'VERIFIED_DELIVERY',
        traceId: 'part',
      });
    }
    const oldId = batch[2]!.id;
    await close({
      tenantId: s.tenantId,
      runId,
      nodeId: oldId,
      evidence: 'CONFIRMED_FAILURE',
      traceId: 'failure',
    });
    const get = () => db.workflowRun.findUniqueOrThrow({ where: { id: runId } });
    expect(await get()).toMatchObject({
      status: 'PARTIAL_SUCCEEDED',
      settledPoints: 39,
      releasedPoints: 248,
      frozenPoints: 0,
    });
    const slot = () => db.userConcurrencyLock.findFirstOrThrow({ where: { userId: p.userId } });
    expect((await slot()).inFlight).toBe(0);
    const retry = (key: string) =>
      request(p, '/workflows/runs/' + runId + '/rerun', { spaceId: c.spaceId }, 'POST', {
        'idempotency-key': key,
      });
    await db.assignment.update({
      where: { id: c.assignmentId },
      data: { allowedModelIds: [image] },
    });
    expect((await json(retry('retry'), 409)).code).toBe('MODEL_NOT_ALLOWED');
    await db.assignment.update({
      where: { id: c.assignmentId },
      data: { allowedModelIds: [image, video] },
    });
    const [x, y] = await Promise.all([retry('R1'), retry('R2')]);
    expect([x.status, y.status].sort()).toEqual([202, 409]);
    const [xr, yr] = await Promise.all([x.json(), y.json()]);
    const accepted = x.status === 202 ? xr : yr;
    expect(accepted).toMatchObject({ runId, frozenPoints: 248 });
    expect(await json(retry(x.status === 202 ? 'R1' : 'R2'), 202)).toEqual(accepted);
    expect((await slot()).inFlight).toBe(1);
    expect(
      await close({
        tenantId: s.tenantId,
        runId,
        nodeId: oldId,
        evidence: 'CONFIRMED_FAILURE',
        traceId: 'late',
      }),
    ).toMatchObject({ posted: 0 });
    const current = (await nodes(runId))[2]!;
    await evidence(s.tenantId, runId, current.id, 1);
    await close({
      tenantId: s.tenantId,
      runId,
      nodeId: current.id,
      evidence: 'VERIFIED_DELIVERY',
      traceId: 'done',
    });
    expect(await get()).toMatchObject({
      status: 'SUCCEEDED',
      settledPoints: 287,
      releasedPoints: 248,
      frozenPoints: 0,
    });
    expect((await slot()).inFlight).toBe(0);
    const submissions = await json(request(s.teacher, c.path + '/submissions'));
    expect(submissions).toHaveLength(1);
    const grade = c.path + '/submissions/' + submissions[0].id + '/review';
    const review = { score: 94, comment: '材料与空间表达清晰', recommended: true };
    for (const input of [
      { ...review, score: 101 },
      { ...review, score: 93.5 },
      { ...review, comment: '  ' },
    ])
      await json(request(s.teacher, grade, input), 400);
    await json(request(peer, grade, review), 403);
    await json(request(s.teacher, grade, review));
    expect((await json(request(p, c.path + '/submissions')))[0].review).toEqual({
      ...review,
      reviewerId: s.teacher.userId,
    });
    expect(await json(request(peer, c.path + '/submissions'))).toEqual([]);
    const original = await db.assetObject.findFirstOrThrow({ where: { nodeRunId: current.id } });
    const content = '/assets/' + original.id + '/content';
    const download = await request(p, content);
    expect(download.status).toBe(200);
    const originalBytes = Buffer.from(await download.arrayBuffer());
    expect(createHash('sha256').update(originalBytes).digest('hex')).toBe(original.sha256);
    await json(request(s.admin, c.path + '/archive', { reason: '结项' }));
    expect(await json(request(p, '/spaces'))).toContainEqual(
      expect.objectContaining({ id: c.spaceId, status: 'ARCHIVED' }),
    );
    expect(await json(request(p, c.path))).toMatchObject({
      myAvailablePoints: '0',
      mySettledPoints: '287',
    });
    expect(await json(request(p, c.path + '/submissions'))).toEqual([
      expect.objectContaining({
        workflowRunId: runId,
        review: { ...review, reviewerId: s.teacher.userId },
      }),
    ]);
    expect(await json(request(p, '/workflows/runs/' + runId))).toMatchObject({
      status: 'SUCCEEDED',
    });
    for (const url of [content, content + '?preview=1']) {
      const file = await request(p, url);
      expect(file.status).toBe(200);
      expect(Buffer.from(await file.arrayBuffer())).toEqual(originalBytes);
      await json(request(peer, url), 403);
    }
    expect(await json(request(peer, c.path + '/runs'))).toEqual([]);
    await json(request(peer, '/workflows/runs/' + runId), 403);
    await json(submit(p, c.input, 'new-after-archive'), 403);
    await json(submit(p, c.input, 'first'), 403);
    await json(retry('after-archive'), 403);
    await json(retry(x.status === 202 ? 'R1' : 'R2'), 403);
    expect(await getSpace(c.spaceId)).toMatchObject({ budgetPoints: 287n, settledPoints: 287n });
    const entry = await db.walletLedgerEntry.findFirstOrThrow({
      where: { taskId: runId, eventType: 'SETTLED', deltaPoints: 248 },
    });
    const path = '/ledger/' + entry.id + '/reversals';
    await json(request(s.admin, path, { points: 48, reason: '减免', operationKey: 'one' }));
    const rivals = await Promise.all(
      ['two', 'three'].map((operationKey) =>
        request(s.admin, path, { points: 200, reason: '减免', operationKey }),
      ),
    );
    expect(rivals.map((r) => r.status).sort()).toEqual([200, 409]);
    await Promise.all(rivals.map((r) => r.text()));
    expect(await getSpace(c.spaceId)).toMatchObject({ budgetPoints: 39n, settledPoints: 39n });
    expect(await db.walletLedgerEntry.findUniqueOrThrow({ where: { id: entry.id } })).toEqual(
      entry,
    );
    await invariant(db, s);
  });
  it('keeps only final whole-order originals in project history and preserves voluntary exits on upgrade', async () => {
    const s = await school(db, 'HISTORY', 3);
    const [owner, peer, withdrawn] = s.students as [Person, Person, Person];
    const project = await space(db, s, 'PROJECT', 1_000);
    const { runId } = await json(submit(owner, project.input, 'whole'), 202);
    const batch = await nodes(runId);
    expect(batch).toHaveLength(3);
    for (const node of batch) {
      await evidence(s.tenantId, runId, node.id, steps[node.stepIndex]!.quantity);
      await close({
        tenantId: s.tenantId,
        runId,
        nodeId: node.id,
        evidence: 'VERIFIED_DELIVERY',
        traceId: 'project-history',
      });
    }
    const file = async (nodeId: string) => {
      const asset = await db.assetObject.findFirstOrThrow({ where: { nodeRunId: nodeId } });
      return '/assets/' + asset.id + '/content';
    };
    const intermediate = await file(batch[0]!.id),
      final = await file(batch[2]!.id);
    await json(request(owner, intermediate), 403);
    expect(await json(request(withdrawn, project.path + '/exit', undefined, 'POST'))).toEqual({
      status: 'EXITED',
    });
    await json(request(s.admin, project.path + '/archive', { reason: 'End of term' }));
    const checkHistory = async () => {
      const [run] = await json(request(owner, project.path + '/runs'));
      expect(run.id).toBe(runId);
      expect(run.nodes.map((n: { assets: unknown[] }) => n.assets.length)).toEqual([0, 0, 1]);
      expect((await request(owner, final)).status).toBe(200);
      await json(request(owner, intermediate), 403);
      await json(request(peer, final), 403);
      await json(request(withdrawn, project.path), 403);
      await json(request(withdrawn, project.path + '/submissions'), 403);
    };
    await checkHistory();
    // A historical receipt cannot admit a request into a closed space, even
    // when an old roster still says ACTIVE.
    await db.spaceMember.update({
      where: {
        tenantId_spaceId_userId: {
          tenantId: s.tenantId,
          spaceId: project.spaceId,
          userId: owner.userId,
        },
      },
      data: { status: 'ACTIVE' },
    });
    await json(submit(owner, project.input, 'whole'), 403);
    // Replay the actual upgrade against the old close-out representation.
    await db.spaceMember.updateMany({
      where: { spaceId: project.spaceId },
      data: { status: 'EXITED' },
    });
    const backfill = await readFile(
      new URL(
        '../prisma/migrations/202612040007_restore_archived_members/migration.sql',
        import.meta.url,
      ),
      'utf8',
    );
    await db.$executeRawUnsafe(backfill);
    await checkHistory();
    expect(
      await db.spaceMember.count({ where: { spaceId: project.spaceId, status: 'ARCHIVED' } }),
    ).toBe(2);
    await invariant(db, s);
  });
  it('imports UTF-8 rosters atomically, rejects existing or repeated numbers and enforces the 100-person boundary', async () => {
    const s = await school(db, 'ROSTER', 1),
      c = await space(db, s, 'COURSE', 50, []);
    await db.user.update({
      where: { id: s.students[0]!.userId },
      data: { displayName: '原有学生' },
    });
    const post = (body: unknown) => request(s.teacher, c.path + '/roster/import', body);
    const raw = (body: Uint8Array | string) =>
      fetch('http://127.0.0.1:' + testPort + '/api/v1' + c.path + '/roster/import', {
        method: 'POST',
        headers: { cookie: s.teacher.cookie, 'content-type': 'text/csv; charset=utf-8' },
        body: Buffer.from(body as string),
      });
    expect(await json(raw('\uFEFF学号,姓名\r\nS1000,原有学生\r\nS1001,"林,晴"'))).toEqual({
      imported: 2,
    });
    expect(
      (await db.memberWallet.findMany({ where: { spaceId: c.spaceId } })).map(
        (w) => w.availablePoints,
      ),
    ).toEqual([0n, 0n]);
    expect(await json(post({ csv: 'S1010,甲\nS1010,乙' }), 409)).toEqual({
      code: 'DUPLICATE_STUDENT_NUMBER',
    });
    expect(await json(post({ csv: 'S1011,甲\nS1000,同学' }), 409)).toEqual({
      code: 'DUPLICATE_STUDENT_NUMBER',
    });
    expect(
      await db.user.count({ where: { tenantId: s.tenantId, account: { in: ['S1010', 'S1011'] } } }),
    ).toBe(0);
    expect(await db.spaceMember.count({ where: { spaceId: c.spaceId } })).toBe(2);
    await json(raw(Uint8Array.from([0xff, 0xfe, 0x20])), 400);
    const rows = Array.from({ length: 101 }, (_, i) => ({ studentNumber: 'B' + i, name: '新生' }));
    await json(post({ rows }), 400);
    expect(await json(post({ rows: rows.slice(0, 100) }))).toEqual({ imported: 100 });
    expect(
      await db.memberWallet.count({
        where: { spaceId: c.spaceId, availablePoints: 0n, personalLimitPoints: 0n },
      }),
    ).toBe(102);
    await invariant(db, s);
  });

  it('narrows classroom models, prices on the server, commits one traced outbox and rolls everything back on an outbox failure', async () => {
    const s = await school(db, 'POLICY', 1),
      c = await space(db, s, 'PROJECT', 1_000);
    const p = s.students[0]!;
    const { id } = await json(
      request(s.teacher, c.path + '/assignments', {
        title: '课堂作业',
        isClassroomMode: true,
        allowedModelIds: [image, video, 'seedance-2.5-pro', 'none'],
        billingUnit: 'PER_STEP',
      }),
    );
    expect((await db.assignment.findUniqueOrThrow({ where: { id } })).allowedModelIds).toEqual([
      image,
      video,
      'none',
    ]);
    const input = { ...c.input, assignmentId: id };
    expect(
      (
        await json(
          submit(p, { ...input, steps: [{ modelId: 'seedance-2.5-pro', quantity: 1 }] }, 'denied'),
          409,
        )
      ).code,
    ).toBe('MODEL_NOT_ALLOWED');
    await json(
      request(p, '/workflows/runs', { ...input, points: 1 }, 'POST', {
        'idempotency-key': 'untrusted-price',
      }),
      400,
    );
    await db.$executeRaw`ALTER TABLE "TransactionalOutbox" ADD CONSTRAINT test_outbox_fault CHECK ("traceId" <> 'fault-after-freeze')`;
    try {
      const bad = await request(p, '/workflows/runs', input, 'POST', {
        'idempotency-key': 'same',
        'x-trace-id': 'fault-after-freeze',
      });
      expect(bad.status).toBe(500);
      await bad.text();
      expect(await counts(s)).toEqual({ runs: 0, nodes: 0, outbox: 0, freezes: 0, held: 0n });
      expect(await db.userConcurrencyLock.count({ where: { tenantId: s.tenantId } })).toBe(0);
    } finally {
      await db.$executeRaw`ALTER TABLE "TransactionalOutbox" DROP CONSTRAINT test_outbox_fault`;
    }
    const result = await json(
      request(p, '/workflows/runs', input, 'POST', {
        'idempotency-key': 'same',
        'x-trace-id': 'accepted',
      }),
      202,
    );
    expect(result).toMatchObject({ frozenPoints: 287, availablePoints: '713' });
    expect((await nodes(result.runId)).map((n) => n.frozenPoints)).toEqual([13, 26, 248]);
    expect(
      await db.transactionalOutbox.findFirstOrThrow({ where: { aggregateId: result.runId } }),
    ).toMatchObject({
      status: 'PENDING',
      traceId: 'accepted',
      payloadJson: { priority: 0, runId: result.runId },
    });
    await invariant(db, s);
  });

  it('binds an intervention key to all six approval fields and posts each approved operation once', async () => {
    const s = await school(db, 'MEMBER-INTERVENTION', 2);
    const c = await space(db, s, 'COURSE', 100);
    const other = await space(db, s, 'COURSE', 100);
    const p = s.students[0]!;
    const path = memberPath(c.path, p) + '/interventions';
    const headers = { 'idempotency-key': 'member-credit' };
    const intervene = (body: object, url = path) => request(s.admin, url, body, 'POST', headers);
    const where = { tenantId: s.tenantId };
    const state = async () => ({
      pools: await db.spaceBalance.findMany({ where, orderBy: { spaceId: 'asc' } }),
      wallets: await db.memberWallet.findMany({
        where,
        orderBy: [{ spaceId: 'asc' }, { userId: 'asc' }],
      }),
      entries: await db.walletLedgerEntry.count({ where }),
    });
    const before = await state();
    const grant = { action: 'GRANT', points: 13 };
    await json(intervene({ ...grant, approver: '张主任' }), 400);
    await json(intervene({ ...grant, reason: '补发材料用量' }), 400);
    const approved = { ...grant, reason: '补发材料用量', approver: '张主任' };
    await json(intervene({ ...approved, approver: '  ' }), 400);
    for (const key of [undefined, '', '   ']) {
      await json(
        request(
          s.admin,
          path,
          approved,
          'POST',
          key === undefined ? {} : { 'idempotency-key': key },
        ),
        400,
      );
      expect(await state()).toEqual(before);
    }
    const ta = await s.person('helper', 'TA');
    await json(request(ta, path, approved, 'POST', headers), 403);
    expect(await state()).toEqual(before);

    const [first, retry] = await Promise.all([
      json(intervene(approved)),
      json(intervene(approved)),
    ]);
    expect(retry).toEqual(first);
    const posted = await state();
    expect(posted.entries).toBe(before.entries + 1);
    expect(posted.pools.find((row) => row.spaceId === c.spaceId)?.unallocatedPoints).toBe(87n);
    expect(
      posted.wallets.find((row) => row.spaceId === c.spaceId && row.userId === p.userId)
        ?.availablePoints,
    ).toBe(13n);
    for (const [url, body] of [
      [memberPath(other.path, p) + '/interventions', approved],
      [memberPath(c.path, s.students[1]!) + '/interventions', approved],
      [path, { ...approved, action: 'FREEZE' }],
      [path, { ...approved, points: 7 }],
      [path, { ...approved, reason: '新的审批依据' }],
      [path, { ...approved, approver: '李主任' }],
    ] as const) {
      expect((await json(intervene(body, url), 409)).code).toBe('IDEMPOTENCY_CONFLICT');
      expect(await state()).toEqual(posted);
    }
    expect(
      await db.walletLedgerEntry.findUniqueOrThrow({ where: { id: BigInt(first.id) } }),
    ).toMatchObject({
      eventType: 'COURSE_GRANT',
      tenantId: s.tenantId,
      spaceId: c.spaceId,
      actorId: s.admin.userId,
      targetStudent: p.userId,
      deltaPoints: 13,
      reason: approved.reason,
      approver: approved.approver,
    });
    const second = await json(
      request(s.admin, path, approved, 'POST', { 'idempotency-key': 'second-credit' }),
    );
    expect(second.id).not.toBe(first.id);
    const twice = await state();
    expect(twice.entries).toBe(before.entries + 2);
    expect(twice.pools.find((row) => row.spaceId === c.spaceId)?.unallocatedPoints).toBe(74n);
    expect(
      twice.wallets.find((row) => row.spaceId === c.spaceId && row.userId === p.userId)
        ?.availablePoints,
    ).toBe(26n);
    await invariant(db, s);
  });

  it('replays an approved absolute project limit even after the limit has changed again', async () => {
    const s = await school(db, 'LIMIT-INTERVENTION', 1);
    const p = s.students[0]!;
    const project = await space(db, s, 'PROJECT', 500);
    const path = memberPath(project.path, p) + '/interventions';
    const setLimit = (points: number, key: string) =>
      request(
        s.admin,
        path,
        { action: 'SET_LIMIT', points, reason: 'Studio quota', approver: 'Dean' },
        'POST',
        { 'idempotency-key': key },
      );
    const first = await json(setLimit(180, 'first'));
    await json(setLimit(220, 'second'));
    expect(await json(setLimit(180, 'first'))).toEqual(first);
    await json(setLimit(200, 'first'), 409);
    const where = { tenantId: s.tenantId, spaceId: project.spaceId };
    const wallet = await db.memberWallet.findUniqueOrThrow({
      where: { tenantId_spaceId_userId: { ...where, userId: p.userId } },
    });
    expect(wallet.personalLimitPoints).toBe(220n);
    expect(
      await db.walletLedgerEntry.count({ where: { ...where, eventType: 'PROJECT_LIMIT' } }),
    ).toBe(2);
  });

  it('accepts one approval when competing first uses of its key lock different semesters', async () => {
    const s = await school(db, 'APPROVAL-RACE', 1);
    const p = s.students[0]!;
    const otherTerm = await db.semesterBudget.create({
      data: {
        tenantId: s.tenantId,
        termCode: 'SPRING',
        totalPoolPoints: 100,
        regularAvailPoints: 100,
        reserveAvailPoints: 0,
      },
    });
    const otherSchoolTerm = { ...s, semesterId: otherTerm.id };
    const courses = [
      await space(db, s, 'COURSE', 50),
      await space(db, otherSchoolTerm, 'COURSE', 50),
    ];
    const where = { tenantId: s.tenantId };
    const entries = await db.walletLedgerEntry.count({ where });
    const result = await race(
      db,
      courses.map(
        (course, i) => (tx: Tx) =>
          adjustMember(
            tx,
            s.admin,
            course.spaceId,
            p.userId,
            { action: 'GRANT', points: 11 + i, reason: 'Materials' },
            'race-' + i,
            { approver: 'Dean', requestKey: 'one-approval' },
          ),
      ),
      [s.semesterId, otherTerm.id],
    );
    expect(result.outcomes.filter((r) => !r.ok)).toEqual([
      { ok: false, code: 'IDEMPOTENCY_CONFLICT' },
    ]);
    expect(result.outcomes.filter((r) => r.ok)).toHaveLength(1);
    expect(await db.walletLedgerEntry.count({ where })).toBe(entries + 1);
    for (const [i, course] of courses.entries()) {
      const points = result.outcomes[i]!.ok ? BigInt(11 + i) : 0n;
      const wallet = await db.memberWallet.findUniqueOrThrow({
        where: { tenantId_spaceId_userId: { ...where, spaceId: course.spaceId, userId: p.userId } },
      });
      expect(wallet.availablePoints).toBe(points);
      expect((await getSpace(course.spaceId)).balance!.unallocatedPoints).toBe(50n - points);
    }
    await invariant(db, s);
    await invariant(db, otherSchoolTerm);
  });

  it('recognizes both older scoped approval key formats before authorizing a new posting', async () => {
    const s = await school(db, 'OLDER-APPROVALS', 1);
    const p = s.students[0]!;
    const course = await space(db, s, 'COURSE', 50);
    const project = await space(db, s, 'PROJECT', 50);
    const secondAdmin = await s.person('next-admin', 'SCHOOL_ADMIN');
    const reason = 'Materials';
    const approver = 'Dean';
    for (const [target, other, action, points] of [
      [course, project, 'GRANT', 13],
      [project, course, 'SET_LIMIT', 180],
    ] as const) {
      const requestKey = 'old_"quota"%:' + action;
      const grantKey = JSON.stringify(['COURSE_GRANT', target.spaceId, s.admin.userId, requestKey]);
      const operationKey =
        action === 'GRANT'
          ? grantKey
          : 'MEMBER-CHANGE:' +
            createHash('sha256').update(grantKey).digest('hex') +
            ':SET_LIMIT:180';
      const change: MemberChange = { action, points, reason };
      const key = { tenantId: s.tenantId, spaceId: target.spaceId, userId: p.userId };
      const old = await db.$transaction(async (tx) => {
        const locked = await lockFundingSpace(tx, s.tenantId, target.spaceId);
        const movement = await moveMemberFunds(tx, locked, await lockMember(tx, key), key, change);
        return tx.walletLedgerEntry.create({
          data: {
            ...movement,
            tenantId: s.tenantId,
            spaceId: target.spaceId,
            semesterId: s.semesterId,
            targetStudent: p.userId,
            actorId: s.admin.userId,
            approver,
            reason,
            operationKey,
          },
        });
      });
      const entries = await db.walletLedgerEntry.count({ where: { tenantId: s.tenantId } });
      const post = (path: string, body: MemberChange) =>
        request(
          secondAdmin,
          memberPath(path, p) + '/interventions',
          { ...body, approver },
          'POST',
          { 'idempotency-key': requestKey },
        );
      expect((await json(post(other.path, change), 409)).code).toBe('IDEMPOTENCY_CONFLICT');
      expect(await json(post(target.path, change))).toEqual({ id: old.id.toString() });
      expect((await json(post(target.path, { ...change, points: points + 1 }), 409)).code).toBe(
        'IDEMPOTENCY_CONFLICT',
      );
      expect(await db.walletLedgerEntry.count({ where: { tenantId: s.tenantId } })).toBe(entries);
      const wallet = await db.memberWallet.findUniqueOrThrow({
        where: { tenantId_spaceId_userId: key },
      });
      expect(action === 'GRANT' ? wallet.availablePoints : wallet.personalLimitPoints).toBe(
        BigInt(points),
      );
    }
    await invariant(db, s);
  });

  it('scopes reserve vouchers and hands pending material to the new owner', async () => {
    const s = await school(db, 'CONTROL', 1),
      c = await space(db, s, 'COURSE', 100);
    const p = s.students[0]!,
      ta = await s.person('helper', 'TA'),
      next = await s.person('next', 'TEACHER');
    await db.spaceMember.create({
      data: { tenantId: s.tenantId, spaceId: c.spaceId, userId: ta.userId },
    });
    const { id: requestId } = await json(
      request(ta, c.path + '/supplements', { points: 30, evidence: '线下材料 A' }),
    );
    await json(request(ta, c.path + '/reserve-allocations', { points: 30, evidence: '凭证' }), 403);
    await json(request(s.admin, c.path + '/handover', { newOwnerId: next.userId }));
    await json(adjust(s.teacher, c.path, p, 'GRANT', 1), 403);
    await json(adjust(next, c.path, p, 'GRANT', 1));
    const materials = await json(request(next, c.path + '/supplements'));
    expect(materials).toEqual([
      expect.objectContaining({
        id: requestId,
        registeredBy: ta.userId,
        responsibleTeacherId: next.userId,
      }),
    ]);
    const other = await space(db, s, 'PROJECT', 0, []);
    await json(
      request(s.admin, other.path + '/reserve-allocations', {
        points: 30,
        evidence: '凭证 A',
        requestId,
      }),
      403,
    );
    await json(
      request(s.admin, c.path + '/reserve-allocations', {
        points: 31,
        evidence: '凭证 A',
        requestId,
      }),
      409,
    );
    for (let i = 0; i < 2; i++)
      await json(
        request(s.admin, c.path + '/reserve-allocations', {
          points: 30,
          evidence: '凭证 A',
          requestId,
        }),
      );
    expect(
      await db.walletLedgerEntry.count({
        where: { tenantId: s.tenantId, eventType: 'RESERVE_SUPPLEMENT', reason: '凭证 A' },
      }),
    ).toBe(1);
    await json(
      request(s.admin, c.path + '/reserve-allocations', { points: 5, evidence: '独立凭证' }),
    );
    expect((await getSpace(c.spaceId)).budgetPoints).toBe(135n);
    await invariant(db, s);
  });

  it('enforces manual stop and refuses resume exactly at 98 percent', async () => {
    const s = await school(db, 'PAUSE', 1),
      c = await space(db, s, 'PROJECT', 1_000),
      p = s.students[0]!;
    const ctl = (paused: boolean) =>
      request(s.admin, '/semesters/' + s.semesterId + '/order-control', {
        paused,
        reason: '校方审核',
      });
    await json(ctl(true));
    expect((await json(submit(p, c.input, 'paused'), 409)).code).toBe('ORDERS_PAUSED');
    await json(ctl(false));
    await json(submit(p, c.input, 'live'), 202);
    await json(ctl(true));
    const amount = 7_840_000n - 287n;
    const archived = await db.$transaction(async (tx) => {
      await tx.semesterBudget.update({
        where: { id: s.semesterId },
        data: { regularAvailPoints: 8_000_000n - 1000n - amount, reserveAvailPoints: 0 },
      });
      return tx.space.create({
        data: {
          tenantId: s.tenantId,
          semesterId: s.semesterId,
          type: 'PROJECT',
          status: 'ARCHIVED',
          name: '已结项',
          budgetPoints: amount,
          settledPoints: amount,
        },
      });
    });
    expect((await json(ctl(false), 409)).code).toBe('SEMESTER_CIRCUIT_OPEN');
    expect(
      await db.semesterBudget.findUniqueOrThrow({ where: { id: s.semesterId } }),
    ).toMatchObject({ isPausedByAdmin: true });
    // Restore 287 points of headroom: the candidate bringing exposure to the line must still fail.
    await db.space.update({
      where: { id: archived.id },
      data: { settledPoints: { decrement: 287 } },
    });
    await json(ctl(false));
    expect((await json(submit(p, c.input, 'exact'), 409)).code).toBe('SEMESTER_CIRCUIT_OPEN');
    await db.space.update({
      where: { id: archived.id },
      data: { settledPoints: { decrement: 1 } },
    });
    await json(submit(p, c.input, 'one-below'), 202);
    expect((await json(request(s.admin, '/semesters/' + s.semesterId))).exposurePoints).toBe(
      '7839999',
    );
    await invariant(db, s);
  });

  it('pending exit blocks new jobs and reruns, closes only after the last hold, and archives the unused balance once', async () => {
    const s = await school(db, 'EXIT', 1),
      p = s.students[0]!;
    const c = await space(db, s, 'COURSE', 1_000),
      other = await space(db, s, 'PROJECT', 40);
    await json(adjust(s.teacher, c.path, p, 'GRANT', 900));
    await json(adjust(s.teacher, c.path, p, 'FREEZE', 10));
    const a = await json(submit(p, c.input, 'A'), 202),
      b = await json(submit(p, c.input, 'B'), 202);
    expect(await json(request(p, c.path + '/exit', undefined, 'POST'))).toEqual({
      status: 'PENDING_EXIT',
    });
    await json(submit(p, c.input, 'new'), 403);
    await json(
      request(p, '/workflows/runs/' + a.runId + '/rerun', { spaceId: c.spaceId }, 'POST', {
        'idempotency-key': 'rerun',
      }),
      403,
    );
    expect(await json(submit(p, c.input, 'A'), 202)).toEqual(a);
    const archive = () => request(s.admin, c.path + '/archive', { reason: '学期结项' });
    expect((await json(archive(), 409)).code).toBe('SPACE_IN_FLIGHT');
    const membership = () =>
      db.spaceMember.findFirstOrThrow({
        where: { spaceId: c.spaceId, userId: p.userId },
        include: { wallet: true },
      });
    for (const [idx, item] of [a, b].entries()) {
      const first = (await nodes(item.runId))[0]!;
      await close({
        tenantId: s.tenantId,
        runId: item.runId,
        nodeId: first.id,
        evidence: 'CONFIRMED_FAILURE',
        traceId: 'exit',
      });
      expect((await membership()).status).toBe(idx === 0 ? 'PENDING_EXIT' : 'EXITED');
    }
    expect(await membership()).toMatchObject({
      adminFrozenPoints: 0n,
      taskFrozenPoints: 0n,
      wallet: { availablePoints: 0n },
    });
    expect((await getSpace(c.spaceId)).balance?.unallocatedPoints).toBe(1_000n);
    expect(await json(request(p, other.path + '/exit', undefined, 'POST'))).toEqual({
      status: 'EXITED',
    });
    const before = (await db.semesterBudget.findUniqueOrThrow({ where: { id: s.semesterId } }))
      .regularAvailPoints;
    await Promise.all([json(archive()), json(archive())]);
    await json(request(p, c.path), 403);
    await json(request(p, '/workflows/runs/' + a.runId), 403);
    expect(await json(request(p, '/spaces'))).toEqual([]);
    expect(await getSpace(c.spaceId)).toMatchObject({
      status: 'ARCHIVED',
      budgetPoints: 0n,
      balance: { unallocatedPoints: 0n },
    });
    expect(
      (await db.semesterBudget.findUniqueOrThrow({ where: { id: s.semesterId } }))
        .regularAvailPoints,
    ).toBe(before + 1_000n);
    expect(
      await db.walletLedgerEntry.count({
        where: { spaceId: c.spaceId, eventType: 'SPACE_ARCHIVED' },
      }),
    ).toBe(1);
    await invariant(db, s);
  });
});
const attempt = (p: Person, input: SubmitRun, key: string) => (tx: Tx) =>
  admitRun(tx, p, { kind: 'submit', input }, key, 'trace-' + key);
const counts = async (s: School) => {
  const where = { tenantId: s.tenantId };
  return {
    runs: await db.workflowRun.count({ where }),
    nodes: await db.nodeRun.count({ where }),
    outbox: await db.transactionalOutbox.count({ where: { ...where, status: 'PENDING' } }),
    freezes: await db.walletLedgerEntry.count({ where: { ...where, eventType: 'FROZEN' } }),
    held: (await db.space.aggregate({ where, _sum: { frozenPoints: true } }))._sum.frozenPoints,
  };
};
const getSpace = (id: string) =>
  db.space.findUniqueOrThrow({ where: { id }, include: { balance: true } });
const nodes = (runId: string) =>
  db.nodeRun.findMany({
    where: { workflowRunId: runId, isActiveAttempt: true },
    orderBy: { stepIndex: 'asc' },
  });
async function evidence(tenantId: string, runId: string, nodeRunId: string, quantity: number) {
  for (let i = 0; i < quantity; i++) {
    const key = [tenantId, runId, nodeRunId, 'output-' + i].join('/');
    const bytes = Buffer.from('verified-content-' + key);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    await storage.upload({ key, body: bytes, contentType: 'application/octet-stream' });
    expect(await storage.verifyObject(key)).toMatchObject({
      exists: true,
      readable: true,
      byteLength: bytes.length,
      sha256,
    });
    await db.assetObject.create({
      data: {
        tenantId,
        nodeRunId,
        objectKey: key,
        byteLength: bytes.length,
        sha256,
        contentType: 'application/octet-stream',
      },
    });
    if (i === 0)
      await db.nodeRun.update({
        where: { id: nodeRunId },
        data: {
          status: 'TRANSFERRING',
          plannedObjectKey: key,
          sourceSha256: sha256,
          sourceByteLength: bytes.length,
        },
      });
  }
}
const close = (input: FinalizeRequest) => db.$transaction((tx) => finalizeNode(tx, input));
const memberPath = (path: string, p: Person) => path + '/members/' + p.userId;
const adjust = (teacher: Person, path: string, p: Person, action: string, points: number) =>
  request(teacher, memberPath(path, p) + '/allowance', {
    action,
    points,
    reason: 'Teaching allowance',
  });

describe('WP-3 PostgreSQL admission and accounting', () => {
  it('T-Q1 · 20 distinct PG sessions race the last 500 project points', async () => {
    const s = await school(db, 'Q1', 20);
    const project = await space(db, s, 'PROJECT', 500);
    expect(await getSpace(project.spaceId)).toMatchObject({
      budgetPoints: 500n,
      frozenPoints: 0n,
      settledPoints: 0n,
    });
    expect(await counts(s)).toMatchObject({ freezes: 0, outbox: 0 });
    const { outcomes: result } = await race(
      db,
      s.students.map((p) => attempt(p, project.input, p.account)),
    );
    expect(result.filter((r) => r.ok)).toHaveLength(1);
    expect(result.filter((r) => !r.ok).map((r) => r.code)).toEqual(
      Array(19).fill('INSUFFICIENT_SPACE_FUNDS'),
    );
    const after = await getSpace(project.spaceId);
    expect(after.budgetPoints - after.settledPoints - after.frozenPoints).toBe(213n);
    expect(await counts(s)).toEqual({ runs: 1, nodes: 3, outbox: 1, freezes: 1, held: 287n });
    await invariant(db, s);
  }, 30_000);

  it('T-Q2 · simultaneous first use, cross-space full slots and zero-balance replay', async () => {
    const s = await school(db, 'Q2', 1);
    const p = s.students[0]!;
    const a = await space(db, s, 'COURSE', 287),
      b = await space(db, s, 'PROJECT', 287);
    await json(adjust(s.teacher, a.path, p, 'GRANT', 287));
    const { outcomes: first } = await race(
      db,
      [attempt(p, a.input, 'A'), attempt(p, a.input, 'A')],
      s.semesterId,
    );
    expect(first[0]).toMatchObject({
      ok: true,
      value: { frozenPoints: 287, availablePoints: '0' },
    });
    expect(first[1]).toEqual(first[0]);
    expect(await counts(s)).toEqual({ runs: 1, nodes: 3, outbox: 1, freezes: 1, held: 287n });
    await json(submit(p, b.input, 'B'), 202);
    expect(
      await db.userConcurrencyLock.findFirstOrThrow({ where: { userId: p.userId } }),
    ).toMatchObject({ inFlight: 2 });
    const before = await counts(s);
    const allEntries = () => db.walletLedgerEntry.count({ where: { tenantId: s.tenantId } });
    const allEvents = () => db.transactionalOutbox.count({ where: { tenantId: s.tenantId } });
    const beforeEntries = await allEntries();
    const [replay, newKey] = await Promise.all([
      json(submit(p, a.input, 'A'), 202),
      json(submit(p, b.input, 'C'), 409),
    ]);
    expect(first[0]).toEqual({ ok: true, value: replay });
    expect(newKey.code).toBe('CONCURRENCY_LIMIT');
    expect(before).toEqual({ runs: 2, nodes: 6, outbox: 2, freezes: 2, held: 574n });
    expect(await counts(s)).toEqual(before);
    expect(await allEntries()).toBe(beforeEntries);
    expect(await allEvents()).toBe(2);
    const entries = await db.walletLedgerEntry.findMany({
      where: { tenantId: s.tenantId, eventType: 'FROZEN' },
    });
    expect(entries.map((e) => e.deltaPoints)).toEqual([287, 287]);
    await invariant(db, s);
  }, 25_000);

  it('T-Q3 · locked school exposure admits precisely one of two independent 287-point submissions', async () => {
    const s = await school(db, 'Q3');
    const [pa, pb] = s.students as [Person, Person];
    const a = await space(db, s, 'PROJECT', 1_000, [pa]),
      b = await space(db, s, 'PROJECT', 1_000, [pb]);
    // Historical paid usage lives in a third space. Different target space/member locks cannot serialize this race.
    const gross = 7_839_600;
    await db.$transaction(async (tx) => {
      await tx.semesterBudget.update({
        where: { id: s.semesterId },
        data: { reserveAvailPoints: 0, regularAvailPoints: 158_400 },
      });
      await tx.space.create({
        data: {
          tenantId: s.tenantId,
          semesterId: s.semesterId,
          name: 'Historical spend',
          type: 'PROJECT',
          status: 'ARCHIVED',
          budgetPoints: gross,
          settledPoints: gross,
        },
      });
    });
    const status = () => json(request(s.admin, '/semesters/' + s.semesterId));
    expect(await status()).toMatchObject({ exposurePoints: '7839600', totalPoolPoints: '8000000' });
    const { outcomes: result } = await race(
      db,
      [attempt(pa, a.input, 'A'), attempt(pb, b.input, 'B')],
      s.semesterId,
    );
    expect(result.filter((r) => r.ok)).toHaveLength(1);
    expect(result.filter((r) => !r.ok)).toEqual([{ ok: false, code: 'SEMESTER_CIRCUIT_OPEN' }]);
    expect((await status()).exposurePoints).toBe('7839887');
    expect(await counts(s)).toEqual({ runs: 1, nodes: 3, outbox: 1, freezes: 1, held: 287n });
    await invariant(db, s);
  }, 25_000);

  it('T-Q4 · 40 course points include the 13-point pack once; either kind of hold blocks recovery', async () => {
    const s = await school(db, 'Q4', 1);
    const p = s.students[0]!;
    const c = await space(db, s, 'COURSE', 40),
      project = await space(db, s, 'PROJECT', 90);
    await json(adjust(s.teacher, c.path, p, 'GRANT', 13));
    const wallet = () =>
      db.memberWallet.findFirstOrThrow({ where: { spaceId: c.spaceId, userId: p.userId } });
    expect((await getSpace(c.spaceId)).balance?.unallocatedPoints).toBe(27n);
    expect((await wallet()).availablePoints).toBe(13n);
    expect(await json(request(s.teacher, c.path))).toMatchObject({
      unallocatedPoints: '27',
      budgetPoints: '40',
      members: [{ availablePoints: '13', studentNumber: p.account }],
    });
    expect((await json(request(s.admin, '/semesters/' + s.semesterId))).allocatedPoints).toBe(
      '130',
    );
    await json(adjust(s.teacher, c.path, p, 'FREEZE', 3));
    expect((await wallet()).availablePoints).toBe(10n);
    expect((await json(adjust(s.teacher, c.path, p, 'RECLAIM', 1), 409)).code).toBe('FUNDS_FROZEN');
    await invariant(db, s);
    await json(adjust(s.teacher, c.path, p, 'UNFREEZE', 3));
    const { runId } = await json(submit(p, { ...c.input, steps: [steps[0]!] }, 'image'), 202);
    expect((await getSpace(c.spaceId)).frozenPoints).toBe(13n);
    expect((await json(adjust(s.teacher, c.path, p, 'RECLAIM', 1), 409)).code).toBe('FUNDS_FROZEN');
    expect((await json(adjust(s.teacher, c.path, p, 'UNFREEZE', 13), 409)).code).toBe(
      'INSUFFICIENT_ADMIN_FREEZE',
    );
    await close({
      tenantId: s.tenantId,
      runId,
      nodeId: (await nodes(runId))[0]!.id,
      evidence: 'CONFIRMED_CANCEL',
      traceId: 'cancel',
    });
    await json(adjust(s.teacher, c.path, p, 'RECLAIM', 13));
    expect((await wallet()).availablePoints).toBe(0n);
    expect((await getSpace(c.spaceId)).balance?.unallocatedPoints).toBe(40n);
    expect(await getSpace(project.spaceId)).toMatchObject({
      budgetPoints: 90n,
      frozenPoints: 0n,
      settledPoints: 0n,
    });
    await invariant(db, s);
  });

  it('T-Q5 · full reversal replay and bounded, competing settlement/compensation with verified delivery', async () => {
    const s = await school(db, 'Q5', 1);
    const p = s.students[0]!;
    const c = await space(db, s, 'COURSE', 2_000);
    const grant = await json(adjust(s.teacher, c.path, p, 'GRANT', 300));
    const reverse = (key: string, amount: number) =>
      request(s.admin, '/ledger/' + grant.id + '/reversals', {
        operationKey: key,
        reason: 'Correction',
        points: amount,
      });
    const [first, replay] = await Promise.all([
      json(reverse('correct-once', 300)),
      json(reverse('correct-once', 300)),
    ]);
    expect(replay).toEqual(first);
    expect(await json(reverse('correct-once', 300))).toEqual(first);
    expect((await json(reverse('over', 1), 409)).code).toBe('REVERSAL_EXCEEDS_ORIGINAL');
    expect(await db.ledgerReversal.count({ where: { tenantId: s.tenantId } })).toBe(1);
    expect(
      await db.walletLedgerEntry.count({ where: { reversalOfEntryId: BigInt(grant.id) } }),
    ).toBe(1);
    expect((await getSpace(c.spaceId)).balance?.unallocatedPoints).toBe(2000n);
    await json(adjust(s.teacher, c.path, p, 'GRANT', 1_000));
    for (const verified of [true, false]) {
      const { runId } = await json(submit(p, c.input, 'race-' + verified), 202);
      const batch = await nodes(runId);
      for (const stage of batch.slice(0, 2)) {
        await evidence(s.tenantId, runId, stage.id, steps[stage.stepIndex]!.quantity);
        expect(
          await close({
            tenantId: s.tenantId,
            runId,
            nodeId: stage.id,
            evidence: 'VERIFIED_DELIVERY',
            traceId: 'pre',
          }),
        ).toEqual({ posted: 0, disposition: 'DELIVERED_PENDING_FINAL' });
      }
      const nodeId = batch[2]!.id;
      if (verified) await evidence(s.tenantId, runId, nodeId, 1);
      else await db.nodeRun.update({ where: { id: nodeId }, data: { status: 'UNKNOWN_TIMEOUT' } });
      expect(await db.workflowRun.findUniqueOrThrow({ where: { id: runId } })).toMatchObject({
        frozenPoints: 287,
        settledPoints: 0,
        accountingFinalized: false,
      });
      expect((await getSpace(c.spaceId)).frozenPoints).toBe(287n);
      const operations = (['VERIFIED_DELIVERY', 'CONFIRMED_FAILURE'] as const).map(
        (proof) => (tx: Tx) =>
          finalizeNode(tx, {
            tenantId: s.tenantId,
            runId,
            nodeId,
            evidence: proof,
            authoritative: true,
            traceId: 'q5-' + proof,
          }),
      );
      const { outcomes: result, ...metrics } = await race(db, operations, s.semesterId);
      const kind = verified ? 'SETTLED' : 'RELEASED';
      expect(result).toEqual(
        expect.arrayContaining([
          { ok: true, value: { posted: 1, disposition: kind } },
          { ok: true, value: { posted: 0, disposition: 'UNCHANGED' } },
        ]),
      );
      expect(result).toHaveLength(2);
      const entries = await db.walletLedgerEntry.findMany({
        where: { tenantId: s.tenantId, taskId: runId, eventType: { in: ['SETTLED', 'RELEASED'] } },
      });
      expect(entries).toEqual([expect.objectContaining({ eventType: kind, deltaPoints: 287 })]);
      expect(await getSpace(c.spaceId)).toMatchObject({ frozenPoints: 0n });
      expect(await db.workflowRun.findUniqueOrThrow({ where: { id: runId } })).toMatchObject({
        frozenPoints: 0,
        accountingFinalized: true,
        status: verified ? 'SUCCEEDED' : 'FAILED',
      });
      expect(
        (await db.spaceMember.findFirstOrThrow({ where: { spaceId: c.spaceId, userId: p.userId } }))
          .taskFrozenPoints,
      ).toBe(0n);
      console.info(
        'T-Q5 %s: %d PostgreSQL connections, %d attempts, %d retries, %d ms; terminal entries %d × %d',
        kind,
        metrics.connections,
        metrics.attempts,
        metrics.retries,
        metrics.elapsedMs,
        entries.length,
        entries[0]!.deltaPoints,
      );
      await invariant(db, s);
    }
  }, 30_000);
});
