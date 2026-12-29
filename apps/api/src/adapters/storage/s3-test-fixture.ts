import { Readable } from 'node:stream';
import { S3Client } from '@aws-sdk/client-s3';
import { vi } from 'vitest';
import { S3StorageAdapter } from './s3.js';

export function reply(
  statusCode: number,
  body: string | Uint8Array = '',
  headers: Record<string, string> = {},
) {
  return { response: { statusCode, headers, body: Readable.from([Buffer.from(body)]) } };
}

export function s3Fixture() {
  type Request = { method: string; path: string; headers: Record<string, string>; body?: unknown };
  const handle = vi.fn<(request: Request) => Promise<ReturnType<typeof reply>>>();
  const client = new S3Client({
    endpoint: 'https://objects.example.test',
    region: 'us-east-1',
    forcePathStyle: true,
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    maxAttempts: 1,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    requestHandler: { handle },
  });
  return { storage: new S3StorageAdapter(client, 'campus'), handle };
}
