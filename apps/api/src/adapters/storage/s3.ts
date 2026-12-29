import { Readable } from 'node:stream';
import {
  type S3Client,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { StorageAdapter, StoragePutInput } from '@campus-ai/shared';
import { checkExpiry, missingObject, objectSegments, verifyBytes } from './object.js';

function isMissingKey(error: unknown): boolean {
  const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e?.$metadata?.httpStatusCode === undefined
    ? e?.name === 'NoSuchKey'
    : e.$metadata.httpStatusCode === 404 && e.name !== 'NoSuchBucket';
}

export class S3StorageAdapter implements StorageAdapter {
  readonly provider = 's3';
  constructor(
    private readonly client: S3Client,
    private readonly bucket: string,
  ) {}

  private object(key: string) {
    objectSegments(key);
    return { Bucket: this.bucket, Key: key };
  }

  async upload(input: StoragePutInput) {
    await this.client.send(
      new PutObjectCommand({
        ...this.object(input.key),
        Body: input.body,
        ContentType: input.contentType,
        Metadata: input.metadata,
      }),
      { abortSignal: input.signal },
    );
    return this.verifyObject(input.key);
  }

  private async get(key: string, signal?: AbortSignal) {
    const response = await this.client.send(new GetObjectCommand(this.object(key)), {
      abortSignal: signal,
    });
    if (!response.Body) throw new Error('S3 returned no object body');
    return {
      body: response.Body,
      contentType: response.ContentType,
      contentLength: response.ContentLength,
    };
  }

  async openDownload(key: string, signal: AbortSignal) {
    try {
      const { body, contentLength } = await this.get(key, signal);
      return {
        body: Readable.fromWeb(body.transformToWebStream(), { signal }),
        byteLength: contentLength,
      };
    } catch (error) {
      if (isMissingKey(error)) throw Object.assign(new Error('Object missing'), { code: 'ENOENT' });
      throw error;
    }
  }

  async download(key: string) {
    const { body } = await this.get(key);
    return body.transformToByteArray();
  }

  async getPresignedUrl(key: string, expiresInSeconds: number) {
    checkExpiry(expiresInSeconds);
    return getSignedUrl(this.client, new GetObjectCommand(this.object(key)), {
      expiresIn: expiresInSeconds,
    });
  }

  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand(this.object(key)));
  }

  async verifyObject(key: string) {
    let object;
    try {
      object = await this.get(key);
    } catch (error) {
      if (isMissingKey(error)) return missingObject(key);
      if ((error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode !== 403)
        throw error;
      // HEAD can confirm existence after a denied GET. It cannot attest to the bytes.
      try {
        const head = await this.client.send(new HeadObjectCommand(this.object(key)));
        if (
          head.ContentLength === undefined ||
          !Number.isSafeInteger(head.ContentLength) ||
          head.ContentLength < 0
        ) {
          throw new Error('S3 returned no valid object length');
        }
        return {
          key,
          exists: true,
          readable: false,
          byteLength: head.ContentLength,
          sha256: '',
          contentType: head.ContentType,
        };
      } catch (headError) {
        if (isMissingKey(headError)) return missingObject(key);
        throw headError;
      }
    }
    const { body, contentType, contentLength } = object;
    const verified = await verifyBytes(
      key,
      Readable.fromWeb(body.transformToWebStream()),
      contentType,
    );
    if (contentLength !== undefined && contentLength !== verified.byteLength)
      throw new Error('S3 object length does not match its body');
    return verified;
  }
}
