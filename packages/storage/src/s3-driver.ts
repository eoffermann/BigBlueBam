import * as Minio from 'minio';
import type { Readable } from 'node:stream';
import type {
  ObjectStat,
  PutResult,
  StorageCapabilities,
  StorageDriver,
  StorageDriverKind,
} from './driver.js';
import { isStorageNotFoundError } from './errors.js';

export interface S3DriverOptions {
  kind: 's3' | 'local';
  endpoint: string;
  region: string;
  bucket: string;
  basePath?: string;
  accessKey: string;
  secretKey: string;
}

const LIST_PAGE = 1000;

/** MinIO-backed driver covering any S3-compatible endpoint and the bundled local
 *  MinIO. Consolidates the three ad-hoc clients (AB-2). */
export class S3Driver implements StorageDriver {
  readonly kind: StorageDriverKind;
  readonly capabilities: StorageCapabilities = {
    supportsPresignedGet: true,
    supportsPresignedPut: true,
    supportsMultipart: true,
    supportsServerSideCopy: true,
    supportsVersioning: false,
    integrityToken: 'etag',
    canServeHotMedia: true,
  };

  private readonly client: Minio.Client;
  private readonly bucket: string;
  private readonly region: string;
  private readonly basePath: string;
  private ensured = false;

  constructor(opts: S3DriverOptions) {
    this.kind = opts.kind;
    this.bucket = opts.bucket;
    this.region = opts.region;
    this.basePath = opts.basePath?.replace(/\/+$/, '') ?? '';
    const url = new URL(opts.endpoint);
    this.client = new Minio.Client({
      endPoint: url.hostname,
      port: Number(url.port) || (url.protocol === 'https:' ? 443 : 9000),
      useSSL: url.protocol === 'https:',
      accessKey: opts.accessKey,
      secretKey: opts.secretKey,
      region: opts.region,
    });
  }

  private k(key: string): string {
    return this.basePath ? `${this.basePath}/${key}` : key;
  }

  private async ensureBucket(): Promise<void> {
    if (this.ensured) return;
    if (!(await this.client.bucketExists(this.bucket))) {
      await this.client.makeBucket(this.bucket, this.region);
    }
    this.ensured = true;
  }

  async healthCheck(): Promise<{ ok: boolean; latencyMs: number; detail?: string }> {
    const start = Date.now();
    try {
      await this.client.bucketExists(this.bucket);
      return { ok: true, latencyMs: Date.now() - start };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - start, detail: (err as Error).message };
    }
  }

  async put(
    key: string,
    body: NodeJS.ReadableStream | Buffer,
    opts?: { contentType?: string; size?: number },
  ): Promise<PutResult> {
    await this.ensureBucket();
    const meta = opts?.contentType ? { 'Content-Type': opts.contentType } : undefined;
    const size = opts?.size ?? (Buffer.isBuffer(body) ? body.length : undefined);
    // minio types want a node Readable | Buffer; a NodeJS.ReadableStream at
    // runtime is a Readable, so narrow for the type checker.
    const payload = body as Buffer | Readable;
    const res = await this.client.putObject(this.bucket, this.k(key), payload, size, meta);
    // The write has succeeded once putObject resolves; nothing after this may report it failed
    // (#480). When the size is already known there is no HEAD at all, so write-only credentials
    // (an off-site bucket without GetObject) keep working. Only a stream of unknown length asks
    // storage for the stored size, and a failed HEAD there falls back to 0 instead of throwing.
    if (size !== undefined) return { key, size, integrity: res.etag };
    const stat = await this.stat(key).catch(() => null);
    return { key, size: stat?.size ?? 0, integrity: res.etag };
  }

  async getStream(
    key: string,
  ): Promise<{ stream: NodeJS.ReadableStream; contentType: string; size: number }> {
    const s = await this.client.statObject(this.bucket, this.k(key));
    const stream = await this.client.getObject(this.bucket, this.k(key));
    return {
      stream,
      contentType: s.metaData?.['content-type'] ?? 'application/octet-stream',
      size: s.size,
    };
  }

  async getRange(
    key: string,
    start: number,
    end: number,
  ): Promise<{ stream: NodeJS.ReadableStream; contentType: string; size: number; total: number }> {
    const s = await this.client.statObject(this.bucket, this.k(key));
    const length = end - start + 1;
    // MinIO getPartialObject(bucket, key, offset, length) → a stream of [offset, offset+length).
    const stream = await this.client.getPartialObject(this.bucket, this.k(key), start, length);
    return {
      stream,
      contentType: s.metaData?.['content-type'] ?? 'application/octet-stream',
      size: length,
      total: s.size,
    };
  }

  async stat(key: string): Promise<ObjectStat | null> {
    try {
      const s = await this.client.statObject(this.bucket, this.k(key));
      const contentType = s.metaData?.['content-type'];
      return {
        key,
        size: s.size,
        integrity: s.etag,
        modifiedAt: s.lastModified,
        ...(typeof contentType === 'string' ? { contentType } : {}),
      };
    } catch (err) {
      // Null means the object is positively gone. Storage trouble (outage, network, credentials)
      // is thrown, so a caller never takes an outage for a deleted file (#469).
      if (isStorageNotFoundError(err)) return null;
      throw err;
    }
  }

  async delete(key: string): Promise<void> {
    await this.client.removeObject(this.bucket, this.k(key));
  }

  presignGet(key: string, ttlSeconds: number): Promise<string> {
    return this.client.presignedGetObject(this.bucket, this.k(key), ttlSeconds);
  }

  presignPut(key: string, ttlSeconds: number): Promise<string> {
    return this.client.presignedPutObject(this.bucket, this.k(key), ttlSeconds);
  }

  /**
   * One page of at most LIST_PAGE keys after `cursor` (the last key of the previous page, without
   * the base path). The minio stream lists the whole remainder of the prefix, so it is destroyed
   * as soon as the page is full: each page costs O(page), not O(rest of the bucket) (#309, #313).
   */
  list(prefix: string, cursor?: string): Promise<{ objects: ObjectStat[]; cursor?: string }> {
    return new Promise((resolve, reject) => {
      const objects: ObjectStat[] = [];
      const fullPrefix = this.k(prefix);
      const stripLen = this.basePath ? this.basePath.length + 1 : 0;
      let settled = false;
      // startAfter is a full object name, so the base path goes back on.
      const stream = this.client.listObjectsV2(this.bucket, fullPrefix, true, cursor ? this.k(cursor) : undefined);
      const finish = (more: boolean) => {
        if (settled) return;
        settled = true;
        resolve({ objects, cursor: more ? objects[objects.length - 1]!.key : undefined });
      };
      stream.on('data', (obj) => {
        if (settled || !obj.name) return;
        objects.push({
          key: stripLen ? obj.name.slice(stripLen) : obj.name,
          size: obj.size ?? 0,
          integrity: obj.etag ?? '',
          modifiedAt: obj.lastModified ?? new Date(0),
        });
        if (objects.length >= LIST_PAGE) {
          finish(true);
          stream.destroy();
        }
      });
      stream.on('error', (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      });
      stream.on('end', () => finish(false));
    });
  }

  async copyTo(destKey: string, sourceKey: string, opts?: { ifMatch?: string }): Promise<void> {
    await this.ensureBucket();
    const conds = new Minio.CopyConditions();
    // S3 answers 412 PreconditionFailed when the source ETag no longer matches (#488).
    if (opts?.ifMatch) conds.setMatchETag(opts.ifMatch);
    await this.client.copyObject(this.bucket, this.k(destKey), `/${this.bucket}/${this.k(sourceKey)}`, conds);
  }
}
