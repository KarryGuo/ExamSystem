import { createHmac, createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { env } from './env.js';

/**
 * 对象存储适配器：local 仅用于开发/测试；s3 用于云对象存储或 MinIO。
 * 业务代码只依赖该接口，切换驱动不改业务。
 */
export interface StorageDriver {
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  get(key: string): Promise<Buffer>;
  signedUrl(key: string, filename: string, ttlSec?: number): Promise<string>;
}

class LocalDriver implements StorageDriver {
  private root: string;

  constructor(root: string) {
    this.root = root;
  }

  private path(key: string): string {
    const safe = key.replace(/\.\./g, '_');
    return join(this.root, safe);
  }

  async put(key: string, body: Buffer): Promise<void> {
    const p = this.path(key);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, body);
  }

  async get(key: string): Promise<Buffer> {
    return readFile(this.path(key));
  }

  async signedUrl(key: string, filename: string, ttlSec = 300): Promise<string> {
    const expires = Math.floor(Date.now() / 1000) + ttlSec;
    const sig = signLocal(key, expires);
    const qs = new URLSearchParams({ key, filename, expires: String(expires), sig });
    return `${env.publicBaseUrl}/api/v1/files/download?${qs.toString()}`;
  }
}

export function signLocal(key: string, expires: number): string {
  return createHmac('sha256', env.appEncryptionKey).update(`${key}|${expires}`).digest('hex');
}

export function verifyLocal(key: string, expires: number, sig: string): boolean {
  if (expires < Math.floor(Date.now() / 1000)) return false;
  return signLocal(key, expires) === sig;
}

class S3Driver implements StorageDriver {
  private client: any;
  private presignClient: any;
  private presigner: any;
  private bucket: string;

  constructor() {
    this.bucket = env.s3.bucket;
  }

  private async init() {
    if (this.client) return;
    const { S3Client } = await import('@aws-sdk/client-s3');
    const credentials = env.s3.accessKeyId
      ? { accessKeyId: env.s3.accessKeyId, secretAccessKey: env.s3.secretAccessKey }
      : undefined;
    this.client = new S3Client({
      region: env.s3.region || 'us-east-1',
      endpoint: env.s3.endpoint || undefined,
      forcePathStyle: Boolean(env.s3.endpoint),
      credentials,
    });
    // 容器内访问 MinIO 用内部域名，浏览器下载需要外部可达域名：
    // 预签名客户端单独指向 publicEndpoint，保证签名 Host 与浏览器请求一致。
    this.presignClient =
      env.s3.publicEndpoint && env.s3.publicEndpoint !== env.s3.endpoint
        ? new S3Client({
            region: env.s3.region || 'us-east-1',
            endpoint: env.s3.publicEndpoint,
            forcePathStyle: true,
            credentials,
          })
        : this.client;
    const { getSignedUrl } = await import('@aws-sdk/s3-request-presigner');
    this.presigner = getSignedUrl;
  }

  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    await this.init();
    const { PutObjectCommand } = await import('@aws-sdk/client-s3');
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        ServerSideEncryption: 'AES256',
      }),
    );
  }

  async get(key: string): Promise<Buffer> {
    await this.init();
    const { GetObjectCommand } = await import('@aws-sdk/client-s3');
    const res = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    const chunks: Uint8Array[] = [];
    for await (const chunk of res.Body as AsyncIterable<Uint8Array>) chunks.push(chunk);
    return Buffer.concat(chunks);
  }

  async signedUrl(key: string, filename: string, ttlSec = 300): Promise<string> {
    await this.init();
    const { GetObjectCommand } = await import('@aws-sdk/client-s3');
    return this.presigner(
      this.presignClient,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ResponseContentDisposition: `attachment; filename="${encodeURIComponent(filename)}"`,
      }),
      { expiresIn: ttlSec },
    );
  }
}

let driver: StorageDriver | null = null;

export function storage(): StorageDriver {
  if (!driver) {
    driver = env.storageDriver === 's3' ? new S3Driver() : new LocalDriver(env.storageLocalDir);
  }
  return driver;
}

export function contentKey(schoolId: string, sha256: string): string {
  return `${schoolId}/${sha256.slice(0, 2)}/${sha256}`;
}

export function sha256Of(body: Buffer): string {
  return createHash('sha256').update(body).digest('hex');
}
