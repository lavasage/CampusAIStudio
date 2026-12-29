import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import type { StorageAdapter } from '@campus-ai/shared';

function limit(env: NodeJS.ProcessEnv, key: string, fallback = Infinity) {
  if (env[key] === undefined) return fallback;
  const n = Number(env[key]);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error('Invalid ' + key);
  return n;
}

// Per API instance. Reserve the entire download up front, including abandoned requests.
export function downloadBudget(env: NodeJS.ProcessEnv) {
  const size = limit(env, 'CAS_DOWNLOAD_MAX_BYTES');
  const slots = limit(env, 'CAS_DOWNLOAD_CONCURRENCY');
  const traffic = limit(env, 'CAS_DOWNLOAD_BYTES_PER_MINUTE');
  const timeoutMs = limit(env, 'CAS_DOWNLOAD_TIMEOUT_MS', 300_000);
  if (timeoutMs > 2_147_483_647) throw new Error('Invalid CAS_DOWNLOAD_TIMEOUT_MS');
  let windowStart = Date.now();
  let reserved = 0;
  const counters = { active: 0, peak: 0, completed: 0, interrupted: 0, rejected: 0, bytes: 0 };
  return {
    timeoutMs,
    snapshot: () => ({ ...counters, reserved }),
    acquire(length: number) {
      if (Date.now() - windowStart >= 60_000) {
        windowStart = Date.now();
        reserved = 0;
      }
      if (!Number.isSafeInteger(length) || length <= 0 || length > size) {
        counters.rejected++;
        return 413 as const;
      }
      if (counters.active >= slots || reserved + length > traffic) {
        counters.rejected++;
        return 429 as const;
      }
      reserved += length;
      counters.active++;
      counters.peak = Math.max(counters.active, counters.peak);
      let closed = false;
      return {
        count(bytes: number) {
          counters.bytes += bytes;
        },
        release(ok: boolean) {
          if (closed) return;
          closed = true;
          counters.active--;
          if (ok) counters.completed++;
          else counters.interrupted++;
        },
      };
    },
  };
}

export class IntegrityError extends Error {}

// One chunk of lookahead. A failed integrity check can never complete the HTTP Content-Length.
export async function checkedDownload(
  storage: StorageAdapter,
  key: string,
  length: number,
  sha256: string,
  signal: AbortSignal,
  count: (n: number) => void,
) {
  const { body, byteLength } = await storage.openDownload(key, signal);
  async function* chunks() {
    let seen = 0;
    let last: Uint8Array | undefined;
    const hash = createHash('sha256');
    try {
      if (byteLength !== undefined && byteLength !== length) throw new IntegrityError();
      for await (const bytes of body) {
        signal.throwIfAborted();
        if (!bytes.length) continue;
        seen += bytes.length;
        if (seen > length) throw new IntegrityError();
        hash.update(bytes);
        if (last) yield last;
        last = bytes;
      }
      if (!last || seen !== length || hash.digest('hex') !== sha256.toLowerCase())
        throw new IntegrityError();
      yield last;
    } finally {
      body.destroy();
    }
  }
  const source = chunks();
  const head = await source.next();
  if (head.done) throw new IntegrityError();
  async function* stream(first: Uint8Array) {
    try {
      count(first.length);
      yield first;
      for await (const bytes of source) {
        count(bytes.length);
        yield bytes;
      }
    } catch {
      throw new Error('Asset transfer interrupted');
    } finally {
      await source.return(undefined);
    }
  }
  return Readable.from(stream(head.value), { objectMode: false });
}
