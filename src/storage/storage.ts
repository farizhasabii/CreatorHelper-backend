import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { AppConfig } from '../config.js';

export const ALLOWED_VIDEO_MIME_TYPES = new Set([
  'video/mp4',
  'video/quicktime',
]);

export function extensionForVideoMime(mimeType: string): 'mp4' | 'mov' {
  return mimeType === 'video/quicktime' ? 'mov' : 'mp4';
}

export function buildVideoStorageKey(
  userId: string,
  mediaAssetId: string,
  mimeType: string
): string {
  const safeUser = userId.replace(/[^a-zA-Z0-9-]/g, '');
  const safeAsset = mediaAssetId.replace(/[^a-zA-Z0-9-]/g, '');
  const ext = extensionForVideoMime(mimeType);
  return `videos/${safeUser}/${safeAsset}.${ext}`;
}

export function isValidMp4OrMovHeader(header: Buffer): boolean {
  // ISO Base Media File Format (MP4 / QuickTime MOV) starts with 4-byte size + "ftyp"
  if (header.length < 12) return false;
  return header.subarray(4, 8).toString('ascii') === 'ftyp';
}

export interface UploadTarget {
  uploadUrl: string;
  headers: Record<string, string>;
}

export interface StorageAdapter {
  readonly driver: 'local' | 's3';
  createUploadUrl(params: {
    mediaAssetId: string;
    storageKey: string;
    mimeType: string;
    sizeBytes: number;
  }): Promise<UploadTarget>;
  writeLocalStream?(
    storageKey: string,
    stream: Readable,
    maxBytes: number
  ): Promise<number>;
  uploadBuffer(
    storageKey: string,
    buffer: Buffer,
    mimeType: string
  ): Promise<number>;
  exists(storageKey: string): Promise<{ exists: boolean; sizeBytes?: number }>;
  getPresignedReadUrl(
    storageKey: string,
    expiresSeconds?: number
  ): Promise<string>;
  getReadStream(storageKey: string): Promise<Readable>;
  delete(storageKey: string): Promise<void>;
  checkHealth?(): Promise<{ ok: boolean; code?: string }>;
}

export function resolveSafeLocalPath(rootDir: string, storageKey: string): string {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, storageKey);
  if (
    resolvedTarget !== resolvedRoot &&
    !resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`)
  ) {
    throw new Error('Invalid storage key path');
  }
  return resolvedTarget;
}

export class LocalStorageAdapter implements StorageAdapter {
  readonly driver = 'local' as const;
  private readonly rootDir: string;
  private readonly backendPublicUrl: string;

  constructor(rootDir: string, backendPublicUrl: string) {
    this.rootDir = path.resolve(rootDir);
    this.backendPublicUrl = backendPublicUrl.replace(/\/+$/, '');
  }

  async createUploadUrl(params: {
    mediaAssetId: string;
    storageKey: string;
    mimeType: string;
    sizeBytes: number;
  }): Promise<UploadTarget> {
    return {
      uploadUrl: `${this.backendPublicUrl}/api/v1/media/${encodeURIComponent(params.mediaAssetId)}/upload`,
      headers: {
        'Content-Type': params.mimeType,
      },
    };
  }

  async writeLocalStream(
    storageKey: string,
    stream: Readable,
    maxBytes: number
  ): Promise<number> {
    const targetPath = resolveSafeLocalPath(this.rootDir, storageKey);
    await mkdir(path.dirname(targetPath), { recursive: true });
    const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;

    let totalBytes = 0;
    let headerBuf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let headerChecked = false;

    const validator = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        totalBytes += chunk.length;
        if (totalBytes > maxBytes) {
          cb(new Error(`Video exceeds ${maxBytes} byte limit`));
          return;
        }
        if (!headerChecked) {
          headerBuf = Buffer.concat([headerBuf, chunk]);
          if (headerBuf.length >= 12) {
            headerChecked = true;
            if (!isValidMp4OrMovHeader(headerBuf)) {
              cb(new Error('Invalid video file header (expected MP4 or MOV)'));
              return;
            }
          }
        }
        cb(null, chunk);
      },
      flush(cb) {
        if (!headerChecked) {
          cb(new Error('Video file is too small or empty'));
          return;
        }
        cb();
      },
    });

    try {
      await pipeline(stream, validator, createWriteStream(tmpPath));
      await rename(tmpPath, targetPath);
      return totalBytes;
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async uploadBuffer(
    storageKey: string,
    buffer: Buffer,
    _mimeType: string
  ): Promise<number> {
    if (!isValidMp4OrMovHeader(buffer)) {
      throw new Error('Invalid video file header (expected MP4 or MOV ftyp atom)');
    }
    const targetPath = resolveSafeLocalPath(this.rootDir, storageKey);
    await mkdir(path.dirname(targetPath), { recursive: true });
    const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
    try {
      await writeFile(tmpPath, buffer);
      await rename(tmpPath, targetPath);
      return buffer.length;
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async exists(
    storageKey: string
  ): Promise<{ exists: boolean; sizeBytes?: number }> {
    const targetPath = resolveSafeLocalPath(this.rootDir, storageKey);
    try {
      const info = await stat(targetPath);
      return { exists: info.isFile(), sizeBytes: info.size };
    } catch {
      return { exists: false };
    }
  }

  async getPresignedReadUrl(): Promise<string> {
    throw new Error(
      'Local storage cannot generate public HTTPS URLs for Instagram Reels. Switch STORAGE_DRIVER=s3 (Cloudflare R2 or Supabase Storage).'
    );
  }

  async getReadStream(storageKey: string): Promise<Readable> {
    const targetPath = resolveSafeLocalPath(this.rootDir, storageKey);
    return createReadStream(targetPath);
  }

  async delete(storageKey: string): Promise<void> {
    const targetPath = resolveSafeLocalPath(this.rootDir, storageKey);
    await rm(targetPath, { force: true });
  }
}

export class S3StorageAdapter implements StorageAdapter {
  readonly driver = 's3' as const;
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(config: AppConfig) {
    if (
      !config.s3Bucket ||
      !config.s3AccessKeyId ||
      !config.s3SecretAccessKey
    ) {
      throw new Error(
        'STORAGE_DRIVER=s3 requires S3_BUCKET, S3_ACCESS_KEY_ID, and S3_SECRET_ACCESS_KEY'
      );
    }

    this.bucket = config.s3Bucket;
    this.client = new S3Client({
      region: config.s3Region,
      endpoint: config.s3Endpoint,
      forcePathStyle: config.s3ForcePathStyle,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      credentials: {
        accessKeyId: config.s3AccessKeyId,
        secretAccessKey: config.s3SecretAccessKey,
      },
    });
  }

  async createUploadUrl(params: {
    mediaAssetId: string;
    storageKey: string;
    mimeType: string;
    sizeBytes: number;
  }): Promise<UploadTarget> {
    const cmd = new PutObjectCommand({
      Bucket: this.bucket,
      Key: params.storageKey,
      ContentType: params.mimeType,
    });
    const uploadUrl = await getSignedUrl(this.client, cmd, { expiresIn: 900 });
    return {
      uploadUrl,
      headers: {
        'Content-Type': params.mimeType,
      },
    };
  }

  async uploadBuffer(
    storageKey: string,
    buffer: Buffer,
    mimeType: string
  ): Promise<number> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: storageKey,
        Body: buffer,
        ContentType: mimeType,
      })
    );
    return buffer.length;
  }

  async exists(
    storageKey: string
  ): Promise<{ exists: boolean; sizeBytes?: number }> {
    try {
      const res = await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: storageKey })
      );
      return { exists: true, sizeBytes: res.ContentLength };
    } catch {
      return { exists: false };
    }
  }

  async getPresignedReadUrl(
    storageKey: string,
    expiresSeconds = 1800
  ): Promise<string> {
    const cmd = new GetObjectCommand({
      Bucket: this.bucket,
      Key: storageKey,
    });
    return getSignedUrl(this.client, cmd, { expiresIn: expiresSeconds });
  }

  async getReadStream(storageKey: string): Promise<Readable> {
    const res = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: storageKey })
    );
    if (!res.Body) {
      throw new Error('Storage object returned empty body');
    }
    return res.Body as Readable;
  }

  async delete(storageKey: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: storageKey })
    );
  }

  async checkHealth(): Promise<{ ok: boolean; code?: string }> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
      return { ok: true };
    } catch (err) {
      const e = err as {
        name?: string;
        Code?: string;
        $metadata?: { httpStatusCode?: number };
      };
      const code =
        e.Code ||
        e.name ||
        (e.$metadata?.httpStatusCode
          ? `HTTP_${e.$metadata.httpStatusCode}`
          : 'S3_ERROR');
      return { ok: false, code };
    }
  }
}

export function createStorageAdapter(config: AppConfig): StorageAdapter {
  if (config.storageDriver === 's3') {
    return new S3StorageAdapter(config);
  }
  return new LocalStorageAdapter(config.localUploadDir, config.backendPublicUrl);
}
