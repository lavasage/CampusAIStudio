import { S3Client } from '@aws-sdk/client-s3';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { StorageAdapter } from '@campus-ai/shared';
import { LocalStorageAdapter } from './local.js';
import { S3StorageAdapter } from './s3.js';

export { LocalStorageAdapter, S3StorageAdapter };

export function createStorageAdapter(env: NodeJS.ProcessEnv): StorageAdapter {
  switch (env.STORAGE_PROVIDER ?? 'local') {
    case 'local':
      return new LocalStorageAdapter({
        root: resolve(
          fileURLToPath(new URL('../../../', import.meta.url)),
          env.STORAGE_LOCAL_DIR ?? './.local-storage',
        ),
        signingKey: env.STORAGE_SIGNING_SECRET,
        baseUrl:
          env.STORAGE_PUBLIC_BASE_URL ??
          `http://${env.API_HOST ?? '127.0.0.1'}:${env.API_PORT ?? '48150'}`,
      });
    case 's3': {
      if (!env.S3_BUCKET) throw new Error('S3_BUCKET is required');
      const { S3_ACCESS_KEY_ID: accessKeyId, S3_SECRET_ACCESS_KEY: secretAccessKey } = env;
      if (Boolean(accessKeyId) !== Boolean(secretAccessKey))
        throw new Error('Incomplete S3 credentials');
      if (env.S3_FORCE_PATH_STYLE && !['true', 'false'].includes(env.S3_FORCE_PATH_STYLE)) {
        throw new Error('Invalid S3_FORCE_PATH_STYLE');
      }
      const client = new S3Client({
        region: env.S3_REGION ?? 'us-east-1',
        endpoint: env.S3_ENDPOINT,
        forcePathStyle: env.S3_FORCE_PATH_STYLE === 'true',
        credentials: accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey } : undefined,
        requestChecksumCalculation: 'WHEN_REQUIRED',
        responseChecksumValidation: 'WHEN_REQUIRED',
      });
      return new S3StorageAdapter(client, env.S3_BUCKET);
    }
    default:
      throw new Error('Unsupported STORAGE_PROVIDER');
  }
}
