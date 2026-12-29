import { createHmac } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAiProviderAdapter } from '../ai-gateway/index.js';
import { createStorageAdapter, LocalStorageAdapter } from './index.js';
import { LOCAL_DOWNLOAD_PATH } from './local.js';

const abcHash = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
vi.mock(import('node:fs'), async (importOriginal) => {
  const fs = await importOriginal();
  return { ...fs, createReadStream: vi.fn(fs.createReadStream) };
});
const body = Buffer.from('abc');
const contentType = 'application/octet-stream';
let directory: string;
let storage: LocalStorageAdapter;

beforeEach(async () => {
  directory = await mkdtemp(join(process.cwd(), '.cais-storage-'));
  storage = new LocalStorageAdapter({
    root: join(directory, 'objects'),
    signingKey: 'test-signing-key',
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

describe('local object storage', () => {
  it.each([
    ['image', 'image/png', '89504e47'],
    ['video', 'video/webm', '1a45dfa3'],
  ] as const)(
    'transfers a mock %s delivery through fetch and verifies its stored bytes',
    async (category, mime, magic) => {
      const ai = createAiProviderAdapter({});
      const { upstreamTaskId } = await ai.submit({
        category,
        modelId: 'fixture',
        prompt: 'A courtyard',
        tenantId: 't',
        spaceId: 's',
        taskId: 'job',
        idempotencyKey: 'attempt',
      });
      await ai.pollTask(upstreamTaskId);
      const result = await ai.pollTask(upstreamTaskId);
      const response = await fetch(result.artifactUrls![0]!);
      expect(response.headers.get('content-type')).toBe(mime);
      const bytes = Buffer.from(await response.arrayBuffer());
      expect(bytes.subarray(0, 4).toString('hex')).toBe(magic);
      const proof = await storage.upload({ key: 'task/unit', body: bytes, contentType: mime });
      expect(proof).toMatchObject({ exists: true, readable: true, byteLength: bytes.length });
      expect((await storage.verifyObject('task/unit')).sha256).toBe(proof.sha256);
      expect(await storage.download('task/unit')).toEqual(bytes);
    },
  );

  it('reports an existing but unreadable file when a proven file denies a read', async () => {
    const key = 'protected';
    await storage.upload({ key, body, contentType });
    vi.mocked(createReadStream).mockImplementationOnce(() => {
      throw Object.assign(new Error('read denied'), { code: 'EACCES' });
    });
    expect(await storage.verifyObject(key)).toEqual({
      key,
      exists: true,
      readable: false,
      byteLength: 3,
      sha256: '',
    });
  });

  it('verifies current bytes, supports overwrite and idempotent deletion', async () => {
    const key = 'space/task/图.bin';
    expect(await storage.verifyObject(key)).toEqual({
      key,
      exists: false,
      readable: false,
      byteLength: 0,
      sha256: '',
    });
    expect(await storage.upload({ key, body, contentType })).toMatchObject({
      key,
      exists: true,
      readable: true,
      byteLength: 3,
      sha256: abcHash,
    });
    expect(await storage.download(key)).toEqual(body);
    await writeFile(join(directory, 'objects', key), Buffer.alloc(0));
    expect(await storage.verifyObject(key)).toMatchObject({
      exists: true,
      readable: true,
      byteLength: 0,
      sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    });
    await storage.upload({ key, body, contentType });
    expect(await storage.verifyObject(key)).toMatchObject({ byteLength: 3, sha256: abcHash });
    await storage.delete(key);
    await storage.delete(key);
    expect(await storage.verifyObject(key)).toMatchObject({
      exists: false,
      readable: false,
      sha256: '',
    });
    await expect(storage.download(key)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([
    '../sibling',
    'safe/../key',
    '/absolute',
    'C:\\absolute',
    'C:relative',
    '\\\\host\\share',
    'a\\..\\b',
    'file:stream',
    'a/.. /b',
    'CON.txt',
    '',
  ])('rejects an unsafe key on all operations (%j)', async (key) => {
    await expect(storage.upload({ key, body, contentType })).rejects.toThrow(
      'Invalid storage object key',
    );
    await expect(storage.download(key)).rejects.toThrow('Invalid storage object key');
    await expect(storage.delete(key)).rejects.toThrow('Invalid storage object key');
    await expect(storage.verifyObject(key)).rejects.toThrow('Invalid storage object key');
    await expect(storage.getPresignedUrl(key, 10)).rejects.toThrow('Invalid storage object key');
  });

  it('refuses a linked directory under the object root', async () => {
    const root = join(directory, 'objects');
    const sibling = join(directory, 'sibling');
    await mkdir(root);
    await mkdir(sibling);
    await writeFile(join(sibling, 'asset'), body);
    await symlink(sibling, join(root, 'link'), 'junction');
    const key = 'link/asset';
    await expect(
      storage.upload({ key, body: Buffer.from('replacement'), contentType }),
    ).rejects.toThrow('directory');
    await expect(storage.download(key)).rejects.toThrow('directory');
    await expect(storage.verifyObject(key)).rejects.toThrow('directory');
    await expect(storage.delete(key)).rejects.toThrow('directory');
    expect(await readFile(join(sibling, 'asset'))).toEqual(body);
  });

  it('verifies the exact signed key, rejects changed parameters and expires on the boundary', async () => {
    const key = '空间/a +#%&.bin';
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    const local = createStorageAdapter({
      STORAGE_PROVIDER: 'local',
      STORAGE_LOCAL_DIR: join(directory, 'objects'),
      STORAGE_SIGNING_SECRET: 'test-signing-key',
      STORAGE_PUBLIC_BASE_URL: 'https://campus.example',
    });
    const url = new URL(await local.getPresignedUrl(key, 2));
    expect(url.origin).toBe('https://campus.example');
    expect(url.searchParams.get('expires')).toBe('1800000002');
    expect(url.searchParams.get('signature')).toBe(
      createHmac('sha256', 'test-signing-key')
        .update(`GET\n${LOCAL_DOWNLOAD_PATH}\n1800000002\n${key}`)
        .digest('hex'),
    );
    expect(storage.verifyPresignedUrl(url.href)).toBe(key);
    for (const [name, replacement] of Object.entries({
      key: 'other',
      expires: '1800009999',
      signature: 'a'.repeat(64),
    })) {
      const changed = new URL(url);
      changed.searchParams.set(name, replacement);
      expect(storage.verifyPresignedUrl(changed.href)).toBeUndefined();
    }
    now.mockReturnValue(1_800_000_001_999);
    expect(storage.verifyPresignedUrl(url.href)).toBe(key);
    now.mockReturnValue(1_800_000_002_000);
    expect(storage.verifyPresignedUrl(url.href)).toBeUndefined();
  });

  it('keeps the session secret independent of the local storage signing key', async () => {
    const local = createStorageAdapter({ SESSION_SECRET: 'test-signing-key' });
    expect(storage.verifyPresignedUrl(await local.getPresignedUrl('asset', 60))).toBeUndefined();
  });

  it('rejects invalid lifetimes without generating a URL', async () => {
    for (const ttl of [0, -1, 1.5, Infinity, 604_801]) {
      await expect(storage.getPresignedUrl('asset', ttl)).rejects.toThrow(RangeError);
    }
  });
});
