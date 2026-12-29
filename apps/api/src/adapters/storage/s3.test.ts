import { describe, expect, it } from 'vitest';
import { createStorageAdapter } from './index.js';
import { reply, s3Fixture as fixture } from './s3-test-fixture.js';

describe('S3 storage through the AWS SDK', () => {
  it('refuses an incomplete body and an unreadable object of unknown length', async () => {
    const { storage, handle } = fixture();
    handle
      .mockResolvedValueOnce(reply(200, 'abc', { 'content-length': '10' }))
      .mockResolvedValueOnce(reply(403, '<Error><Code>AccessDenied</Code></Error>'))
      .mockResolvedValueOnce(reply(200));
    await expect(storage.verifyObject('truncated')).rejects.toThrow('length');
    await expect(storage.verifyObject('unknown-length')).rejects.toThrow('length');
  });
  it('puts content and metadata, verifies a fresh GET, downloads and deletes the key', async () => {
    const { storage, handle } = fixture();
    handle
      .mockResolvedValueOnce(reply(200))
      .mockResolvedValueOnce(
        reply(200, 'abc', { 'content-type': 'image/png', 'x-amz-meta-sha256': 'untrusted' }),
      )
      .mockResolvedValueOnce(reply(200, 'abc'))
      .mockResolvedValueOnce(reply(204));
    const key = 'task/asset';
    const body = Buffer.from('abc');
    const proof = await storage.upload({
      key,
      body,
      contentType: 'image/png',
      metadata: { task: 'a' },
    });
    expect(proof).toEqual({
      key,
      exists: true,
      readable: true,
      byteLength: 3,
      sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      contentType: 'image/png',
    });
    expect(Buffer.from(await storage.download(key))).toEqual(body);
    await storage.delete(key);
    expect(handle.mock.calls.map(([req]) => [req.method, req.path])).toEqual(
      ['PUT', 'GET', 'GET', 'DELETE'].map((method) => [method, '/campus/task/asset']),
    );
    expect(handle.mock.calls[0]![0]).toMatchObject({
      body,
      headers: { 'content-type': 'image/png', 'x-amz-meta-task': 'a' },
    });
  });

  it('distinguishes a missing key, an existing unreadable object, and an inconclusive check', async () => {
    const { storage, handle } = fixture();
    const denied = () => reply(403, '<Error><Code>AccessDenied</Code></Error>');
    handle
      .mockResolvedValueOnce(reply(404, '<Error><Code>NoSuchKey</Code></Error>'))
      .mockResolvedValueOnce(denied())
      .mockResolvedValueOnce(reply(200, '', { 'content-length': '9' }))
      .mockResolvedValueOnce(denied())
      .mockResolvedValueOnce(denied())
      .mockResolvedValueOnce(reply(503, '<Error><Code>ServiceUnavailable</Code></Error>'))
      .mockResolvedValueOnce(reply(404, '<Error><Code>NoSuchBucket</Code></Error>'));
    expect(await storage.verifyObject('missing')).toMatchObject({
      exists: false,
      readable: false,
      byteLength: 0,
      sha256: '',
    });
    expect(await storage.verifyObject('unreadable')).toMatchObject({
      exists: true,
      readable: false,
      byteLength: 9,
      sha256: '',
    });
    await expect(storage.verifyObject('undetermined')).rejects.toMatchObject({
      $metadata: { httpStatusCode: 403 },
    });
    await expect(storage.verifyObject('unavailable')).rejects.toMatchObject({
      $metadata: { httpStatusCode: 503 },
    });
    await expect(storage.verifyObject('bucket-missing')).rejects.toMatchObject({
      name: 'NoSuchBucket',
    });
    expect(handle.mock.calls.map(([req]) => req.method)).toEqual([
      'GET',
      'GET',
      'HEAD',
      'GET',
      'HEAD',
      'GET',
      'GET',
    ]);
  });

  it.each([
    ['true', 'objects.example.test', '/campus/a%20b'],
    ['false', 'campus.objects.example.test', '/a%20b'],
  ])('presigns the configured endpoint with path style %s', async (style, host, path) => {
    const storage = createStorageAdapter({
      STORAGE_PROVIDER: 's3',
      S3_BUCKET: 'campus',
      S3_REGION: 'cn-beijing',
      S3_ENDPOINT: 'https://objects.example.test',
      S3_FORCE_PATH_STYLE: style,
      S3_ACCESS_KEY_ID: 'test-id',
      S3_SECRET_ACCESS_KEY: 'test-secret',
    });
    const url = new URL(await storage.getPresignedUrl('a b', 25));
    expect([url.host, url.pathname]).toEqual([host, path]);
    expect(url.searchParams.get('X-Amz-Credential')).toContain('/cn-beijing/s3/');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('25');
    expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
    expect(url.href).not.toContain('test-secret');
    await expect(storage.getPresignedUrl('a', 0)).rejects.toThrow(RangeError);
  });

  it('rejects unsupported providers, missing buckets and incomplete credentials', () => {
    expect(() => createStorageAdapter({ STORAGE_PROVIDER: 'other' })).toThrow('STORAGE_PROVIDER');
    expect(() => createStorageAdapter({ STORAGE_PROVIDER: 's3' })).toThrow('S3_BUCKET');
    expect(() =>
      createStorageAdapter({
        STORAGE_PROVIDER: 's3',
        S3_BUCKET: 'campus',
        S3_ACCESS_KEY_ID: 'test',
      }),
    ).toThrow('credentials');
  });
});
