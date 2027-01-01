import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { MockAiProviderAdapter } from '../src/adapters/ai-gateway/mock.js';
import { LocalStorageAdapter } from '../src/adapters/storage/local.js';
import { retentionDates } from '../src/modules/auth-edu/media.js';
import { createTestDatabase } from './database.js';
import {
  image,
  video,
  school,
  space,
  json,
  request,
  testPort,
  type Person,
} from './ledger-fixture.js';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let app: Awaited<ReturnType<typeof buildApp>>;
let directory: string, storage: LocalStorageAdapter;
beforeAll(async () => {
  database = await createTestDatabase('wp3');
  directory = await mkdtemp(join(tmpdir(), 'r1-media-'));
  storage = new LocalStorageAdapter({ root: directory });
  app = await buildApp({ db: database.db, storageAdapter: storage });
  await app.listen({ host: '127.0.0.1', port: testPort });
}, 120000);
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(async () => {
  await app?.close();
  await database?.dispose();
  if (directory) await rm(directory, { recursive: true, force: true });
}, 30000);

it.each([
  ['2023-11-29T16:01:02.345Z', '2024-02-28T16:01:02.345Z'],
  ['2024-11-30T15:59:59.999Z', '2025-02-28T15:59:59.999Z'],
  ['2024-11-30T16:00:00.000Z', '2025-02-28T16:00:00.000Z'],
  ['2025-01-31T10:11:12.345Z', '2025-04-30T10:11:12.345Z'],
  ['2025-12-30T16:00:00.000Z', '2026-03-30T16:00:00.000Z'],
])('clamps three calendar months in Beijing from %s', (createdAt, retainUntil) => {
  const date = new Date(createdAt);
  expect(retentionDates(date)).toEqual({ createdAt, retainUntil });
  expect(date.toISOString()).toBe(createdAt);
});

const audio = 'doubao-tts-mureka';
// No vendor access. Use the local PNG and WebM mock, and a silent 8 kHz mono PCM WAV.
async function sample(category: 'image' | 'video') {
  const provider = new MockAiProviderAdapter();
  const { upstreamTaskId } = await provider.submit({
    tenantId: 'media',
    spaceId: 'studio',
    taskId: 'sample',
    idempotencyKey: category,
    category,
    modelId: category === 'image' ? image : video,
    prompt: 'Synthetic sample',
  });
  await provider.pollTask(upstreamTaskId);
  const { artifactUrls } = await provider.pollTask(upstreamTaskId);
  return Buffer.from(artifactUrls![0]!.split(',')[1]!.split('#')[0]!, 'base64');
}
function silence() {
  const wav = Buffer.alloc(44 + 1600);
  wav.write('RIFF');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  return wav;
}

const dates = { createdAt: '2023-11-29T16:01:02.345Z', retainUntil: '2024-02-28T16:01:02.345Z' };
async function studio(code: string, type: 'PROJECT' | 'COURSE' = 'PROJECT') {
  const { db } = database;
  const s = await school(db, code, 3);
  const { tenantId, students } = s;
  const author = students[0]!,
    peer = students[1]!,
    other = students[2]!;
  const { spaceId, assignmentId, path } = await space(db, s, type, 100, students, 'PER_STEP');
  await db.assignment.update({
    where: { id: assignmentId },
    data: { manualSubmission: true, allowedModelIds: [image, video, audio] },
  });
  const owner = { tenantId, spaceId, assignmentId, studentId: author.userId };
  async function deliver(modelId: string, contentType: string, body: Buffer) {
    const { id: workflowRunId } = await db.workflowRun.create({
      data: {
        ...owner,
        idempotencyKey: randomUUID(),
        traceId: randomUUID(),
        intentSnapshot: { prompt: 'Private studio draft' },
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
        modelId,
        status: 'SUCCEEDED',
        accountingFinalized: true,
      },
    });
    const objectKey = tenantId + '/' + nodeRunId;
    await storage.upload({ key: objectKey, body, contentType });
    const { id } = await db.assetObject.create({
      data: {
        tenantId,
        nodeRunId,
        objectKey,
        contentType,
        byteLength: body.length,
        sha256: createHash('sha256').update(body).digest('hex'),
        createdAt: new Date(dates.createdAt),
      },
    });
    const url = '/assets/' + id;
    const read = (actor: Person, preview = false) =>
      request(actor, url + '/content' + (preview ? '?preview=1' : ''));
    const share = (actor: Person, scope: string, status = 200) =>
      json(request(actor, url + '/share', { scope }), status);
    return { id, contentType, body, read, share, workflowRunId, nodeRunId };
  }
  const list = (actor: Person, status = 200) =>
    json(request(actor, path + '/shared-assets'), status);
  const exit = async (actor: Person) =>
    expect(await json(request(actor, path + '/exit', undefined, 'POST'))).toEqual({
      status: 'EXITED',
    });
  return { s, author, peer, other, path, owner, deliver, list, exit };
}

it('records the UTC delivery instant in a non-UTC database session without changing historical originals', async () => {
  const { deliver } = await studio('MEDIA-CLOCK');
  const prior = await deliver(image, 'image/png', await sample('image'));
  await database.db.$transaction(async (tx) => {
    await tx.$executeRaw`SET LOCAL TIME ZONE 'Asia/Tokyo'`;
    const [stamp] = await tx.$queryRaw<{ createdAt: Date; expected: Date }[]>`
      INSERT INTO "AssetObject" ("id","tenantId","nodeRunId","objectKey","byteLength","sha256","contentType")
        SELECT ${randomUUID()},"tenantId","nodeRunId",${randomUUID()},"byteLength","sha256","contentType"
        FROM "AssetObject" WHERE id=${prior.id}
        RETURNING "createdAt", timezone('UTC', now())::timestamp(3) AS expected`;
    expect(stamp?.createdAt.toISOString()).toBe(stamp!.expected.toISOString());
    const legacy = await tx.assetObject.findUniqueOrThrow({ where: { id: prior.id } });
    expect(legacy.createdAt.toISOString()).toBe(dates.createdAt);
  });
}, 30000);

it('streams the three original formats only to current project members, retaining authorship and dates after exit', async () => {
  const { db } = database;
  const { s, author, peer, other, path, owner, deliver, list, exit } = await studio('MEDIA-A');
  const outsiders = await school(db, 'MEDIA-B');
  const ops = await s.person('operator', 'PLATFORM_OPS');
  const outsider = await s.person('second-project', 'STUDENT');
  await space(db, s, 'PROJECT', 100, [outsider]);
  const items = [
    await deliver(image, 'image/png', await sample('image')),
    await deliver(audio, 'audio/wav', silence()),
    await deliver(video, 'video/webm', await sample('video')),
  ];
  const opened = vi.spyOn(storage, 'openDownload'),
    buffered = vi.spyOn(storage, 'download');
  expect(await list(peer)).toEqual([]);
  const denied = [
    outsiders.students[0]!,
    outsider,
    s.admin,
    s.teacher,
    ops,
    await s.person('assistant', 'TA'),
  ];
  for (const actor of denied) await list(actor, 403);
  for (const item of items) {
    await db.opsTicket.create({
      data: {
        tenantId: s.tenantId,
        operatorId: ops.userId,
        targetTaskId: item.workflowRunId,
        reason: 'Synthetic test',
      },
    });
    await json(item.read(peer), 403);
    await item.share(peer, 'PROJECT', 403);
    await item.share(author, 'PROJECT');
    for (const actor of denied) await json(item.read(actor, true), 403);
  }
  expect(opened).not.toHaveBeenCalled();
  const expected = items.map(({ id, body, contentType }) => ({
    id,
    contentType,
    byteLength: String(body.length),
    author: author.displayName,
    title: 'Studio',
    scope: 'PROJECT',
    ...dates,
  }));
  expect(await list(peer)).toEqual(expected);
  expect(await json(request(peer, path + '/runs'))).toEqual([]);
  const runs = await json(request(author, path + '/runs'));
  expect(runs).toHaveLength(3);
  for (const run of runs) expect(run.nodes[0].assets[0]).toMatchObject(dates);
  await Promise.all(
    items.map(async (item) => {
      for (const preview of [false, true]) {
        const response = await item.read(peer, preview);
        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toBe(
          preview ? item.contentType : 'application/octet-stream',
        );
        expect(response.headers.get('content-length')).toBe(String(item.body.length));
        expect(response.headers.get('content-disposition')).toBe(preview ? 'inline' : 'attachment');
        expect(response.headers.get('x-content-type-options')).toBe('nosniff');
        expect(Buffer.from(await response.arrayBuffer())).toEqual(item.body);
      }
    }),
  );
  expect(opened).toHaveBeenCalledTimes(6);
  expect(buffered).not.toHaveBeenCalled();
  await exit(peer);
  await list(peer, 403);
  for (const item of items) await json(item.read(peer), 403);
  expect(opened).toHaveBeenCalledTimes(6);
  await db.submission.create({ data: { ...owner, workflowRunId: items[0]!.workflowRunId } });
  expect(Buffer.from(await (await items[0]!.read(s.teacher)).arrayBuffer())).toEqual(
    items[0]!.body,
  );
  await exit(author);
  expect(await list(other)).toEqual(expected);
  for (const item of items) {
    await json(item.read(author), 403);
    await item.share(author, 'PRIVATE', 403);
    expect(Buffer.from(await (await item.read(other)).arrayBuffer())).toEqual(item.body);
  }
}, 30000);

it.each(['COURSE', 'PROJECT'] as const)(
  'checks current %s membership against the original group and supports revocation',
  async (type) => {
    const { s, author, peer, other, path, deliver, list, exit } = await studio(
      'MEDIA-' + type,
      type,
    );
    const move = (actor: Person, groupName: string) =>
      json(request(s.teacher, path + '/groups', { userId: actor.userId, groupName }));
    const item = await deliver(image, 'image/png', await sample('image'));
    if (type === 'COURSE') await item.share(author, 'PROJECT', 403);
    await item.share(author, 'GROUP', 409);
    await move(author, 'Alpha');
    await move(peer, 'Alpha');
    await move(other, 'Beta');
    await item.share(author, 'GROUP');
    expect(await list(other)).toEqual([]);
    await json(item.read(other), 403);
    expect(await list(peer)).toMatchObject([{ id: item.id, scope: 'GROUP' }]);
    await move(peer, 'Beta');
    await json(item.read(peer), 403);
    expect(await list(peer)).toEqual([]);
    await move(peer, 'Alpha');
    await item.share(author, 'PRIVATE');
    expect(await list(peer)).toEqual([]);
    await json(item.read(peer, true), 403);
    await item.share(author, 'GROUP');
    await exit(author);
    expect(await list(peer)).toMatchObject([{ id: item.id, author: author.displayName }]);
    expect(Buffer.from(await (await item.read(peer)).arrayBuffer())).toEqual(item.body);
    await json(item.read(other), 403);
  },
);

it('rejects legacy invalid grants, unverified types and incomplete delivery on listing, sharing and direct access', async () => {
  const { db } = database;
  const { author, peer, owner, deliver, list } = await studio('MEDIA-D');
  const item = await deliver(image, 'image/png', await sample('image'));
  const asset = { id: item.id },
    node = { id: item.nodeRunId },
    run = { id: item.workflowRunId };
  const opened = vi.spyOn(storage, 'openDownload');
  await item.share(author, 'PROJECT');
  const blocked = async () => {
    expect(await list(peer)).toEqual([]);
    await json(item.read(peer), 403);
    await item.share(author, 'PROJECT', 403);
  };
  for (const contentType of [
    'application/octet-stream',
    'text/html',
    'image/svg+xml',
    'video/mp4',
    'audio/ogg',
  ]) {
    await db.assetObject.update({ where: asset, data: { contentType } });
    await blocked();
  }
  await item.share(author, 'PRIVATE');
  await db.assetObject.update({
    where: asset,
    data: { contentType: 'image/png', sharedScope: 'PROJECT', aigcMarked: false },
  });
  await blocked();
  await db.assetObject.update({
    where: asset,
    data: { aigcMarked: true, objectKey: 'other-tenant/fake' },
  });
  await blocked();
  await db.assetObject.update({
    where: asset,
    data: { objectKey: owner.tenantId + '/' + item.nodeRunId },
  });
  for (const modelId of ['unknown', 'none', video]) {
    await db.nodeRun.update({ where: node, data: { modelId } });
    await blocked();
  }
  await db.nodeRun.update({ where: node, data: { modelId: image, isActiveAttempt: false } });
  await blocked();
  await db.nodeRun.update({
    where: node,
    data: { isActiveAttempt: true, accountingFinalized: false },
  });
  await blocked();
  await db.nodeRun.update({ where: node, data: { accountingFinalized: true, status: 'FAILED' } });
  await blocked();
  await db.nodeRun.update({ where: node, data: { status: 'SUCCEEDED' } });
  await db.workflowRun.update({ where: run, data: { accountingFinalized: false } });
  await blocked();
  await db.workflowRun.update({
    where: run,
    data: { accountingFinalized: true, status: 'FAILED' },
  });
  await blocked();
  await db.workflowRun.update({ where: run, data: { status: 'PARTIAL_SUCCEEDED' } });
  expect(await list(peer)).toMatchObject([{ id: item.id }]);
  await db.workflowRun.update({ where: run, data: { billingUnit: 'WHOLE_ORDER' } });
  await blocked();
  await db.workflowRun.update({ where: run, data: { status: 'SUCCEEDED' } });
  expect(await list(peer)).toMatchObject([{ id: item.id }]);
  await db.nodeRun.create({
    data: {
      tenantId: owner.tenantId,
      workflowRunId: run.id,
      modelId: video,
      stepIndex: 1,
      status: 'SUCCEEDED',
      accountingFinalized: true,
    },
  });
  await blocked();
  expect(opened).not.toHaveBeenCalled();
}, 30000);
