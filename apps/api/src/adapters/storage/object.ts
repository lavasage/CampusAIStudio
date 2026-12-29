import { createHash } from 'node:crypto';
import type { StorageObjectVerification } from '@campus-ai/shared';

export function objectSegments(key: string): string[] {
  const parts = key.split('/');
  // Use the same key on POSIX, Windows (including NTFS streams/devices) and S3.
  if (
    parts.some(
      (part) =>
        !part ||
        /[. ]$/.test(part) ||
        /[<>:"\\|?*]/.test(part) ||
        Array.from(part).some((char) => char.charCodeAt(0) < 32) ||
        /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part),
    )
  ) {
    throw new Error('Invalid storage object key');
  }
  return parts;
}

export function checkExpiry(seconds: number): void {
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 604_800) {
    throw new RangeError('Signed URL lifetime must be 1 to 604800 whole seconds');
  }
}

export function missingObject(key: string): StorageObjectVerification {
  return { key, exists: false, readable: false, byteLength: 0, sha256: '' };
}

export async function verifyBytes(
  key: string,
  bytes: AsyncIterable<Uint8Array>,
  contentType?: string,
): Promise<StorageObjectVerification> {
  const hash = createHash('sha256');
  let byteLength = 0;
  for await (const chunk of bytes) {
    hash.update(chunk);
    byteLength += chunk.byteLength;
  }
  return { key, exists: true, readable: true, byteLength, sha256: hash.digest('hex'), contentType };
}
