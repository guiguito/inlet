import { eq, sql } from 'drizzle-orm';
import { SUPPORT_WEBHOOK_EVENTS, WEBHOOK_LIMITS } from '@inlet/shared/email';
import { supportDatabases, supportWebhookDeliveries, supportWebhookEndpoints } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import { webhooksOf } from '../email/webhooks.js';
import type { WebhookKind } from '../email/webhook-sender.js';
import { recordSupportActivity } from './activity.js';
import { emailMayLeave } from './hold.js';
import { announceActivity } from './notices.js';
import { inDatabase } from './timeline.js';

/** The outbound webhooks of a support database (SU-133, Foundations FD-034), by what those of Email are made of. What they are told is in `webhook-events.ts`. */

export const SUPPORT_WEBHOOKS: WebhookKind = {
  endpoints: 'support_webhook_endpoints',
  deliveries: 'support_webhook_deliveries',
  databaseId: 'support_database_id',
  secrets: { current: 'supportWebhookSecret', previous: 'supportWebhookPreviousSecret' },
  // Section 11: until the support database is released, and the email database it is linked to.
  released: (hold) => emailMayLeave({ env: { INLET_EMAIL_HOLD: hold } }, sql`e.support_database_id`),
  // As every write (timeline.ts), and without a wait: a deletion holds the endpoints for as long as its cascade lasts, and each answer that
  // waited to be written would hold one of the connections of the process. It is of an endpoint that is going.
  writable: sql`exists (select 1 from support_databases b where b.id = e.support_database_id for key share skip locked)`,
  disabled: async (tx, { id, databaseId, name }, { since, status }) => {
    const activityId = await recordSupportActivity(tx, { databaseId, kind: 'webhook_disabled', principal: null, subjectId: id, details: { name, since: since.toISOString(), status } });
    await announceActivity(tx, databaseId, 'support_webhook_disabled', activityId);
  },
};

export const supportWebhooks = webhooksOf({
  endpoints: supportWebhookEndpoints,
  deliveries: supportWebhookDeliveries,
  database: { column: supportWebhookEndpoints.supportDatabaseId, field: 'supportDatabaseId' },
  secrets: SUPPORT_WEBHOOKS.secrets,
  events: SUPPORT_WEBHOOK_EVENTS,
  later: {},
  inDatabase,
  countAlone: (tx, databaseId) => tx.select({ id: supportDatabases.id }).from(supportDatabases).where(eq(supportDatabases.id, databaseId)).for('no key update'),
  tooMany: () => apiError('support_limit_reached', `A support database has at most ${WEBHOOK_LIMITS.endpoints} webhooks. Delete one first.`),
  record: recordSupportActivity,
});
