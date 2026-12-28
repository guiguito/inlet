import { Readable } from 'node:stream';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetBucketLifecycleConfigurationCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutBucketLifecycleConfigurationCommand,
  PutObjectCommand,
  PutObjectTaggingCommand,
  S3Client,
  UploadPartCommand,
  type CompletedPart,
  type LifecycleRule,
} from '@aws-sdk/client-s3';
import type { Env } from '../env.js';

/**
 * S3-compatible object storage (section 12.6). The bundled deployment runs RustFS;
 * pointing at AWS S3 or another gateway is configuration only.
 *
 * Pending-upload expiry (FR-067, section 12.3) is a storage lifecycle rule keyed on
 * an object *tag*, not a key prefix. That choice matters: an attachment's storage key
 * is fixed when it is uploaded and never changes, which is what makes its asset URL
 * stable for life (FR-069). Binding an attachment to a submission retags the object
 * in place instead of copying it to a second prefix, so there is no window in which
 * an attachment's bytes live at a key the database does not know about.
 */

export const PENDING_TAG = { key: 'inlet-state', value: 'pending' } as const;
export const BOUND_TAG_VALUE = 'bound';
const LIFECYCLE_RULE_ID = 'inlet-expire-pending-uploads';
const ABORT_RULE_ID = 'inlet-abort-unfinished-uploads';
/** S3 takes no part under 5 MB but the last. */
const PART_BYTES = 8 * 1024 * 1024;

export type ObjectBody = { stream: Readable; contentType: string; contentLength?: number };

export class Storage {
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly expiryDays: number;

  constructor(env: Env) {
    this.bucket = env.INLET_S3_BUCKET;
    this.expiryDays = env.INLET_PENDING_UPLOAD_EXPIRY_DAYS;
    this.client = new S3Client({
      region: env.INLET_S3_REGION,
      ...(env.INLET_S3_ENDPOINT ? { endpoint: env.INLET_S3_ENDPOINT } : {}),
      forcePathStyle: env.INLET_S3_FORCE_PATH_STYLE,
      credentials: {
        accessKeyId: env.INLET_S3_ACCESS_KEY_ID,
        secretAccessKey: env.INLET_S3_SECRET_ACCESS_KEY,
      },
    });
  }

  /** The stable storage key for an attachment. Fixed at upload, never rewritten. */
  static keyFor(attachmentId: string): string {
    return `attachments/${attachmentId}.webp`;
  }

  async ensureBucket(create: boolean): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
      return;
    } catch (error) {
      if (!create) throw error;
    }
    try {
      await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
    } catch (error) {
      // Another instance may have created it between the head and the create.
      const name = (error as { name?: string }).name;
      if (name !== 'BucketAlreadyOwnedByYou' && name !== 'BucketAlreadyExists') throw error;
    }
  }

  /**
   * Installs the pending-upload expiry rule, and one that drops the parts of an upload that never
   * ended, such as a contact file whose server stopped: no object shows them and nothing else would
   * delete them. Idempotent: rules already there are left alone so a restart does not rewrite bucket
   * policy.
   *
   * Returns false when the backend rejects tag-filtered lifecycle rules, which is
   * reported at startup rather than silently ignored: without it, unreferenced
   * uploads would accumulate. A backend may refuse the second rule and keep the first.
   */
  async ensureLifecycleRule(): Promise<boolean> {
    const expire: LifecycleRule = { ID: LIFECYCLE_RULE_ID, Status: 'Enabled', Filter: { Tag: { Key: PENDING_TAG.key, Value: PENDING_TAG.value } }, Expiration: { Days: this.expiryDays } };
    const abort: LifecycleRule = { ID: ABORT_RULE_ID, Status: 'Enabled', Filter: { Prefix: '' }, AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 } };
    const days = (rule: LifecycleRule | undefined) => (rule?.Status === 'Enabled' ? (rule.Expiration?.Days ?? rule.AbortIncompleteMultipartUpload?.DaysAfterInitiation) : undefined);

    let existing: LifecycleRule[] = [];
    try {
      existing = (await this.client.send(new GetBucketLifecycleConfigurationCommand({ Bucket: this.bucket }))).Rules ?? [];
    } catch (error) {
      if ((error as { name?: string }).name !== 'NoSuchLifecycleConfiguration') return false;
    }
    const others = existing.filter((rule) => rule.ID !== LIFECYCLE_RULE_ID && rule.ID !== ABORT_RULE_ID);
    for (const desired of [[expire, abort], [expire]]) {
      if (desired.every((rule) => days(rule) === days(existing.find(({ ID }) => ID === rule.ID)))) return true;
      try {
        await this.client.send(new PutBucketLifecycleConfigurationCommand({ Bucket: this.bucket, LifecycleConfiguration: { Rules: [...others, ...desired] } }));
        return true;
      } catch {
        // Without the second rule, then.
      }
    }
    return false;
  }

  /** Uploads an object tagged pending, so the lifecycle rule owns it until it is bound. */
  async putPending(key: string, body: Buffer, contentType: string, abortSignal?: AbortSignal): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        Tagging: `${PENDING_TAG.key}=${PENDING_TAG.value}`,
      }),
      abortSignal && { abortSignal },
    );
  }

  /**
   * `putPending` for a file whose size is known only at its end: write its chunks as they come, then
   * `finish`, or `abort` and nothing is stored. One part of 8 MB at most is in memory.
   */
  openPending(key: string, contentType: string): { write: (chunk: Uint8Array) => Promise<void>; finish: () => Promise<void>; abort: () => Promise<void> } {
    const target = { Bucket: this.bucket, Key: key };
    const parts: CompletedPart[] = [];
    let uploadId: string | undefined;
    let held: Uint8Array[] = [];
    let size = 0;
    const flush = async (): Promise<void> => {
      uploadId ??= (await this.client.send(new CreateMultipartUploadCommand({ ...target, ContentType: contentType, Tagging: `${PENDING_TAG.key}=${PENDING_TAG.value}` }))).UploadId;
      const PartNumber = parts.length + 1;
      // The SDK gives each part a CRC32, and S3 then wants it again at the end.
      const { ETag, ChecksumCRC32 } = await this.client.send(new UploadPartCommand({ ...target, UploadId: uploadId, PartNumber, Body: Buffer.concat(held) }));
      parts.push({ ETag, ChecksumCRC32, PartNumber });
      [held, size] = [[], 0];
    };
    return {
      write: async (chunk) => {
        held.push(chunk);
        size += chunk.length;
        if (size >= PART_BYTES) await flush();
      },
      finish: async () => {
        if (uploadId === undefined) return this.putPending(key, Buffer.concat(held), contentType);
        if (size > 0) await flush();
        await this.client.send(new CompleteMultipartUploadCommand({ ...target, UploadId: uploadId, MultipartUpload: { Parts: parts } }));
      },
      abort: async () => {
        if (uploadId !== undefined) await this.client.send(new AbortMultipartUploadCommand({ ...target, UploadId: uploadId }));
      },
    };
  }

  /**
   * Stores an object that is not tied to a submission intent, so the pending-upload
   * lifecycle rule never applies to it. A hosted form's logo is the case: there is no
   * intent for it to expire with, and it is deleted with its hosted form instead.
   */
  async putBound(key: string, body: Buffer, contentType: string, abortSignal?: AbortSignal): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        Tagging: `${PENDING_TAG.key}=${BOUND_TAG_VALUE}`,
      }),
      abortSignal && { abortSignal },
    );
  }

  /**
   * Takes an object out of the lifecycle rule's reach. Called before the finalization
   * transaction commits: if it fails the intent stays active and the client retries,
   * and if the commit then fails the object is still tagged bound and is only ever
   * orphaned bytes, never a submission with missing screenshots.
   */
  async markBound(key: string, abortSignal?: AbortSignal): Promise<void> {
    await this.client.send(
      new PutObjectTaggingCommand({
        Bucket: this.bucket,
        Key: key,
        Tagging: { TagSet: [{ Key: PENDING_TAG.key, Value: BOUND_TAG_VALUE }] },
      }),
      abortSignal && { abortSignal },
    );
  }

  /** `abortSignal` ends the request; whoever reads the stream ends that. */
  async get(key: string, abortSignal?: AbortSignal): Promise<ObjectBody | null> {
    try {
      const result = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key }),
        abortSignal && { abortSignal },
      );
      if (!result.Body) return null;
      return {
        stream: result.Body as Readable,
        contentType: result.ContentType ?? 'application/octet-stream',
        ...(result.ContentLength !== undefined ? { contentLength: result.ContentLength } : {}),
      };
    } catch (error) {
      const name = (error as { name?: string }).name;
      if (name === 'NoSuchKey' || name === 'NotFound') return null;
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  /** DeleteObjects caps at 1000 keys per request. */
  async deleteMany(keys: string[]): Promise<void> {
    for (let i = 0; i < keys.length; i += 1000) {
      const batch = keys.slice(i, i + 1000);
      if (batch.length === 0) continue;
      await this.client.send(
        new DeleteObjectsCommand({
          Bucket: this.bucket,
          Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true },
        }),
      );
    }
  }

  destroy(): void {
    this.client.destroy();
  }
}
