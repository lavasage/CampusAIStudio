/**
 * 独立文件存储适配器契约（DEC-003 要求 4）
 * 统一上传、下载、预签名 URL、删除与文件完整性校验，支持本地磁盘与 S3/MinIO 切换。
 */

export type StorageProviderKind = 'local' | 's3';

export interface StoragePutInput {
  key: string;
  body: Uint8Array;
  contentType: string;
  metadata?: Record<string, string>;
  signal?: AbortSignal;
}

export interface StorageObjectVerification {
  key: string;
  exists: boolean;
  readable: boolean;
  byteLength: number;
  sha256: string;
  contentType?: string;
}

export interface StorageAdapter {
  readonly provider: StorageProviderKind;
  upload(input: StoragePutInput): Promise<StorageObjectVerification>;
  openDownload(
    key: string,
    signal: AbortSignal,
  ): Promise<{
    body: AsyncIterable<Uint8Array> & { destroy(): void };
    byteLength?: number;
  }>;
  download(key: string): Promise<Uint8Array>;
  getPresignedUrl(key: string, expiresInSeconds: number): Promise<string>;
  delete(key: string): Promise<void>;
  verifyObject(key: string): Promise<StorageObjectVerification>;
}
