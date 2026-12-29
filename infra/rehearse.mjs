// Non-destructive local rehearsal. Each invocation owns a fresh database pair and object roots.
import assert from 'node:assert/strict';
import { createHash, randomUUID, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createReadStream, constants } from 'node:fs';
import {
  copyFile,
  mkdir,
  readdir,
  lstat,
  writeFile,
  statfs,
  realpath,
  readFile,
} from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { cpus, totalmem } from 'node:os';
import process from 'node:process';
import { URL } from 'node:url';
const { fetch, AbortSignal, console, setInterval, clearInterval, encodeURIComponent } = globalThis;
const root = fileURLToPath(new URL('../', import.meta.url));
const env = process.env;
const requireApi = createRequire(new URL('../apps/api/package.json', import.meta.url));
const { PrismaClient } = requireApi('@prisma/client');
const output = (msg) => console.log(JSON.stringify(msg));
const elapsed = (start) => Math.round(performance.now() - start);
const sha = () => createHash('sha256');
async function digest(stream) {
  const h = sha();
  let bytes = 0;
  for await (const chunk of stream) {
    h.update(chunk);
    bytes += chunk.length;
  }
  return { bytes, digest: h.digest('hex') };
}
const fileDigest = (file) => digest(createReadStream(file));
const startTime = performance.now();
const tag = randomBytes(6).toString('hex');
assert(
  env.NODE_ENV === 'test' && env.AI_GATEWAY_PROVIDER === 'mock' && env.STORAGE_PROVIDER === 'local',
  'Only isolated mock/local tests are allowed',
);
assert.equal(env.PGHOST, '127.0.0.1');
assert.equal(env.PGPORT, '48170');
assert.equal(env.REDIS_URL, 'redis://127.0.0.1:48171/0');
assert.equal(env.PGUSER, 'casr1');
assert.match(env.PGDATABASE, /^cas_(lead|qa)$/);
assert.equal(env.PGSERVICE, undefined);
assert.equal(env.PGHOSTADDR, undefined);
assert(isAbsolute(env.CAS_REHEARSAL_ROOT));
const work = join(await realpath(env.CAS_REHEARSAL_ROOT), 'rehearsal-' + tag);
await mkdir(work, { mode: 0o700 });
const original = 'cas_drill_' + tag,
  restored = 'cas_restore_' + tag;
const port = env.PGDATABASE === 'cas_lead' ? 48157 : 48117;
const uri = (name) =>
  'postgresql://casr1:' +
  encodeURIComponent(env.PGPASSWORD) +
  '@127.0.0.1:48170/' +
  name +
  '?schema=public';
const objRoot = (name) => join(work, name + '-objects');
env.API_PORT = String(port);
env.WORKER_QUEUE_PREFIX = 'cas-drill-' + tag;
env.CAS_DOWNLOAD_CONCURRENCY = '8';
env.CAS_DOWNLOAD_MAX_BYTES = String(40 * 1024 ** 2);
env.CAS_DOWNLOAD_BYTES_PER_MINUTE = String(2048 * 1024 ** 2);
env.STORAGE_LOCAL_DIR = objRoot(original);
env.DATABASE_URL = uri(original);
env.PGTZ = 'UTC';
function run(binary, args, options = {}) {
  const child = spawnSync(binary, args, {
    encoding: 'utf8',
    timeout: 120000,
    cwd: root,
    ...options,
  });
  if (child.error || child.status !== 0)
    throw new Error(
      binary +
        ' failed ' +
        child.status +
        ' ' +
        String(child.stderr || child.error?.code || '')
          .replaceAll(env.PGPASSWORD, '***')
          .slice(0, 350),
    );
  return child.stdout.trim();
}
const version = run('git', ['rev-parse', 'HEAD']);
assert(!run('git', ['status', '--porcelain']), 'Use a clean version');
output({
  version,
  work,
  original,
  restored,
  provider: 'mock',
  storage: 'local',
  postgres: run('psql', ['--version']),
  node: process.version,
  logicalCores: cpus().length,
  cpu: cpus()[0].model,
  totalMemory: totalmem(),
  downloadSlots: 8,
});
function initialize(name) {
  assert([original, restored].includes(name));
  run('createdb', ['--maintenance-db=postgres', '--template=template0', name]);
}
function migrate(name, action) {
  const result = run(
    process.execPath,
    [requireApi.resolve('prisma/build/index.js'), 'migrate', action],
    { cwd: join(root, 'apps/api'), env: { ...env, DATABASE_URL: uri(name) } },
  );
  output({ action, name, summary: result.split('\n').slice(-2) });
}
initialize(original);
migrate(original, 'deploy');
migrate(original, 'status');
const { buildApp } = await import('../apps/api/dist/app.js');
const { hashPassword } = await import('../apps/api/dist/modules/auth-edu/password.js');
const { LocalStorageAdapter } = await import('../apps/api/dist/adapters/storage/index.js');
const { startWorker } = await import('../apps/worker/dist/runtime.js');
const origin = 'http://127.0.0.1:' + port;
const password = randomBytes(24).toString('hex');
let app, db, stop;
async function open(name) {
  env.STORAGE_LOCAL_DIR = objRoot(name);
  env.DATABASE_URL = uri(name);
  db = new PrismaClient({ datasourceUrl: env.DATABASE_URL });
  app = await buildApp({ db });
  await app.listen({ host: '127.0.0.1', port });
  const health = await (await fetch(origin + '/health')).json();
  assert(
    health.status === 'ok' &&
      health.service === 'campus-ai-api' &&
      health.aiGatewayProvider === 'mock' &&
      health.storageProvider === 'local',
  );
  output({ name, health });
}
async function close() {
  if (stop) {
    await stop();
    stop = null;
  }
  if (app) {
    await app.close();
    app = null;
  }
  if (db) {
    await db.$disconnect();
    db = null;
  }
}
async function request(cookie, path, body, expected = 200, extra = {}) {
  const res = await fetch(origin + '/api/v1' + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
      ...extra,
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  if (res.status !== expected)
    throw new Error(
      path +
        ' HTTP ' +
        res.status +
        ' expected ' +
        expected +
        ' ' +
        (await res.json().catch(() => null))?.code,
    );
  return res;
}
async function login(account) {
  const res = await request('', (account === 'OPS01' ? '/ops' : '') + '/auth/login', {
    account,
    password,
  });
  const { user } = await res.json();
  assert.equal(user.account, account);
  return res.headers.get('set-cookie').split(';')[0];
}
const api = async (...args) => (await request(...args)).json();
const content = (id) => '/assets/' + id + '/content';
async function sample(file, student, n, rounds) {
  const times = [];
  let peak = process.memoryUsage.rss();
  const initial = peak;
  const interval = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage.rss());
  }, 5);
  const start = performance.now(),
    cpu = process.cpuUsage();
  let successes = 0;
  let bytes = 0;
  try {
    for (let batch = 0; batch < rounds; batch++) {
      await Promise.all(
        Array.from({ length: n }, async () => {
          const t = performance.now();
          const res = await request(student, content(file.id));
          const data = await digest(res.body);
          assert.equal(data.bytes, Number(file.byteLength));
          assert.equal(data.digest, file.sha256);
          times.push(elapsed(t));
          bytes += data.bytes;
          successes++;
        }),
      );
    }
  } finally {
    clearInterval(interval);
  }
  const ms = elapsed(start),
    burn = process.cpuUsage(cpu);
  times.sort((a, b) => a - b);
  output({
    sample: 'localhost-http-sha256',
    concurrency: n,
    fileBytes: Number(file.byteLength),
    requests: n * rounds,
    errors: n * rounds - successes,
    ms,
    p50: times[Math.ceil(times.length * 0.5) - 1],
    p95: times[Math.ceil(times.length * 0.95) - 1],
    max: times.at(-1),
    bodyBytes: bytes,
    mbps: +((bytes * 8) / ms / 1000).toFixed(2),
    rssBefore: initial,
    peakRss: peak,
    processCpuMs: (burn.user + burn.system) / 1000,
    oneCorePct: +((burn.user + burn.system) / 10 / ms).toFixed(1),
  });
}
// No database values, tokens or provider payloads are printed. Compare all business tables at rest.
function fingerprint(name) {
  const sql = (stmt) =>
    run('psql', ['-X', '-Atq', '-v', 'ON_ERROR_STOP=1', '-d', name, '-c', stmt]);
  const tables = sql(
    "SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename<>'_prisma_migrations' ORDER BY 1",
  ).split(/\r?\n/);
  assert(tables.length > 15 && tables.every((t) => /^[a-zA-Z0-9_]+$/.test(t)));
  const stmt = tables
    .map(
      (t) =>
        "SELECT '" +
        t +
        "',count(*),encode(sha256(convert_to(COALESCE(string_agg(to_jsonb(x)::text, E'\\n' ORDER BY to_jsonb(x)::text COLLATE \"C\"),''),'UTF8')),'hex') FROM public.\"" +
        t +
        '" x',
    )
    .join(' UNION ALL ');
  const out = sql(stmt + ' ORDER BY 1');
  return {
    tables: tables.length,
    rows: Object.fromEntries(out.split(/\r?\n/).map((row) => row.split('|').slice(0, 2))),
    hash: sha().update(out).digest('hex'),
  };
}
async function tree(dir, destination) {
  const info = await lstat(dir);
  assert(info.isDirectory() && !info.isSymbolicLink());
  if (destination) await mkdir(destination, { mode: 0o700 });
  const entries = {};
  for (const item of (await readdir(dir)).sort()) {
    const src = join(dir, item),
      dst = destination && join(destination, item);
    const stat = await lstat(src);
    assert(!stat.isSymbolicLink());
    if (stat.isDirectory()) entries[item] = await tree(src, dst);
    else {
      assert(stat.isFile());
      entries[item] = await fileDigest(src);
      if (dst) {
        await copyFile(src, dst, constants.COPYFILE_EXCL);
        assert.deepEqual(await fileDigest(dst), entries[item]);
      }
    }
  }
  return entries;
}
async function rehearsal() {
  const backup = join(work, 'backup');
  await mkdir(backup, { mode: 0o700 });
  const dump = join(backup, 'database.dump'),
    files = join(backup, 'objects');
  const started = performance.now();
  const dbBefore = fingerprint(original);
  run('pg_dump', ['-Fc', '--no-owner', '--no-privileges', '-f', dump, original]);
  const dumpInfo = await fileDigest(dump);
  const manifest = { version, dbBefore, dumpInfo, objects: await tree(objRoot(original), files) };
  assert.deepEqual(dbBefore, fingerprint(original));
  assert.deepEqual(manifest.objects, await tree(objRoot(original)));
  const manifestPath = join(backup, 'manifest.json');
  await writeFile(manifestPath, JSON.stringify(manifest), { flag: 'wx', mode: 0o600 });
  output({
    backupMs: elapsed(started),
    manifest: await fileDigest(manifestPath),
    dumpInfo,
    dbBefore,
  });
  const read = JSON.parse(await readFile(manifestPath, 'utf8')),
    begin = performance.now();
  assert.deepEqual(read, manifest);
  assert.deepEqual(await fileDigest(dump), read.dumpInfo);
  assert.deepEqual(await tree(files), read.objects);
  initialize(restored);
  run('pg_restore', [
    '--exit-on-error',
    '--single-transaction',
    '--no-owner',
    '--no-privileges',
    '-d',
    restored,
    dump,
  ]);
  assert.deepEqual(await tree(files, objRoot(restored)), read.objects);
  assert.deepEqual(await tree(objRoot(restored)), read.objects);
  const after = fingerprint(restored);
  assert.deepEqual(after, dbBefore);
  const restoreMs = elapsed(begin);
  migrate(restored, 'status');
  output({
    restoreMs,
    withMigrationCheckMs: elapsed(begin),
    hashAfter: after.hash,
    integrity: 'database-and-object-tree-match',
  });
}
async function waitFor(runId, condition, seconds = 70) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    const row = await db.workflowRun.findUniqueOrThrow({
      where: { id: runId },
      include: { nodes: { include: { assets: true } } },
    });
    if (condition(row)) return row;
    await delay(80);
  }
  throw new Error('Workflow wait expired');
}
async function exercise() {
  Object.assign(env, {
    CAS_TENANT_CODE: 'R1',
    CAS_VERIFICATION_MODE: 'mock',
    CAS_DEMO_ACCOUNTS: '1',
    CAS_TEST_INBOX: '1',
    CAS_VERIFICATION_SECRET: randomBytes(48).toString('hex'),
  });
  const seed = new PrismaClient({ datasourceUrl: uri(original) });
  const { id: tenantId } = await seed.tenant.create({ data: { code: 'R1', name: 'R1' } });
  await seed.$disconnect();
  await open(original);
  const ready = await (await fetch(origin + '/ready')).json();
  assert.equal(ready.ready, true);
  const users = {
    ADM: 'SCHOOL_ADMIN',
    T01: 'TEACHER',
    TA01: 'TA',
    S2401: 'STUDENT',
    S2402: 'STUDENT',
    OPS01: 'PLATFORM_OPS',
  };
  for (const [account, role] of Object.entries(users))
    await db.user.create({
      data: {
        tenantId,
        account,
        role,
        displayName: account,
        passwordHash: await hashPassword(password),
      },
    });
  const [admin, teacher, ta, student, other, ops] = await Promise.all(
    Object.keys(users).map(login),
  );
  const me = (await api(student, '/auth/me')).user;
  await db.identityClaim.create({
    data: {
      tenantId,
      userId: me.userId,
      studentNumber: me.account,
      name: me.displayName,
      status: 'VERIFIED',
      reason: 'ISOLATED_FIXTURE',
    },
  });
  const peer = (await api(other, '/auth/me')).user;
  await db.identityClaim.create({
    data: {
      tenantId,
      userId: peer.userId,
      studentNumber: peer.account,
      name: peer.displayName,
      status: 'VERIFIED',
      reason: 'ISOLATED_FIXTURE',
    },
  });
  const { id: semesterId } = await api(admin, '/semesters', {
    termCode: 'R1',
    regularPoints: 9000,
    reservePoints: 1000,
  });
  const { id: spaceId } = await api(teacher, '/spaces', {
    semesterId,
    type: 'COURSE',
    name: 'Studio',
  });
  const path = '/spaces/' + spaceId;
  await api(teacher, path + '/roster/import', { csv: 'S2401,S2401\nS2402,S2402' });
  const { takeTestCode } = await import('../apps/api/dist/modules/auth-edu/verification.js');
  const contact = 'r1-' + tag + '@campus.test';
  await api('', '/auth/challenges', { contact, purpose: 'REGISTER' });
  const registered = await request('', '/auth/register', {
    contact,
    password,
    confirmPassword: password,
    code: takeTestCode(contact, 'REGISTER'),
  });
  const personal = registered.headers.get('set-cookie').split(';')[0];
  await api(personal, '/student/identity', { studentNumber: 'U701', name: 'Rin' });
  await request(personal, path, undefined, 403);
  await api(teacher, path + '/roster/import', { csv: 'U701,Rin' });
  const [claim] = await api(teacher, '/identity-claims');
  await api(teacher, '/identity-claims/' + claim.id + '/decide', {
    approve: true,
    reason: 'Verified synthetic enrollment',
  });
  assert.equal((await api(personal, path)).myAvailablePoints, '0');
  const assign = (member, groupName) =>
    api(teacher, path + '/groups', { userId: member.userId, groupName });
  for (const user of [me, peer]) await assign(user, 'Alpha');
  await api(teacher, path + '/assistants', { account: 'TA01' });
  assert.equal((await api(ta, path + '/roster')).length, 3);
  await api(admin, path + '/allocations', { points: 1200, reason: 'R1' });
  await api(teacher, path + '/members/' + me.userId + '/allowance', {
    action: 'GRANT',
    points: 600,
    reason: 'R1',
  });
  const { id: assignmentId } = await api(teacher, path + '/assignments', {
    title: '=Studio',
    manualSubmission: true,
    groupWork: true,
    isClassroomMode: true,
    allowedModelIds: ['seedream-5.5'],
    billingUnit: 'PER_STEP',
  });
  const payload = {
    spaceId,
    assignmentId,
    prompt: 'Synthetic R1 test',
    steps: [{ modelId: 'seedream-5.5', quantity: 1 }],
  };
  const submit = () => api(student, '/workflows/runs', payload, 202, { 'Idempotency-Key': tag });
  const [order, duplicate] = await Promise.all([submit(), submit()]);
  assert.equal(order.runId, duplicate.runId);
  assert.equal(order.frozenPoints, 13);
  const { runId } = order;
  const before = await api(student, path);
  assert.equal(before.myTaskFrozenPoints, '13');
  const publish = path + '/runs/' + runId + '/submit-work';
  await request(student, publish, {}, 409);
  await request(teacher, '/workflows/runs/' + runId, undefined, 403);
  stop = await startWorker();
  const held = await waitFor(
    runId,
    (r) => r.nodes.some((n) => n.upstreamTaskId) && !r.accountingFinalized,
    40,
  );
  await stop();
  stop = null;
  const checkpoint = await db.workflowRun.findUniqueOrThrow({ where: { id: runId } });
  output({
    runId,
    received: held.status,
    haltStatus: checkpoint.status,
    heldPoints: checkpoint.frozenPoints,
  });
  assert.equal(checkpoint.accountingFinalized, false);
  const restart = performance.now();
  stop = await startWorker();
  const final = await waitFor(runId, (r) => r.accountingFinalized);
  assert.equal(final.status, 'SUCCEEDED');
  assert.equal(final.frozenPoints, 0);
  assert.equal(final.settledPoints, 13);
  await stop();
  stop = null;
  const asset = final.nodes[0].assets[0];
  assert(asset.byteLength > 0n);
  output({
    resumeMs: elapsed(restart),
    status: final.status,
    assetBytes: Number(asset.byteLength),
    settled: final.settledPoints,
    frozen: final.frozenPoints,
  });
  assert.equal((await api(teacher, path + '/runs')).length, 0);
  await request(teacher, content(asset.id), undefined, 403);
  const shared = () => api(other, path + '/shared-assets');
  const share = (scope) => api(student, '/assets/' + asset.id + '/share', { scope });
  assert.deepEqual(await shared(), []);
  await request(other, content(asset.id), undefined, 403);
  await request(other, '/assets/' + asset.id + '/share', { scope: 'GROUP' }, 403);
  await request(student, '/assets/' + asset.id + '/share', { scope: 'PROJECT' }, 403);
  await share('GROUP');
  assert.equal((await shared())[0].id, asset.id);
  assert.equal((await digest((await request(other, content(asset.id))).body)).digest, asset.sha256);
  await request(personal, content(asset.id), undefined, 403);
  await assign(peer, 'Beta');
  assert.deepEqual(await shared(), []);
  await request(other, content(asset.id), undefined, 403);
  await assign(peer, 'Alpha');
  await share('PRIVATE');
  await request(other, content(asset.id), undefined, 403);
  await request(other, publish, {}, 403);
  const [one, two] = await Promise.all([api(student, publish, {}), api(student, publish, {})]);
  assert.equal(one.id, two.id);
  const versions = await api(teacher, path + '/submissions');
  assert.equal(versions.length, 1);
  assert.equal(versions[0].workflowRunId, runId);
  await api(teacher, path + '/submissions/' + one.id + '/review', {
    score: 92,
    comment: 'OK',
    recommended: true,
  });
  const submission = async () =>
    db.submission.findFirstOrThrow({ where: { id: one.id, tenantId } });
  const savedTeam = (await submission()).teamSnapshot;
  assert.equal(savedTeam.actorId, me.userId);
  assert.equal(savedTeam.name, 'Alpha');
  assert.equal(savedTeam.members.length, 2);
  const ledgerCount = () => db.walletLedgerEntry.count({ where: { tenantId, spaceId } });
  const rows = await ledgerCount();
  await assign(me, 'Beta');
  const teams = await api(teacher, path + '/teams');
  assert.equal(teams.teams.find((t) => t.name === 'Alpha').points, '13');
  assert.equal(teams.teams.find((t) => t.name === 'Beta').points, '0');
  assert.equal(await ledgerCount(), rows);
  assert.deepEqual((await submission()).teamSnapshot, savedTeam);
  output({
    membership: 'verified after later roster',
    share: 'private, group, revoke and group change checked',
    snapshot: 'Alpha',
    pointTotal: 13,
    ledgerRows: rows,
  });
  const csv = await (await request(teacher, path + '/progress.csv')).text();
  assert(csv.includes("'=Studio") && csv.includes('92') && !csv.includes('Synthetic R1 test'));
  for (const who of [ops, ta, other, admin]) await request(who, content(asset.id), undefined, 403);
  const verify = async (who) =>
    assert.deepEqual(await digest((await request(who, content(asset.id))).body), {
      bytes: Number(asset.byteLength),
      digest: asset.sha256,
    });
  await verify(teacher);
  await verify(student);
  const disk = await statfs(work);
  const storage = new LocalStorageAdapter({ root: objRoot(original) });
  for (const size of [1, 8, 32]) {
    const body = randomBytes(size * 1024 ** 2),
      objectKey = tenantId + '/benchmark/' + randomUUID(),
      contentType = 'application/octet-stream';
    const sha256 = sha().update(body).digest('hex');
    await storage.upload({ key: objectKey, body, contentType, metadata: { source: 'rehearsal' } });
    const file = await db.assetObject.create({
      data: {
        tenantId,
        nodeRunId: asset.nodeRunId,
        objectKey,
        sha256,
        byteLength: body.length,
        contentType,
      },
    });
    for (const concurrency of [1, 4, 8]) await sample(file, student, concurrency, 2);
  }
  const diskAfter = await statfs(work);
  output({
    diskFileDataBytes: 41 * 1024 ** 2,
    volumeFreeBefore: disk.bavail * disk.bsize,
    volumeFreeAfter: diskAfter.bavail * diskAfter.bsize,
    network: 'loopback HTTP',
    cpuScope: 'API + client + SHA256 in one Node process',
  });
  await api(admin, path + '/archive', { reason: 'R1' });
  const post = await api(student, path);
  assert.equal(post.myTaskFrozenPoints, '0');
  assert.equal(post.mySettledPoints, '13');
  assert.equal((await api(admin, '/semesters/' + semesterId)).allocatedPoints, '13');
  await close();
  await rehearsal();
  await open(restored);
  assert.deepEqual((await submission()).teamSnapshot, savedTeam);
  const restoredLogin = await request('', '/auth/login', { account: contact, password });
  const restoredAccount = restoredLogin.headers.get('set-cookie').split(';')[0];
  assert.equal((await api(restoredAccount, '/student/identity')).status, 'VERIFIED');
  assert.equal((await api(restoredAccount, path)).id, spaceId);
  const after = await login('S2401');
  assert.deepEqual(await api(after, path), post);
  const reviewed = await api(after, path + '/submissions');
  assert.equal(reviewed.length, 1);
  assert.equal(reviewed[0].review.score, 92);
  assert.equal(reviewed[0].review.recommended, true);
  await verify(after);
  await verify(await login('T01'));
  for (const role of ['TA01', 'S2402', 'OPS01'])
    await request(await login(role), content(asset.id), undefined, 403);
  output({
    result: 'PASS',
    ms: elapsed(startTime),
    score: 92,
    archivedSettled: post.mySettledPoints,
    originalSha256: asset.sha256,
    restoredRead: ['student', 'teacher'],
    restoredDenied: ['other', 'ops', 'TA'],
  });
}
try {
  await exercise();
} finally {
  await close();
}
