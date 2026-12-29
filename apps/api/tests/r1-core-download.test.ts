import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import {
  checkedDownload,
  downloadBudget,
  IntegrityError,
} from '../src/adapters/storage/download.js';
import { LocalStorageAdapter } from '../src/adapters/storage/local.js';
import { reply, s3Fixture } from '../src/adapters/storage/s3-test-fixture.js';
import { hashPassword } from '../src/modules/auth-edu/password.js';
import { createTestDatabase } from './database.js';
import { school } from './fixtures.js';

it('enforces per-instance concurrency, object size and reserved bytes including disconnects', () => {
  expect(() => downloadBudget({ CAS_DOWNLOAD_CONCURRENCY: '0' })).toThrow(
    'CAS_DOWNLOAD_CONCURRENCY',
  );
  const budget = downloadBudget({
    CAS_DOWNLOAD_CONCURRENCY: '1',
    CAS_DOWNLOAD_MAX_BYTES: '5',
    CAS_DOWNLOAD_BYTES_PER_MINUTE: '7',
  });
  expect(budget.acquire(6)).toBe(413);
  const slot = budget.acquire(5);
  if (typeof slot === 'number') throw new Error('Slot rejected');
  expect(budget.acquire(1)).toBe(429);
  slot.count(3);
  slot.release(false);
  slot.release(true);
  expect(budget.acquire(3)).toBe(429);
  expect(budget.snapshot()).toEqual({
    active: 0,
    peak: 1,
    completed: 0,
    interrupted: 1,
    bytes: 3,
    rejected: 3,
    reserved: 5,
  });
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 60_001);
  try {
    expect(budget.acquire(5)).toBeTypeOf('object');
  } finally {
    clock.mockRestore();
  }
});

it('streams S3 GET and refuses missing, truncated and same-size damaged objects', async () => {
  const { storage, handle } = s3Fixture();
  const hash = createHash('sha256').update('abc').digest('hex');
  const read = () =>
    checkedDownload(storage, 't/a', 3, hash, new AbortController().signal, vi.fn());
  handle
    .mockResolvedValueOnce(reply(200, 'abc', { 'content-length': '3' }))
    .mockResolvedValueOnce(reply(200, 'abc', { 'content-length': '4' }))
    .mockResolvedValueOnce(reply(200, 'ab'))
    .mockResolvedValueOnce(reply(200, 'abd'))
    .mockResolvedValueOnce(reply(404, '<Error><Code>NoSuchKey</Code></Error>'));
  expect(await buffer(await read())).toEqual(Buffer.from('abc'));
  for (let i = 0; i < 3; i++) await expect(read()).rejects.toBeInstanceOf(IntegrityError);
  await expect(read()).rejects.toMatchObject({ code: 'ENOENT' });
});

it('a restarted local reader withholds the last chunk when checksum fails, releases files after abort', async () => {
  const root = await mkdtemp(join(tmpdir(), 'r1-read-'));
  try {
    const original = Buffer.alloc(512 * 1024, 13);
    const registered = await new LocalStorageAdapter({ root }).upload({
      key: 's/a',
      body: original,
      contentType: 'video/mp4',
    });
    const storage = new LocalStorageAdapter({ root });
    const controller = new AbortController();
    let seen = 0;
    const read = () =>
      checkedDownload(
        storage,
        's/a',
        original.length,
        registered.sha256,
        controller.signal,
        (n) => {
          seen += n;
        },
      );
    expect(await buffer(await read())).toEqual(original);
    original[original.length - 1] = 23;
    await writeFile(join(root, 's/a'), original);
    seen = 0;
    await expect(buffer(await read())).rejects.toThrow('interrupted');
    expect(seen).toBeGreaterThan(0);
    expect(seen).toBeLessThan(original.length);
    const interrupted = await read();
    controller.abort();
    await expect(buffer(interrupted)).rejects.toThrow();
    await storage.delete('s/a');
    expect((await storage.verifyObject('s/a')).exists).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('authorizes before streaming and audits successful HTTP delivery without buffering the object', async () => {
  const database = await createTestDatabase('wp3');
  const root = await mkdtemp(join(tmpdir(), 'r1-download-'));
  const storage = new LocalStorageAdapter({ root });
  const { db } = database;
  const app = await buildApp({
    db,
    storageAdapter: storage,
    patrolEnv: { CAS_DOWNLOAD_CONCURRENCY: '1' },
  });
  try {
    const password = 'synthetic-r1-download';
    const schoolA = await school(db, storage, 'R1D', await hashPassword(password));
    const { asset, bytes, objectKey } = schoolA.course.own;
    const url = '/api/v1/assets/' + asset + '/content';
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { tenantCode: schoolA.code, account: 'student', password },
    });
    expect(login.statusCode).toBe(200);
    const cookie = login.headers['set-cookie']!.toString().split(';')[0]!;
    const whole = vi.spyOn(storage, 'download');
    const open = vi.spyOn(storage, 'openDownload');
    expect((await app.inject({ url })).statusCode).toBe(401);
    expect(open).not.toHaveBeenCalled();
    const get = () => app.inject({ url, headers: { cookie } });
    const ok = await get();
    expect(ok.statusCode).toBe(200);
    expect(ok.rawPayload).toEqual(bytes);
    expect(ok.headers['content-length']).toBe(String(bytes.length));
    expect(whole).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledTimes(1);
    await writeFile(join(root, objectKey), Buffer.alloc(bytes.length));
    expect((await get()).statusCode).toBe(409);
    await storage.delete(objectKey);
    expect((await get()).statusCode).toBe(404);
    expect(await db.auditLog.count({ where: { action: 'ASSET_READ', resourceId: asset } })).toBe(1);
  } finally {
    await app.close();
    await database.dispose();
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
