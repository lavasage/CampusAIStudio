import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect, beforeAll, afterAll, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { LocalStorageAdapter } from '../src/adapters/storage/local.js';
import { createTestDatabase } from './database.js';
import { video, school, space, request, json, testPort } from './ledger-fixture.js';

let database: Awaited<ReturnType<typeof createTestDatabase>>,
  app: Awaited<ReturnType<typeof buildApp>>,
  dir: string,
  storage: LocalStorageAdapter;
beforeAll(async () => {
  database = await createTestDatabase('wp3');
  dir = await mkdtemp(join(tmpdir(), 'cas-showcase-'));
  storage = new LocalStorageAdapter({ root: dir });
  app = await buildApp({ db: database.db, storageAdapter: storage });
  await app.listen({ host: '127.0.0.1', port: testPort });
}, 120000);
afterAll(async () => {
  vi.unstubAllEnvs();
  await app?.close();
  await database?.dispose();
  if (dir) await rm(dir, { recursive: true, force: true });
}, 30000);

async function fixture() {
  const { db } = database;
  const s = await school(db, 'SHOW');
  const { tenantId, students } = s;
  const { spaceId, assignmentId } = await space(db, s, 'COURSE', 100, students, 'PER_STEP');
  const owner = { tenantId, spaceId, assignmentId, studentId: students[0]!.userId };
  async function deliver() {
    const { id: workflowRunId } = await db.workflowRun.create({
      data: {
        ...owner,
        idempotencyKey: randomUUID(),
        traceId: randomUUID(),
        intentSnapshot: { prompt: 'private' },
        billingUnit: 'PER_STEP',
        status: 'SUCCEEDED',
        accountingFinalized: true,
      },
    });
    const { id: nodeRunId } = await db.nodeRun.create({
      data: {
        tenantId,
        workflowRunId,
        stepIndex: 0,
        modelId: video,
        status: 'SUCCEEDED',
        accountingFinalized: true,
      },
    });
    const objectKey = tenantId + '/' + nodeRunId,
      body = Buffer.from('sample-video'),
      contentType = 'video/webm';
    await storage.upload({ key: objectKey, body, contentType });
    const { id: assetId } = await db.assetObject.create({
      data: {
        tenantId,
        nodeRunId,
        objectKey,
        byteLength: body.length,
        contentType,
        sha256: createHash('sha256').update(body).digest('hex'),
      },
    });
    return { workflowRunId, assetId };
  }
  const { workflowRunId, assetId } = await deliver();
  const { id: submissionId } = await db.submission.create({ data: { ...owner, workflowRunId } });
  const denied = [students[0]!, await s.person('ta', 'TA'), await s.person('other', 'TEACHER')];
  return { s, denied, assignmentId, submissionId, assetId, draft: await deliver() };
}
const get = (url: string, range?: string) =>
  fetch('http://127.0.0.1:' + testPort + url, { headers: range ? { range } : {} });
it('publishes only bound deliveries, enforces owner and tenant, streams ranges and audits withdrawals', async () => {
  const { s, denied, assignmentId, submissionId, assetId, draft } = await fixture();
  vi.stubEnv('CAS_TENANT_CODE', 'SHOW');
  const list = '/api/v1/public/showcase',
    root = '/showcase',
    remove = root + '/' + submissionId;
  expect(await json(get(list))).toEqual([]);
  const candidates = await json(request(s.admin, root + '/candidates'));
  expect(candidates).toMatchObject([{ id: submissionId, assetId, status: 'PENDING' }]);
  expect((await request(s.teacher, root + '/candidates')).status).toBe(403);
  expect(
    (await request(s.admin, root + '/candidates/' + submissionId + '/' + draft.assetId)).status,
  ).toBe(404);
  expect((await get('/api/v1/showcase/published')).status).toBe(401);
  expect((await get(list + '/' + draft.assetId + '/media')).status).toBe(404);
  expect((await request(s.teacher, root, { submissionId, assetId: draft.assetId })).status).toBe(
    404,
  );
  for (const [actor, displayName] of [
    [s.teacher, '林小舟'],
    [s.admin, 'Robin Woods'],
  ] as const) {
    await database.db.user.update({ where: { id: s.students[0]!.userId }, data: { displayName } });
    await database.db.assignment.update({
      where: { id: assignmentId },
      data: { title: displayName + ' · Study' },
    });
    await json(request(actor, root, { submissionId, assetId }));
    for (const person of denied) {
      expect((await request(person, root, { submissionId, assetId })).status).toBe(403);
      expect((await request(person, remove, undefined, 'DELETE')).status).toBe(403);
    }
    expect(await json(request(actor, root + '/published'))).toEqual([submissionId]);
    const [work] = await json(get(list));
    expect(Object.keys(work).sort()).toEqual([
      'authorName',
      'id',
      'mediaType',
      'mediaUrl',
      'posterUrl',
      'submissionId',
      'title',
      'year',
    ]);
    expect(work.authorName).toBe('匿名');
    expect(JSON.stringify(work)).not.toContain(displayName);
    await database.db.showcaseWork.update({
      where: { id: work.id },
      data: { authorName: displayName, title: displayName + ' · Legacy' },
    });
    const legacy = await json(get(list));
    expect(legacy[0]).toMatchObject({ authorName: '匿名', title: '作品' });
    expect(JSON.stringify(legacy)).not.toContain(displayName);
    expect(await (await get(work.mediaUrl)).text()).toBe('sample-video');
    const part = await get(work.mediaUrl, 'bytes=1-3');
    expect(part.status).toBe(206);
    expect(await part.text()).toBe('amp');
    expect((await get(work.mediaUrl, 'bytes=99-')).status).toBe(416);
    vi.stubEnv('CAS_TENANT_CODE', 'OTHER');
    expect((await get(work.mediaUrl)).status).toBe(404);
    vi.stubEnv('CAS_TENANT_CODE', 'SHOW');
    await json(request(actor, remove, undefined, 'DELETE'));
    expect((await get(work.mediaUrl)).status).toBe(404);
  }
  expect(
    await database.db.auditLog.count({
      where: { action: { startsWith: 'SHOWCASE_' }, resourceId: submissionId },
    }),
  ).toBe(4);
  for (const authorCredit of ['S1000', '139 1234 5678', 'a@b.cn', 'x'.repeat(33)]) {
    expect((await request(s.teacher, root, { submissionId, assetId, authorCredit })).status).toBe(
      400,
    );
  }
  await json(request(s.teacher, root, { submissionId, assetId, authorCredit: '  星河工作室  ' }));
  expect((await json(get(list)))[0].authorName).toBe('星河工作室');
  await json(request(s.admin, root, { submissionId, assetId }));
  const [again] = await json(get(list));
  expect(again.authorName).toBe('匿名');
  await json(request(s.admin, remove, undefined, 'DELETE'));
  expect((await get(again.mediaUrl)).status).toBe(404);
}, 30000);
