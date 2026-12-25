import { describe, expect, it } from 'vitest';
import { connectEmail } from './email-harness.js';

/** What is done with an issue or a campaign (Email PRD 8.3 "Sending", EM-150, EM-151, EM-156). */

/** Those that make mail leave for many: all destructive, and each demands its number but three, whose routes ask for none. */
const COUNTED = ['send_email_sending', 'schedule_email_sending', 'update_scheduled_email_sending', 'confirm_email_sending', 'release_email_wave', 'retry_email_sending_failures'];
const UNCOUNTED = ['resume_email_sending', 'choose_email_variant'];

describe('the sending tools', () => {
  it('that send to many are destructive and demand the number; the others say what they are', async () => {
    const tools = await (await connectEmail()).tools();
    const required = (name: string) => (tools.get(name)!.inputSchema as { required?: string[] }).required ?? [];
    for (const name of [...COUNTED, ...UNCOUNTED]) expect(tools.get(name)?.annotations, name).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    for (const name of [...COUNTED, ...UNCOUNTED]) expect(tools.get(name)!.description, name).toContain('key_sending_disabled');
    for (const name of COUNTED) expect(required(name), name).toContain('confirmRecipientCount');
    for (const name of COUNTED.slice(0, 4)) expect(required(name), name).toContain('revision');
    for (const name of ['release_email_wave', 'hold_email_wave']) expect(required(name), name).toContain('wave');
    expect(tools.get('stop_email_sending')?.annotations?.destructiveHint).toBe(true);
    for (const name of ['unschedule_email_sending', 'hold_email_wave', 'pause_email_sending', 'follow_up_email_sending']) expect(tools.get(name)?.annotations, name).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(tools.get('preflight_email_sending')?.annotations?.readOnlyHint).toBe(true);
    // Which a person alone may say, so no tool takes it.
    for (const [name, { inputSchema }] of tools) for (const field of ['hadLeft', 'promotesNothing', 'capExempt']) expect(inputSchema.properties ?? {}, name).not.toHaveProperty(field);
    // What each may answer in place of leaving, and what that waits for.
    for (const name of ['schedule_email_sending', 'confirm_email_sending', 'resume_email_sending']) expect(tools.get(name)!.description, name).toContain('held');
    for (const name of ['get_email_campaign', 'get_newsletter_issue', 'list_email_campaigns', 'list_newsletter_issues']) expect(tools.get(name)!.description, name).toMatch(/restored_from_backup.*only a person can say/);
  });

  it('make the requests of the API', async () => {
    const { calls, call } = await connectEmail({ 'GET …/campaigns/cmp_1?body=markdown': { nextWave: { number: 2 } } });
    const confirmed = { sendingId: 'cmp_1', revision: 3, confirmRecipientCount: 40 };
    await call('preflight_email_sending', { sendingId: 'iss_1', of: 'version' });
    await call('send_email_sending', confirmed);
    await call('schedule_email_sending', { ...confirmed, local: '2027-01-31T09:00', timezone: 'Europe/Paris' });
    await call('update_scheduled_email_sending', confirmed);
    await call('unschedule_email_sending', { sendingId: 'cmp_1' });
    await call('confirm_email_sending', confirmed);
    await call('release_email_wave', { sendingId: 'cmp_1', wave: 2, people: 10, confirmRecipientCount: 10 });
    await call('pause_email_sending', { sendingId: 'cmp_1' });
    await call('resume_email_sending', { sendingId: 'cmp_1' });
    await call('resume_email_sending', { sendingId: 'iss_1', until: '2027-01-31T09:00:00Z', revision: 4 });
    await call('stop_email_sending', { sendingId: 'cmp_1' });
    await call('retry_email_sending_failures', { sendingId: 'cmp_1', confirmRecipientCount: 2, mayReceiveTwice: true });
    await call('follow_up_email_sending', { sendingId: 'cmp_1', what: 'capped' });
    await call('choose_email_variant', { sendingId: 'cmp_1', winner: 'b' });
    await call('send_email_test', { sending: 'cmp_1', to: ['me@example.com'], variant: 'b' });
    expect(calls).toEqual([
      'POST …/sendings/iss_1/preflight {"of":"version"}',
      'POST …/sendings/cmp_1/send {"revision":3,"confirmRecipientCount":40}',
      'PUT …/sendings/cmp_1/schedule {"revision":3,"confirmRecipientCount":40,"local":"2027-01-31T09:00","timezone":"Europe/Paris"}',
      'POST …/sendings/cmp_1/update-scheduled {"revision":3,"confirmRecipientCount":40}',
      'DELETE …/sendings/cmp_1/schedule',
      'POST …/sendings/cmp_1/confirm {"revision":3,"confirmRecipientCount":40}',
      'POST …/sendings/cmp_1/release {"wave":2,"people":10,"confirmRecipientCount":10}',
      'POST …/sendings/cmp_1/pause {}',
      'POST …/sendings/cmp_1/resume {}',
      'PATCH …/issues/iss_1?body=markdown {"revision":4,"pausedUntil":"2027-01-31T09:00:00Z"}',
      'POST …/sendings/cmp_1/stop',
      'POST …/sendings/cmp_1/retry-failures {"confirmRecipientCount":2,"mayReceiveTwice":true}',
      'POST …/sendings/cmp_1/follow-up {"what":"capped"}',
      'POST …/sendings/cmp_1/choose-variant {"winner":"b"}',
      'POST …/sendings/cmp_1/test {"to":["me@example.com"],"variant":"b"}',
    ]);
    expect((await call('send_email_test', { sending: 'cmp_1', template: 'receipt', to: ['me@example.com'] })).isError).toBe(true);
    calls.length = 0;
    // Another wave is next by now: what was read is not what would be held.
    expect((await call('hold_email_wave', { sendingId: 'cmp_1', wave: 1 })).text).toContain('sending_state_conflict');
    await call('hold_email_wave', { sendingId: 'cmp_1', wave: 2 });
    expect(calls.filter((one) => one.startsWith('POST'))).toEqual(['POST …/sendings/cmp_1/hold']);
  });

  it('never fill the number in, nor repeat a refusal with the number it gives (EM-151)', async () => {
    const { calls, call } = await connectEmail({ 'POST …/sendings/cmp_1/send': { status: 409, body: { error: { code: 'recipient_count_mismatch', message: 'This would send a message to 41 people, not 40. Check, then send `confirmRecipientCount: 41`.' } } } });
    // The client is told which field is missing, and no request is made.
    expect(await call('send_email_sending', { sendingId: 'cmp_1', revision: 3 }).then(({ isError }) => isError, () => true)).toBe(true);
    expect(calls).toEqual([]);
    const refused = await call('send_email_sending', { sendingId: 'cmp_1', revision: 3, confirmRecipientCount: 40 });
    expect(refused).toMatchObject({ isError: true });
    expect(refused.text).toMatch(/Do not repeat this with the new number by yourself\. Show it to a person/);
    expect(calls).toHaveLength(1);
  });

  it('with key sending off the answer of send_email_sending is the page where a person can do it (EM-150)', async () => {
    const page = 'https://inlet.example.com/email-databases/eml_1?tab=messages';
    const { call } = await connectEmail({ 'POST …/sendings/cmp_1/send': { status: 403, body: { error: { code: 'key_sending_disabled', message: `A key cannot send this campaign while key sending is off. A person can do it at ${page}.` } } } });
    const { isError, text } = await call('send_email_sending', { sendingId: 'cmp_1', revision: 3, confirmRecipientCount: 40 });
    expect([isError, text.includes(page), text.includes('Nothing was sent.')]).toEqual([true, true, true]);
  });

  it('give another plan to one that is under way, with the number still to receive it, and to no other', async () => {
    const plan = { steps: [{ percent: 10 }, { rest: true }] };
    const under = await connectEmail({ 'GET …/campaigns/cmp_1?body=markdown': { state: 'sending', audience: { size: 100 } }, 'POST …/sendings/cmp_1/preflight': { recipients: 60 } });
    const change = { sendingId: 'cmp_1', revision: 3, plan };
    expect((await under.call('update_scheduled_email_sending', { ...change, confirmRecipientCount: 100 })).text).toContain('recipient_count_mismatch');
    expect(under.calls.some((one) => one.startsWith('PATCH'))).toBe(false);
    expect((await under.call('update_scheduled_email_sending', { ...change, confirmRecipientCount: 60 })).isError).toBe(false);
    expect(under.calls.at(-1)).toMatch(/^PATCH …\/campaigns\/cmp_1\?body=markdown \{"revision":3,"plan":\{"steps":\[\{"percent":10\},\{"rest":true\}\]/);
    // A save never makes anything leave, so it takes no plan of that one.
    const before = under.calls.length;
    expect((await under.call('save_email_campaign', { campaignId: 'cmp_1', revision: 3, plan })).text).toContain('update_scheduled_email_sending');
    expect(under.calls.slice(before)).toEqual(['GET …/campaigns/cmp_1?body=markdown']);
    const draft = await connectEmail({ 'GET …/campaigns/cmp_1?body=markdown': { state: 'held', audience: null } });
    expect((await draft.call('update_scheduled_email_sending', { ...change, confirmRecipientCount: 60 })).text).toContain('It has not started');
    expect((await draft.call('save_email_campaign', { campaignId: 'cmp_1', revision: 3, plan })).isError).toBe(false);
  });
});
