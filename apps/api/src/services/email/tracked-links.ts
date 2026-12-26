import { sql } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import type { EmailMessageRow } from '../../db/schema.js';
import { Lru } from '../../lib/lru.js';
import { IMAGE_POSITION, STREAM_OF_KIND } from './content.js';

/**
 * Where a tracked address leads (EM-252 to EM-254): from memory when it was used lately, else by one read. Only
 * what `email_links` holds is ever answered, so it cannot be made to lead elsewhere, and its row stays as long as
 * the email database, whatever retention removes.
 */
export type TrackedLink = {
  id: string;
  /** Null for the image that counts opens. */
  url: string | null;
  databaseId: string;
  signingSecret: string;
  contentVersionId: string;
  language: string;
  variant: string;
  sendingKind: EmailMessageRow['sendingKind'];
  sendingId: string | null;
  stream: EmailMessageRow['stream'];
  /** How many tracked links its edition has (EM-255). */
  links: number;
};

const recent = new Lru<string, TrackedLink>(20_000);
/** Raised when databases are deleted or an erasure writes addresses again, so that what was being read then is not kept. */
let changes = 0;

/** EM-004: called once the deletion of an email database, or of its project, has committed, and once an erasure that wrote the address of a link again has (EM-146). */
export function forgetTrackedLinks(): void {
  changes += 1;
  recent.clear();
}

export async function trackedLink(ctx: AppContext, id: string): Promise<TrackedLink | null> {
  const known = recent.get(id);
  if (known) return known;
  const seen = changes;
  const found = await ctx.db.execute<{ url: string; position: number; language: string; variant: string; version: string; database: string; secret: string; sending_kind: TrackedLink['sendingKind']; sending_id: string | null; kind: keyof typeof STREAM_OF_KIND; links: number }>(sql`
    select l.url, l.position, l.language, l.variant, l.content_version_id as version, v.email_database_id as database, d.signing_secret as secret, v.sending_kind, v.sending_id, v.compiled -> l.variant -> l.language ->> 'kind' as kind,
      (select count(*)::int from email_links o where o.content_version_id = l.content_version_id and o.language = l.language and o.variant = l.variant and o.tracked) as links
    from email_links l join email_content_versions v on v.id = l.content_version_id join email_databases d on d.id = v.email_database_id
    where l.id = ${id} and (l.tracked or l.position = ${IMAGE_POSITION})`);
  const row = found.rows[0];
  if (!row) return null;
  const link: TrackedLink = {
    // As a header takes it: an address may be written with accents.
    id, url: row.position === IMAGE_POSITION ? null : new URL(row.url).href, databaseId: row.database, signingSecret: row.secret, contentVersionId: row.version, language: row.language, variant: row.variant,
    sendingKind: row.sending_kind, sendingId: row.sending_id, stream: STREAM_OF_KIND[row.kind], links: row.links,
  };
  if (seen === changes) recent.set(id, link);
  return link;
}
