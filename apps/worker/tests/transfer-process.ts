import { PrismaClient } from '@prisma/client';
import { Redis } from 'ioredis';
import { LocalStorageAdapter } from '@campus-ai/api/worker';
import type { StoragePutInput } from '@campus-ai/shared';
import { Consumer } from '../src/consumer.js';
import { RedisMockProvider } from '../src/mock-upstream.js';
import { redisOptions } from '../src/runtime.js';
import { patrol } from '../src/patrol.js';

const [mode, tenantId, nodeId, root, prefix] = process.argv.slice(2) as [
  string,
  string,
  string,
  string,
  string,
];
const db = new PrismaClient();
const redis = new Redis(redisOptions(process.env.REDIS_URL ?? 'redis://127.0.0.1:48171'));
class CrashAfterPut extends LocalStorageAdapter {
  override async upload(input: StoragePutInput): ReturnType<LocalStorageAdapter['upload']> {
    const proof = await super.upload(input);
    if (!proof.exists || !proof.readable || proof.sha256 !== input.metadata?.['x-source-sha256'])
      throw new Error('Crash point requires a readable matching object');
    process.exit(86);
  }
}
const storage = mode === 'crash' ? new CrashAfterPut({ root }) : new LocalStorageAdapter({ root });
const provider = new RedisMockProvider(redis, prefix);
if (mode === 'before-submit' || mode === 'after-accept') {
  const original = provider.submit.bind(provider);
  provider.submit = async (request) => {
    if (mode === 'before-submit') process.exit(84);
    await original(request);
    process.exit(85);
  };
}
if (mode === 'recover') {
  provider.submit = async () => {
    throw new Error('Cold recovery must not submit');
  };
  provider.pollTask = async () => {
    throw new Error('Cold recovery must not fetch the expired source');
  };
}
try {
  const consumer = new Consumer(db, provider, storage, 'pid-' + process.pid, 'wp4');
  if (mode !== 'recover') await consumer.execute(tenantId, nodeId);
  else console.log(JSON.stringify(await patrol(db, tenantId, 'cold-' + process.pid, consumer)));
} finally {
  await db.$disconnect();
  await redis.quit();
}
