import { GetObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { sql } from 'drizzle-orm';
import { TEST_BUCKET, TEST_ENV } from './config.js';
import type { Harness } from './harness.js';

const connect = () => new S3Client({ endpoint: TEST_ENV.INLET_S3_ENDPOINT, region: TEST_ENV.INLET_S3_REGION, forcePathStyle: true, credentials: { accessKeyId: TEST_ENV.INLET_S3_ACCESS_KEY_ID, secretAccessKey: TEST_ENV.INLET_S3_SECRET_ACCESS_KEY } });

async function keysUnder(s3: S3Client, Prefix: string): Promise<string[]> {
  const keys: string[] = [];
  for (let ContinuationToken: string | undefined, more = true; more; more = ContinuationToken !== undefined) {
    const page = await s3.send(new ListObjectsV2Command({ Bucket: TEST_BUCKET, Prefix, ContinuationToken }));
    ContinuationToken = page.NextContinuationToken;
    keys.push(...(page.Contents ?? []).map(({ Key }) => Key!));
  }
  return keys;
}

/** Every object of the storage: what tests before this one left there. */
export async function storedKeys(): Promise<Set<string>> {
  const s3 = connect();
  const keys = new Set(await keysUnder(s3, ''));
  s3.destroy();
  return keys;
}

/**
 * Where any of these texts is left (EM-146, hub section 12): every column of every table of PostgreSQL, whatever a later piece
 * adds, every object of the email databases, and the event store. Answers `table: row` for each find. With `earlier`
 * (`storedKeys`), every object of the storage but those, whoever wrote it.
 */
export async function findPerson(h: Harness, needles: readonly string[], earlier?: ReadonlySet<string>): Promise<string[]> {
  const found: string[] = [];
  const patterns = needles.map((needle) => `%${needle.replace(/[\\%_]/g, '\\$&')}%`);
  const tables = await h.ctx.db.execute<{ name: string }>(sql`select relname as name from pg_class where relkind in ('r', 'p') and not relispartition and relnamespace = 'public'::regnamespace order by 1`);
  for (const { name } of tables.rows) {
    const rows = await h.ctx.db.execute<{ row: string }>(sql`select to_jsonb(t)::text as row from ${sql.identifier(name)} t where to_jsonb(t)::text ilike any(${sql.param(patterns)}::text[])`);
    found.push(...rows.rows.map(({ row }) => `${name}: ${row}`));
  }
  const s3 = connect();
  const databases = await h.ctx.db.execute<{ id: string }>(sql`select id from email_databases`);
  for (const prefix of earlier ? [''] : databases.rows.map(({ id }) => `email/${id}/`)) {
    for (const Key of await keysUnder(s3, prefix)) {
      if (earlier?.has(Key)) continue;
      const text = (await (await s3.send(new GetObjectCommand({ Bucket: TEST_BUCKET, Key }))).Body!.transformToString()).toLowerCase();
      if (needles.some((needle) => text.includes(needle.toLowerCase()))) found.push(`object: ${Key}`);
    }
  }
  s3.destroy();
  if (h.ctx.eventStore?.readySinceStart) {
    const rows = await h.ctx.eventStore.query<{ row: string }>(`SELECT toJSONString(tuple(*)) AS row FROM email_events WHERE multiSearchAnyCaseInsensitive(toJSONString(tuple(*)), {needles:Array(String)})`, { needles: [...needles] });
    found.push(...rows.map(({ row }) => `event store: ${row}`));
  }
  return found;
}
