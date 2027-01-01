import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { StorageAdapter, StoragePutInput } from '@campus-ai/shared';
import { checkExpiry, missingObject, objectSegments, verifyBytes } from './object.js';

export const LOCAL_DOWNLOAD_PATH = '/api/v1/storage/local';
const processSigningKey = randomBytes(32);

export function isMissingFile(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

interface LocalOptions {
  root: string;
  signingKey?: string;
  baseUrl?: string;
}
const metadataDirectory = '.cais-object-metadata';
async function atomicWrite(path: string, bytes: Uint8Array, signal?: AbortSignal) {
  const temporary = join(dirname(path), '.' + randomUUID() + '.upload');
  await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600, signal }).catch(async (error) => {
    if (error.code !== 'EEXIST') await rm(temporary, { force: true });
    throw error;
  });
  try {
    signal?.throwIfAborted();
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export class LocalStorageAdapter implements StorageAdapter {
  readonly provider = 'local';
  private readonly root: string;
  readonly #signingKey: string | Buffer;
  private readonly baseUrl: string;

  constructor(options: LocalOptions) {
    this.root = resolve(options.root);
    this.#signingKey = options.signingKey || processSigningKey;
    this.baseUrl = options.baseUrl ?? 'http://127.0.0.1:48150';
  }

  private async objectPath(key: string, createParents = false, metadata = false): Promise<string> {
    const segments = objectSegments(key);
    if (segments[0]!.toLowerCase() === metadataDirectory)
      throw new Error('Invalid storage object key');
    const parts = metadata
      ? [metadataDirectory, createHash('sha256').update(key).digest('hex')]
      : segments;
    const target = join(this.root, ...parts);
    let path = this.root;
    if (createParents) await mkdir(path, { recursive: true });
    for (const part of parts) {
      const parent = await lstat(path);
      if (!parent.isDirectory() || parent.isSymbolicLink()) {
        throw new Error('Invalid storage directory');
      }
      path = join(path, part);
      if (createParents && path !== target) {
        await mkdir(path, { recursive: true });
      }
    }
    const entry = await lstat(path).catch((error: unknown) => {
      if (!isMissingFile(error)) throw error;
    });
    if (entry?.isSymbolicLink()) throw new Error('Storage object is a symbolic link');
    return path;
  }

  async upload(input: StoragePutInput) {
    const path = await this.objectPath(input.key, true);
    if (input.metadata)
      await atomicWrite(
        await this.objectPath(input.key, true, true),
        Buffer.from(JSON.stringify(input.metadata)),
        input.signal,
      );
    else await this.removeMetadata(input.key);
    await atomicWrite(path, input.body, input.signal);
    return { ...(await this.verifyObject(input.key)), contentType: input.contentType };
  }

  async openDownload(key: string, signal: AbortSignal) {
    const file = await open(await this.objectPath(key), 'r');
    try {
      const stat = await file.stat();
      if (!stat.isFile()) throw new Error('Invalid storage object');
      signal.throwIfAborted();
      return { body: file.createReadStream({ signal }), byteLength: stat.size };
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  async download(key: string) {
    return readFile(await this.objectPath(key));
  }

  async delete(key: string): Promise<void> {
    try {
      await rm(await this.objectPath(key), { force: true });
      await this.removeMetadata(key);
    } catch (error) {
      if (!isMissingFile(error)) throw error;
    }
  }
  private async removeMetadata(key: string) {
    try {
      await rm(await this.objectPath(key, false, true), { force: true });
    } catch (error) {
      if (!isMissingFile(error)) throw error;
    }
  }
  async readMetadata(key: string): Promise<Record<string, string> | undefined> {
    try {
      return JSON.parse(await readFile(await this.objectPath(key, false, true), 'utf8'));
    } catch (error) {
      if (!isMissingFile(error)) throw error;
    }
  }

  async verifyObject(key: string) {
    try {
      const path = await this.objectPath(key);
      const stat = await lstat(path);
      if (!stat.isFile()) return missingObject(key);
      try {
        return await verifyBytes(key, createReadStream(path));
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EACCES' && code !== 'EPERM') throw error;
        return { key, exists: true, readable: false, byteLength: stat.size, sha256: '' };
      }
    } catch (error) {
      if (isMissingFile(error)) return missingObject(key);
      throw error;
    }
  }

  private signature(key: string, expires: string): Buffer {
    return createHmac('sha256', this.#signingKey)
      .update(`GET\n${LOCAL_DOWNLOAD_PATH}\n${expires}\n${key}`)
      .digest();
  }

  async getPresignedUrl(key: string, expiresInSeconds: number) {
    objectSegments(key);
    checkExpiry(expiresInSeconds);
    const expires = String(Math.floor(Date.now() / 1000) + expiresInSeconds);
    const url = new URL(LOCAL_DOWNLOAD_PATH, this.baseUrl);
    url.search = new URLSearchParams({
      key,
      expires,
      signature: this.signature(key, expires).toString('hex'),
    }).toString();
    return url.href;
  }

  verifyPresignedUrl(input: string): string | undefined {
    const url = new URL(input, this.baseUrl);
    const key = url.searchParams.get('key');
    const expires = url.searchParams.get('expires') ?? '';
    const signature = url.searchParams.get('signature') ?? '';
    if (
      url.pathname !== LOCAL_DOWNLOAD_PATH ||
      !key ||
      !/^\d+$/.test(expires) ||
      !Number.isSafeInteger(Number(expires)) ||
      Number(expires) <= Math.floor(Date.now() / 1000) ||
      !/^[a-f0-9]{64}$/.test(signature)
    )
      return undefined;
    return timingSafeEqual(Buffer.from(signature, 'hex'), this.signature(key, expires))
      ? key
      : undefined;
  }
}
