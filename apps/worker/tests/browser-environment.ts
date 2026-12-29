import { createServer } from 'node:net';
import { takeTestCode } from '../../api/src/modules/auth-edu/verification.js';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { basename, join } from 'node:path';
import { Redis } from 'ioredis';
import { createTestDatabase } from '../../api/tests/database.js';
import { buildApp } from '../../api/src/app.js';
import { createStorageAdapter } from '@campus-ai/api/worker';
import { startWorker, redisOptions } from '../src/runtime.js';

// A browser run owns its school, queue and stored assets. The test fixture anomaly
// is independent of the student workflow whose admission and settlement use the worker.
export default async function setup() {
  const redisUrl = process.env.REDIS_URL ?? 'redis://127.0.0.1:48171';
  const dest = new URL(redisUrl);
  if (dest.hostname !== '127.0.0.1' || dest.port !== '48171')
    throw Error('Browser tests require local Redis on 48171');
  if (
    process.env.NODE_ENV === 'production' ||
    (process.env.AI_GATEWAY_PROVIDER && process.env.AI_GATEWAY_PROVIDER !== 'mock')
  )
    throw Error('Use isolated tests only');
  Object.assign(process.env, {
    NODE_ENV: 'test',
    CAS_TENANT_CODE: 'BFA',
    CAS_DEMO_ACCOUNTS: '1',
    CAS_VERIFICATION_MODE: 'mock',
    CAS_TEST_INBOX: '1',
    CAS_VERIFICATION_SECRET: randomUUID() + randomUUID(),
  });
  const port = Number(process.env.API_PORT ?? 48152);
  const db = await createTestDatabase('wp5'),
    prefix = 'cais-wp5-' + randomUUID();
  const cache = fileURLToPath(new URL('../node_modules/.cache/', import.meta.url));
  const redis = new Redis({ ...redisOptions(redisUrl), maxRetriesPerRequest: 1 });
  let dir: string | undefined,
    server: Awaited<ReturnType<typeof buildApp>> | undefined,
    stop: (() => Promise<void>) | undefined;
  async function clearKeys() {
    let cursor = '0';
    const owned: string[] = [];
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', prefix + ':*', 'COUNT', 256);
      cursor = next;
      owned.push(...keys);
    } while (cursor !== '0');
    for (let index = 0; index < owned.length; index += 256)
      await redis.unlink(...owned.slice(index, index + 256));
    if ((await redis.keys(prefix + ':*')).length) throw Error('Temporary browser keys remain');
  }
  // One random local pipe per disposable Playwright fixture. No HTTP endpoint, logs or files.
  const address =
    process.platform === 'win32'
      ? '\\\\.\\pipe\\cas-' + randomUUID()
      : join('/tmp', 'cas-' + randomUUID() + '.sock');
  const inbox = createServer((socket) => {
    socket.setTimeout(3000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.once('data', (buf) => {
      const contact = buf.toString('utf8');
      if (!/^(?:r1-[a-f0-9]{8}@campus\.test|1390000\d{4})$/.test(contact)) return socket.end();
      socket.end(takeTestCode(contact, 'REGISTER') ?? '');
    });
  });
  async function cleanup() {
    if (inbox.listening) inbox.close();
    delete process.env.CAS_E2E_INBOX;
    delete process.env.CAIS_E2E_SCHEMA;
    const errors: unknown[] = [];
    for (const release of [
      () => server?.close(),
      () => stop?.(),
      clearKeys,
      () => redis.quit(),
      () => db.dispose(),
      () => dir && rm(dir, { recursive: true, force: true }),
    ]) {
      try {
        await release();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError(errors, 'Browser environment cleanup failed');
    console.log('Browser test schema and queue namespace removed');
  }
  try {
    await mkdir(cache, { recursive: true });
    dir = await mkdtemp(join(cache, 'wp5-browser-'));
    db.seed();
    const tenant = await db.db.tenant.findUniqueOrThrow({ where: { code: 'BFA' } }),
      tenantId = tenant.id;
    const users = Object.fromEntries(
      (await db.db.user.findMany({ where: { tenantId } })).map((u) => [u.account, u.id]),
    );
    // A second verified classmate for shared-browser and stale-tab tests.
    const demo = await db.db.user.findUniqueOrThrow({ where: { id: users.S2401! } });
    const peer = await db.db.user.create({
      data: {
        tenantId,
        account: 'S2403',
        displayName: 'Peer',
        role: 'STUDENT',
        passwordHash: demo.passwordHash,
      },
    });
    await db.db.identityClaim.create({
      data: {
        tenantId,
        userId: peer.id,
        studentNumber: peer.account,
        name: peer.displayName,
        status: 'VERIFIED',
        reviewedAt: new Date(),
        reason: 'ISOLATED_DEMO',
      },
    });
    const term = await db.db.semesterBudget.findFirstOrThrow({ where: { tenantId } });
    // Independent closed terms let the administrator inspect exact published
    // watermarks while the other browser sessions spend in the pilot term.
    for (const percent of [70, 90, 98]) {
      const used = 80_000 * percent;
      const termCode = '0-PQA-' + percent;
      const fixture = await db.db.semesterBudget.create({
        data: {
          tenantId,
          termCode,
          totalPoolPoints: 8_000_000,
          regularAvailPoints: 8_000_000 - used,
          reserveAvailPoints: 0,
        },
      });
      await db.db.space.create({
        data: {
          tenantId,
          semesterId: fixture.id,
          name: termCode,
          type: 'PROJECT',
          status: 'ARCHIVED',
          budgetPoints: used,
          settledPoints: used,
        },
      });
    }
    const space = await db.db.space.create({
      data: {
        tenantId,
        semesterId: term.id,
        type: 'PROJECT',
        name: 'Studio B',
        ownerId: users.T001,
      },
    });
    const spaceId = space.id;
    process.env.CAIS_E2E_PROJECT = spaceId;
    process.env.CAIS_E2E_SCHEMA = new URL(db.url).searchParams.get('schema')!;
    await db.db.spaceMember.createMany({
      data: ['TA01', 'S2401'].map((account) => ({ tenantId, spaceId, userId: users[account]! })),
    });
    const assignment = await db.db.assignment.create({
      data: {
        tenantId,
        spaceId,
        title: 'Study B',
        allowedModelIds: ['seedream-5.5'],
        billingUnit: 'PER_STEP',
      },
    });
    const incident = await db.db.workflowRun.create({
      data: {
        tenantId,
        spaceId,
        studentId: users.S2401!,
        assignmentId: assignment.id,
        idempotencyKey: 'ops-fixture',
        traceId: 'wp5',
        intentSnapshot: { prompt: 'PRIVATE_VISUAL_TEST' },
        billingUnit: 'PER_STEP',
        status: 'UNKNOWN_TIMEOUT',
        settlementSubstatus: 'FEE_RECONCILIATION_REQUIRED',
      },
    });
    await db.db.nodeRun.create({
      data: {
        tenantId,
        workflowRunId: incident.id,
        modelId: 'seedream-5.5',
        stepIndex: 0,
        status: 'UNKNOWN_TIMEOUT',
        logicalAttempt: 1,
        evidenceVersion: 1,
        settlementSubstatus: 'FEE_RECONCILIATION_REQUIRED',
      },
    });
    await db.db.transactionalOutbox.create({
      data: {
        tenantId,
        aggregateType: 'WorkflowRun',
        aggregateId: incident.id,
        eventType: 'WORKFLOW_QUEUED',
        payloadJson: {},
        status: 'DEAD_LETTER',
      },
    });
    process.env.CAIS_E2E_INCIDENT = incident.id;
    const env = {
      ...process.env,
      DATABASE_URL: db.url,
      REDIS_URL: redisUrl,
      WORKER_QUEUE_PREFIX: prefix,
      STORAGE_PROVIDER: 'local',
      AI_GATEWAY_PROVIDER: 'mock',
      STORAGE_LOCAL_DIR: dir,
    };
    server = await buildApp({
      db: db.db,
      storageAdapter: createStorageAdapter(env),
      aiGatewayProvider: 'mock',
      patrolEnv: env,
    });
    await server.listen({ host: '127.0.0.1', port });
    stop = await startWorker(env);
    console.log(
      'BROWSER FIXTURE',
      JSON.stringify({
        schema: process.env.CAIS_E2E_SCHEMA,
        queue: prefix,
        objects: basename(dir),
        tenantId,
        reserved: incident.id,
      }),
    );
    await new Promise<void>((resolve, reject) => {
      inbox.once('error', reject);
      inbox.listen(address, resolve);
    });
    process.env.CAS_E2E_INBOX = address;
    return cleanup;
  } catch (e) {
    await cleanup();
    throw e;
  }
}
