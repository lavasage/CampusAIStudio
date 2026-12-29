import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

// N, r and p are part of the persisted encoding. Only supported work factors are accepted.
const prefix = 'scrypt$32768$8$1$';
const encoded = /^scrypt\$32768\$8\$1\$([a-f0-9]{32})\$([a-f0-9]{128})$/;
const dummy = prefix + '00'.repeat(16) + '$' + '00'.repeat(64);

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (error, key) =>
      error ? reject(error) : resolve(key),
    );
  });
}

export async function hashPassword(password: string) {
  const salt = randomBytes(16);
  const key = await derive(password, salt);
  return prefix + salt.toString('hex') + '$' + key.toString('hex');
}

export async function verifyPassword(password: string, stored?: string) {
  const match = encoded.exec(stored ?? dummy);
  if (!match) return false;
  const actual = await derive(password, Buffer.from(match[1]!, 'hex'));
  return timingSafeEqual(actual, Buffer.from(match[2]!, 'hex')) && stored !== undefined;
}
