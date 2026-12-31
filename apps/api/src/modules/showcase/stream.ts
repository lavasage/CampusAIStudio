import type { FastifyReply } from 'fastify';
import { Readable } from 'node:stream';
import type { StorageAdapter } from '@campus-ai/shared';
import { checkedDownload, type downloadBudget } from '../../adapters/storage/download.js';
export type Budget = ReturnType<typeof downloadBudget>;
export type Media = { objectKey: string; byteLength: bigint; sha256: string; contentType: string };
function bounds(range: string, length: number) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!match || (!match[1] && !match[2])) return;
  const start = match[1] ? Number(match[1]) : Math.max(0, length - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(length - 1, Number(match[2])) : length - 1;
  if (start <= end && Number.isSafeInteger(start)) return { start, end };
}
async function* slice(source: Readable, start: number, end: number) {
  let pos = 0;
  for await (const chunk of source) {
    const bytes = chunk as Buffer;
    const from = Math.max(0, start - pos),
      to = Math.min(end + 1 - pos, bytes.length);
    if (to > from) yield bytes.subarray(from, to);
    pos += bytes.length;
  }
}
export async function serve(
  storage: StorageAdapter,
  budget: Budget,
  a: Media,
  range: string | undefined,
  reply: FastifyReply,
) {
  const length = Number(a.byteLength);
  const part = range ? bounds(range, length) : undefined;
  if (range && !part)
    return reply
      .code(416)
      .header('Content-Range', 'bytes */' + length)
      .send();
  const slot = budget.acquire(length);
  if (typeof slot === 'number') return reply.code(slot).send();
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
    reply.raw.destroy();
  }, budget.timeoutMs);
  const release = () => {
    clearTimeout(timer);
    controller.abort();
    slot.release(reply.raw.writableFinished);
  };
  reply.raw.once('close', release).once('finish', release);
  try {
    const stream = await checkedDownload(
      storage,
      a.objectKey,
      length,
      a.sha256,
      controller.signal,
      slot.count,
    );
    reply
      .type(a.contentType)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Accept-Ranges', 'bytes');
    if (!part) return reply.header('Content-Length', length).send(stream);
    const { start, end } = part;
    return reply
      .code(206)
      .header('Content-Range', `bytes ${start}-${end}/${length}`)
      .header('Content-Length', end - start + 1)
      .send(Readable.from(slice(stream, start, end), { objectMode: false }));
  } catch {
    return reply.code(404).send();
  }
}
