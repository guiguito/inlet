import { sql } from 'drizzle-orm';
import type { Harness } from './harness.js';
import { signFakeEvent, type FakeEvent } from './fake-provider.js';
import { FAKE_SECRET, settleEvents } from './mail.js';

/** Events of the fake provider, posted as it posts them and processed. */
export function fakeEvents(h: () => Harness, connectionId: () => string) {
  let n = 0;
  const event = (type: string, reference: string, more: FakeEvent = {}): FakeEvent => ({ id: `evt-${(n += 1)}`, type: type as never, reference, ...more });
  const post = async (events: FakeEvent[]) => {
    const payload = JSON.stringify(events);
    const answer = await h().app.inject({ method: 'POST', url: `/v1/email-provider-events/${connectionId()}`, headers: { 'content-type': 'application/json', ...signFakeEvent(FAKE_SECRET, payload) }, payload });
    if (answer.statusCode !== 200) throw new Error(`${answer.statusCode}: ${answer.body}`);
  };
  const happens = async (...events: FakeEvent[]) => {
    if (events.length > 0) await post(events);
    await settleEvents(h().ctx);
  };
  return { event, post, happens };
}

/**
 * What the events of the messages say, each message once for an outcome, whatever came twice or late (EM-101, EM-103). It reads neither
 * the messages' own columns nor `figuresOf`, so that it is another opinion than the counters'.
 */
export async function recountEvents(h: Harness, where = sql`true`): Promise<Record<string, number>> {
  const rows = await h.ctx.db.execute<Record<string, number>>(sql`
    with said as (
      select e.message_id, bool_or(e.type in ('accepted', 'delivered', 'bounced', 'suppressed', 'complained', 'opened', 'clicked') or (e.type = 'failed' and m.accepted_at is not null)) as accepted, bool_or(e.type in ('delivered', 'complained', 'opened', 'clicked')) as delivered,
        bool_or(e.type = 'bounced' and e.bounce_class = 'hard') as hard, bool_or(e.type = 'bounced') as bounced, bool_or(e.type = 'complained') as complained
      from email_message_events e join email_messages m on m.id = e.message_id where ${where} group by e.message_id)
    select count(*) filter (where accepted)::int as accepted, count(*) filter (where delivered)::int as delivered, count(*) filter (where hard)::int as "bouncedHard", count(*) filter (where bounced and not hard)::int as "bouncedSoft", count(*) filter (where complained)::int as complained from said`);
  return rows.rows[0]!;
}
