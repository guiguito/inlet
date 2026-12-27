import type { ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { loadEnv } from '../../src/env.js';
import { MAIL_BYTES_MAX } from '../../src/services/email/inbound/read.js';
import { verified, type ProviderAccount, type ProviderClient, type ReceivedNotice, type Verdict, type Verdicts } from '../../src/services/email/providers/contract.js';
import { createSesAdapter, sesAdapter } from '../../src/services/email/providers/ses.js';
import { adapterContract } from '../setup/adapter-contract.js';
import { TEST_ENV } from '../setup/config.js';
import { ACCOUNT, FakeSes, REGION, refuses, SES_EVENTS } from '../setup/fake-ses.js';

/** Receiving through Amazon SES (EM-289), with the real AWS clients against a local fake of its APIs and of S3. */

const ID = 'ecn_contract';
const EVENTS = `inlet-${ID}`;
const MAIL = `inlet-${ID}-mail`;
const BUCKET = `inlet-ecn-contract-${REGION}-${ACCOUNT}`;
const DOMAIN = 'in.example.com';
const SECRET = 'wJalrXUtnFEMIbPxRfiCYEXAMPLEKEYEXAMPLEKE';

const opened: FakeSes[] = [];
const clients: ProviderClient[] = [];
const fresh = async (): Promise<FakeSes> => {
  const fake = await new FakeSes().open();
  opened.push(fake);
  // The domains of these tests are under one that is verified there.
  for (const name of ['example.com', 'example.net']) fake.identities.set(name, fake.identities.get('mail.example.com')!);
  return fake.withEvents(EVENTS);
};
const open = async () => (await fresh()).withMail(MAIL, BUCKET, DOMAIN);
const accountWith = (fake: FakeSes, settings: Record<string, unknown> = {}): ProviderAccount => ({
  connectionId: ID,
  settings: { region: REGION, configurationSet: EVENTS, queueUrl: fake.queueUrl(EVENTS), mailQueueUrl: fake.queueUrl(MAIL), mailBucket: BUCKET, ...settings },
  credential: { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: SECRET },
  signingSecret: null,
});
const NOT_SET_UP = { mailQueueUrl: undefined, mailBucket: undefined };
const connect = (fake: FakeSes, settings: Record<string, unknown> = {}): ProviderClient => {
  const client = createSesAdapter({ endpoint: fake.endpoint }).connect(accountWith(fake, settings));
  clients.push(client);
  return client;
};
afterEach(async () => {
  for (const client of clients.splice(0)) client.close?.();
  await Promise.all(opened.splice(0).map((fake) => fake.close()));
});
const signal = () => AbortSignal.timeout(10_000);
/** In whichever set: another may be active tomorrow. */
const ruleArn = (rule: string) => `arn:aws:ses:${REGION}:${ACCOUNT}:receipt-rule-set/*:receipt-rule/${rule}`;

adapterContract('ses, receiving', async () => {
  const fake = await open();
  const STATUS: Record<Verdict, string> = { pass: 'PASS', fail: 'FAIL', gray: 'GRAY', unknown: 'PROCESSING_FAILED' };
  return {
    adapter: { ...createSesAdapter(), connect: (account) => createSesAdapter({ endpoint: fake.endpoint }).connect(account) },
    account: accountWith(fake),
    situations: { accepted: () => undefined },
    callsSeen: (() => { let seen = 0; return () => { const before = seen; seen = fake.sends; return seen - before; }; })(),
    reappears: () => fake.reveal(),
    events: [{ type: 'delivered', payload: (reference) => fake.eventFor(SES_EVENTS.delivery, reference) }],
    receiving: {
      arrives: ({ original, recipients, returnPath, verdicts }) => {
        const receipt = fake.receipt(MAIL, BUCKET, { recipients, source: returnPath, verdicts: Object.fromEntries(Object.entries(verdicts).map(([name, verdict]) => [name, STATUS[verdict]])) });
        fake.buckets.get(BUCKET)!.objects.set(receipt.mail.messageId, original);
        fake.put(MAIL, receipt);
      },
      loses: () => fake.buckets.get(BUCKET)!.objects.clear(),
      refuses: () => void ['s3:GetObject', 's3:DeleteObject'].forEach((action) => fake.denied.add(action)),
      fails: () => {
        let once = 0;
        fake.onAny = (action) => (action === 's3:GetObject' && ++once <= 3 ? refuses(503, 'SlowDown', 'Please reduce your request rate.') : undefined);
      },
    },
  };
});

describe('the mail queue (EM-247, EM-289)', () => {
  it('reads notices from the queue for mail and never from the one for events', async () => {
    const fake = await open();
    const receipt = fake.receipt(MAIL, BUCKET, { recipients: ['help@in.example.com'], source: '<bounce@example.org>' });
    fake.put(MAIL, receipt);
    fake.put(EVENTS, fake.eventFor(SES_EVENTS.delivery, 'msg_1'));
    const client = connect(fake);
    const { notices } = await client.receive!.pull!(signal());
    expect(notices).toEqual([{
      providerMessageId: receipt.mail.messageId, recipients: ['help@in.example.com'], returnPath: 'bounce@example.org', from: 'Ada <ada@example.org>', subject: 'The window', receivedAt: new Date('2026-12-27T09:00:00Z'),
      locator: { bucket: BUCKET, key: receipt.mail.messageId, spam: 'pass', virus: 'pass', spf: 'pass', dkim: 'pass', dmarc: 'pass' },
    }]);
    expect(fake.queues.get(EVENTS)!.messages[0]!.receipts).toBe(0);
    // And the reader of the events never sees the mail.
    expect((await client.pullEvents!(signal())).events).toHaveLength(1);
    expect(fake.queues.get(MAIL)!.messages[0]!.receipts).toBe(1);
  });

  it('reads none for a connection that was not set up, or whose settings are of something else', async () => {
    const fake = await open();
    for (const settings of [NOT_SET_UP, { mailBucket: undefined }, { mailQueueUrl: fake.queueUrl(EVENTS) }, { mailQueueUrl: fake.queueUrl('inlet-ecn_other-mail') }, { mailBucket: BUCKET.replace('contract', 'other') }, { mailBucket: BUCKET.replace(ACCOUNT, '999999999999') }, { mailBucket: BUCKET.replace(REGION, 'us-east-1') }, { mailQueueUrl: fake.queueUrl(MAIL).replace(REGION, 'us-east-1') }]) {
      expect(connect(fake, settings).receive!.pull, JSON.stringify(settings)).toBeUndefined();
    }
  });

  it('leaves on the queue what is not a receipt of this account and this bucket', async () => {
    const fake = await open();
    const good = fake.receipt(MAIL, BUCKET);
    const other = (change: (receipt: any) => void) => {
      const receipt = structuredClone(good);
      change(receipt);
      return receipt;
    };
    const strangers: unknown[] = [
      other(({ receipt }) => (receipt.action.bucketName = 'inlet-ecn-other-123456789012')),
      other(({ receipt }) => (receipt.action.topicArn = receipt.action.topicArn.replace(ACCOUNT, '999999999999'))),
      other(({ receipt }) => (receipt.action.topicArn = fake.arn('sns', 'inlet-ecn_other-mail'))),
      other(({ receipt }) => (receipt.action.type = 'SNS')),
      other(({ receipt }) => (receipt.action.objectKey = '../another')),
      other(({ receipt, mail }) => (receipt.action.objectKey = mail.messageId = 'a/../b')),
      other(({ receipt }) => (receipt.action.objectKey = 'another')),
      other(({ receipt }) => (receipt.recipients = [])),
      other((one) => (one.notificationType = 'Bounce')),
      fake.eventFor(SES_EVENTS.delivery, 'msg_1'),
      'not json', 'null', '[]', '{"notificationType":"Received","mail":null,"receipt":null}', '{"notificationType":"Received","mail":{},"receipt":{"action":7}}',
    ];
    for (const one of strangers) fake.put(MAIL, one);
    // Raw, as from a subscription that somebody changed, and told by another topic.
    fake.queues.get(MAIL)!.messages.push({ id: 'elsewhere', body: JSON.stringify({ Type: 'Notification', TopicArn: fake.arn('sns', 'other'), Message: JSON.stringify(good) }), hiddenUntil: 0, receipts: 0 });
    fake.put(MAIL, 'Successfully validated SNS topic for Amazon SES event publishing.');
    fake.put(MAIL, good);
    const { receive } = connect(fake);
    const found: ReceivedNotice[] = [];
    for (let read = 0; read < 2; read += 1) {
      const { notices, done } = await receive!.pull!(signal());
      found.push(...notices);
      await done();
    }
    expect(found.map(({ providerMessageId }) => providerMessageId)).toEqual([good.mail.messageId]);
    // The one that was read is gone, with SES's try of the topic; every other is there.
    expect(fake.queues.get(MAIL)!.messages).toHaveLength(strangers.length + 1);
  });

  it('gives nothing a database could refuse, and makes nothing up for what is missing', async () => {
    const fake = await open();
    const receipt = fake.receipt(MAIL, BUCKET, { recipients: ['a\u0000@in.example.com'] });
    Object.assign(receipt.mail, { source: undefined, timestamp: 'never', commonHeaders: { from: ['a@x.example', 'b@x.example'], subject: 'a\u0000b' } });
    delete receipt.receipt.dmarcVerdict;
    receipt.receipt.spfVerdict = { status: 'constructor' };
    fake.put(MAIL, receipt);
    const [notice] = (await connect(fake).receive!.pull!(signal())).notices;
    expect(notice).toMatchObject({ recipients: ['a@in.example.com'], returnPath: null, from: null, subject: 'ab', locator: { spf: 'unknown', dmarc: 'unknown' } });
    expect(Number.isNaN(notice!.receivedAt.getTime())).toBe(false);
  });
});

describe('the original', () => {
  const arrived = async (original: Buffer) => {
    const fake = await open();
    const receipt = fake.receipt(MAIL, BUCKET);
    fake.buckets.get(BUCKET)!.objects.set(receipt.mail.messageId, original);
    fake.put(MAIL, receipt);
    const receive = connect(fake).receive!;
    const [notice] = (await receive.pull!(signal())).notices;
    return { fake, receive, notice: notice! };
  };

  it('follows no locator to another bucket or key, whatever was stored', async () => {
    const { fake, receive, notice } = await arrived(Buffer.from('x'));
    const calls = fake.calls.length;
    for (const change of [{ bucket: 'inlet-ecn-other-123456789012' }, { key: 'a/b' }, { key: '' }] as Record<string, string>[]) {
      const moved = { ...notice, locator: { ...notice.locator, ...change } };
      await expect(receive.fetch(moved, signal())).rejects.toMatchObject({ reason: 'denied' });
      await expect(receive.forget(moved, signal())).rejects.toMatchObject({ reason: 'denied' });
    }
    expect(fake.calls).toHaveLength(calls);
  });

  it('stops at 40 MB while it reads, whether its length was told or not', async () => {
    const { fake, receive, notice } = await arrived(Buffer.from('x'));
    let closed = false;
    fake.onObject = (response) => void response.writeHead(200, { 'content-length': String(41 * 1024 * 1024) }).write('x');
    await expect(receive.fetch(notice, signal())).rejects.toMatchObject({ reason: 'too_large' });
    let written = 0;
    fake.onObject = (response: ServerResponse) => {
      const chunk = Buffer.alloc(1024 * 1024);
      response.on('close', () => (closed = true));
      const more = (): void => {
        if (closed || written > 200) return;
        written += 1;
        if (response.write(chunk)) setImmediate(more);
        else response.once('drain', more);
      };
      response.writeHead(200);
      more();
    };
    await expect(receive.fetch(notice, signal())).rejects.toMatchObject({ reason: 'too_large' });
    expect(written).toBeLessThan(60);
  });

  it('takes one of 40 MB with the headers that SES added to it', async () => {
    const original = Buffer.alloc(40 * 1024 * 1024 + 20_000, 'x');
    const { receive, notice } = await arrived(original);
    expect((await receive.fetch(notice, signal())).original.length).toBe(original.length);
    expect(MAIL_BYTES_MAX).toBeLessThan(41 * 1024 * 1024);
  });

  it('is tried again when it was cut short, or when it does not end in time', async () => {
    const { fake, receive, notice } = await arrived(Buffer.from('x'));
    fake.onObject = (response) => {
      response.writeHead(200, { 'content-length': '500' }).write('From: ');
      setTimeout(() => response.destroy(), 20);
    };
    const cut = await receive.fetch(notice, signal()).catch((error: unknown) => error as Error);
    expect(cut).toBeInstanceOf(Error);
    expect((cut as Error).name).not.toBe('ReceivingFailure');
    fake.onObject = (response) => void response.writeHead(200).write('From: ');
    const slow = await receive.fetch(notice, AbortSignal.timeout(200)).catch((error: unknown) => error as Error);
    expect(slow).toBeInstanceOf(Error);
    expect((slow as Error).name).not.toBe('ReceivingFailure');
  });

  it('does not call a message gone when its bucket is, or when something else answered', async () => {
    const { fake, receive, notice } = await arrived(Buffer.from('x'));
    fake.onObject = (response) => void response.writeHead(404, { 'content-type': 'text/html' }).end('<html>Blocked by the proxy</html>');
    const page = await receive.fetch(notice, signal()).catch((error: unknown) => error as Error);
    fake.buckets.clear();
    const bucket = await receive.fetch(notice, signal()).catch((error: unknown) => error as Error);
    for (const error of [page, bucket]) expect((error as Error).name).not.toBe('ReceivingFailure');
  });
});

const foreign = (Name: string) => ({ Name, Recipients: ['shop.example.com'], bucket: 'theirs', topic: 'theirs', Enabled: true, ScanEnabled: false });

describe('setting receiving up (EM-289)', () => {
  const setUp = (fake: FakeSes, domain = DOMAIN, others: string[] = []) => connect(fake, NOT_SET_UP).receive!.setUp(domain, others);
  const active = (fake: FakeSes) => fake.ruleSets.get(fake.activeSet!)!;

  it('shows what it will create, creates it closed to everybody else, and leaves the events as they are', async () => {
    const fake = await fresh();
    const events = JSON.stringify([fake.queues.get(EVENTS), fake.topics.get(fake.arn('sns', EVENTS))!.policy]);
    const preview = await setUp(fake).preview(signal());
    expect(preview.warnings).toEqual([]);
    expect(preview.resources).toEqual([{ kind: 'SNS topic', name: MAIL }, { kind: 'SQS queue', name: MAIL }, { kind: 'S3 bucket', name: BUCKET }, { kind: 'SES receipt rule', name: expect.stringMatching(/^inlet-ecn_contract-[0-9a-f]{12}$/) }, { kind: 'SES receipt rule set, only if none is active', name: 'inlet-receiving' }]);
    // It asks, and changes nothing.
    expect(fake.calls.filter((action) => !/Describe|GetEmailIdentity/.test(action))).toEqual([]);
    const told: unknown[] = [];
    const made = await setUp(fake).run(signal(), (one) => told.push(one));
    expect(made.settings).toEqual({ mailQueueUrl: fake.queueUrl(MAIL), mailBucket: BUCKET });
    expect(told).toEqual(made.resources);
    const bucket = fake.buckets.get(BUCKET)!;
    for (const one of ['BlockPublicAcls', 'IgnorePublicAcls', 'BlockPublicPolicy', 'RestrictPublicBuckets']) expect(bucket.closed).toContain(`<${one}>true</${one}>`);
    expect(bucket.lifecycle).toContain('<Days>30</Days>');
    expect(fake.queues.get(MAIL)!.attributes).toMatchObject({ MessageRetentionPeriod: '1209600', SqsManagedSseEnabled: 'true' });
    expect(JSON.stringify([fake.queues.get(EVENTS), fake.topics.get(fake.arn('sns', EVENTS))!.policy])).toBe(events);
    // The settings are good for the connection, and what SES sent to try the topic is no mail.
    const client = connect(fake, made.settings);
    expect(await client.checkConnection(signal())).toMatchObject({ state: 'ready', reasons: [] });
    expect((await client.receive!.pull!(signal())).notices).toEqual([]);
  });

  it('adds a rule for the domain to the active set, after those that are there', async () => {
    const fake = await fresh();
    fake.ruleSets.set('theirs', [foreign('first'), foreign('second')]);
    fake.activeSet = 'theirs';
    const { resources } = await setUp(fake).run(signal());
    const [, , mine] = active(fake);
    expect(active(fake).map(({ Name }) => Name)).toEqual(['first', 'second', mine!.Name]);
    expect(mine).toEqual({ Name: expect.stringMatching(/^inlet-ecn_contract-/), Recipients: [DOMAIN], bucket: BUCKET, topic: fake.arn('sns', MAIL), Enabled: true, ScanEnabled: true });
    expect(resources.map(({ kind }) => kind)).not.toContain('SES receipt rule set');

    // Again, after somebody changed it: put right where it is, and the others left alone.
    Object.assign(mine!, { Enabled: false });
    active(fake).push(foreign('third'));
    await setUp(fake).run(signal());
    expect(active(fake).map(({ Name, Enabled }) => [Name, Enabled])).toEqual([['first', true], ['second', true], [mine!.Name, true], ['third', true]]);
    expect(fake.calls).not.toContain('ses:SetActiveReceiptRuleSet');
  });

  it('makes and activates a set only when none is active, and never activates another in its place', async () => {
    const fake = await fresh();
    // One that is there and not active is somebody's choice.
    fake.ruleSets.set('old', [foreign('first')]);
    expect((await setUp(fake).run(signal())).resources).toContainEqual({ kind: 'SES receipt rule set', name: 'inlet-receiving' });
    expect([fake.activeSet, fake.ruleSets.get('old')!.length, active(fake).length]).toEqual(['inlet-receiving', 1, 1]);
    // Its own, put out since, with its rule.
    fake.activeSet = null;
    await setUp(fake).run(signal());
    expect([fake.activeSet, active(fake).length]).toEqual(['inlet-receiving', 1]);

    // Somebody activates one while Inlet is making its own.
    const raced = await fresh();
    raced.ruleSets.set('theirs', [foreign('first')]);
    raced.onAny = (action) => (action === 'ses:CreateReceiptRule' ? void (raced.activeSet = 'theirs') : undefined);
    await expect(setUp(raced).run(signal())).rejects.toMatchObject({ name: 'ProviderRefusal', message: expect.stringContaining('theirs') });
    expect(raced.activeSet).toBe('theirs');
    raced.onAny = () => undefined;
    await setUp(raced).run(signal());
    expect(active(raced)).toHaveLength(2);
  });

  it('gives the bucket, topic and queue policies that name this account and this rule alone', async () => {
    const fake = await fresh();
    await setUp(fake).run(signal());
    const [first] = active(fake);
    const topicArn = fake.arn('sns', MAIL);
    const only = (arns: string[]) => ({ StringEquals: { 'AWS:SourceAccount': ACCOUNT }, ArnLike: { 'AWS:SourceArn': arns } });
    const policies = (arns: string[]) => {
      expect(fake.buckets.get(BUCKET)!.policy.Statement).toEqual([{ Effect: 'Allow', Principal: { Service: 'ses.amazonaws.com' }, Action: 's3:PutObject', Resource: `arn:aws:s3:::${BUCKET}/*`, Condition: only(arns) }]);
      expect(fake.topics.get(topicArn)!.policy.Statement).toEqual([{ Effect: 'Allow', Principal: { Service: 'ses.amazonaws.com' }, Action: 'sns:Publish', Resource: topicArn, Condition: only(arns) }]);
    };
    policies([ruleArn(first!.Name)]);
    expect(JSON.parse(fake.queues.get(MAIL)!.attributes.Policy!).Statement).toEqual([{ Effect: 'Allow', Principal: { Service: 'sns.amazonaws.com' }, Action: 'sqs:SendMessage', Resource: fake.arn('sqs', MAIL), Condition: { ArnEquals: { 'aws:SourceArn': topicArn } } }]);
    // A second domain of the connection goes through the same, and the first goes on receiving.
    await setUp(fake, 'a.example.net', [DOMAIN]).run(signal());
    const second = active(fake).find(({ Recipients }) => Recipients[0] === 'a.example.net')!;
    expect(active(fake)).toHaveLength(2);
    policies([ruleArn(second.Name), ruleArn(active(fake).find((one) => one !== second)!.Name)]);
  });

  it('gives every domain of the connection its rule in the set that is active now', async () => {
    const fake = await fresh();
    await setUp(fake).run(signal());
    // Somebody activated another set since: the first domain has no rule there.
    fake.ruleSets.set('theirs', [foreign('first')]);
    fake.activeSet = 'theirs';
    const next = setUp(fake, 'a.example.net', [DOMAIN]);
    const rules = (resources: { kind: string; name: string }[]) => resources.filter(({ kind }) => kind === 'SES receipt rule').map(({ name }) => name);
    const listed = rules((await next.preview(signal())).resources);
    const { resources } = await next.run(signal());
    expect(active(fake).map(({ Recipients }) => Recipients[0])).toEqual(['shop.example.com', 'a.example.net', DOMAIN]);
    expect(rules(resources)).toEqual(listed);
    expect(active(fake).slice(1).map(({ Name }) => Name)).toEqual(listed);
  });

  it('says what will stand in the way, before and after, and goes on', async () => {
    const both = async (fake: FakeSes) => {
      const operations = setUp(fake);
      const preview = (await operations.preview(signal())).warnings;
      const { warnings } = await operations.run(signal());
      expect(warnings).toEqual(preview);
      expect(active(fake).some(({ Recipients }) => Recipients[0] === DOMAIN)).toBe(true);
      return warnings;
    };
    const stopped = await fresh();
    stopped.ruleSets.set('theirs', [{ ...foreign('everything'), Recipients: [], stop: true }]);
    stopped.activeSet = 'theirs';
    expect(await both(stopped)).toEqual([{ code: 'receipt_rule_stopped', message: expect.stringContaining('everything') }]);

    const unverified = await fresh();
    unverified.identities.delete('example.com');
    unverified.identities.set(DOMAIN, { ...unverified.identities.get('mail.example.com')!, VerifiedForSendingStatus: false });
    expect(await both(unverified)).toEqual([{ code: 'domain_not_verified', message: expect.stringContaining(DOMAIN) }]);
    unverified.denied.add('ses:GetEmailIdentity');
    expect(await both(unverified)).toEqual([{ code: 'receiving_permission', message: expect.stringContaining('ses:GetEmailIdentity') }]);

    // A set of this name, put out, with rules that would work again.
    const old = await fresh();
    old.ruleSets.set('inlet-receiving', [foreign('forgotten')]);
    const [warning] = (await setUp(old).preview(signal())).warnings;
    expect(warning).toEqual({ code: 'receipt_rules_activated', message: expect.stringContaining('forgotten') });
    expect(old.activeSet).toBeNull();
    expect((await setUp(old).run(signal())).warnings).toEqual([warning]);
    expect(active(old).map(({ Name }) => Name)[0]).toBe('forgotten');
  });

  it('activates no set whose rules it may not read, but one it has just made, and shows its preview all the same', async () => {
    const empty = await fresh();
    empty.denied.add('ses:DescribeReceiptRuleSet');
    await setUp(empty).run(signal());
    expect([empty.activeSet, active(empty).length]).toEqual(['inlet-receiving', 1]);

    const fake = await fresh();
    fake.ruleSets.set('inlet-receiving', [foreign('forgotten')]);
    fake.denied.add('ses:DescribeReceiptRuleSet');
    const { warnings, template } = await setUp(fake).preview(signal());
    expect(warnings).toMatchObject([{ message: expect.stringContaining('ses:DescribeReceiptRuleSet') }]);
    expect(template).toContain(MAIL);
    await expect(setUp(fake).run(signal())).rejects.toMatchObject({ permission: true, message: expect.stringContaining('ses:DescribeReceiptRuleSet') });
    expect(fake.activeSet).toBeNull();
    fake.denied.clear();
    fake.onAny = () => refuses(500, 'InternalFailure', 'x');
    expect((await setUp(fake).preview(signal())).warnings).toMatchObject([{ code: 'unanswered' }]);
  });

  it('comes to the same wherever it was stopped the first time', async () => {
    const state = (fake: FakeSes) => ({ active: fake.activeSet, sets: [...fake.ruleSets], buckets: [...fake.buckets], topics: [...fake.topics], queues: [...fake.queues].map(([name, { attributes }]) => [name, attributes]) });
    const whole = await fresh();
    await setUp(whole, DOMAIN, ['a.example.net']).run(signal());
    const steps = whole.calls.length;
    expect(steps).toBeGreaterThan(10);
    for (let stop = 1; stop <= steps; stop += 1) {
      const fake = await fresh();
      let calls = 0;
      fake.onAny = () => (++calls === stop ? refuses(400, 'ValidationError', 'stopped') : undefined);
      const first = await setUp(fake, DOMAIN, ['a.example.net']).run(signal()).then(() => 'done', () => 'stopped');
      fake.onAny = () => undefined;
      // What only warns stops nothing.
      if (first === 'stopped') await setUp(fake, DOMAIN, ['a.example.net']).run(signal());
      expect(state(fake), `stopped at call ${stop}: ${whole.calls[stop - 1]}`).toEqual(state(whole));
    }
  });

  it('gets through with five domains, though SES takes one call a second', async () => {
    const fake = await fresh();
    fake.throttled = true;
    await setUp(fake, DOMAIN, ['a.example.net', 'b.example.net', 'c.example.net', 'd.example.net']).run(AbortSignal.timeout(60_000));
    expect(active(fake)).toHaveLength(5);
  }, 70_000);

  it('waits for SES to see the policies it has just written, and not for ever', async () => {
    const fake = await fresh();
    fake.unseenPolicies = 2;
    await setUp(fake).run(signal());
    expect(active(fake)).toHaveLength(1);
    const never = await fresh();
    never.unseenPolicies = 100;
    await expect(setUp(never).run(signal())).rejects.toMatchObject({ name: 'ProviderRefusal', message: expect.stringContaining('Could not write to bucket') });
    expect(never.activeSet).toBeNull();
  });

  it('takes no bucket that another account has under this name', async () => {
    const fake = await fresh();
    fake.taken.add(BUCKET);
    await expect(setUp(fake).run(signal())).rejects.toMatchObject({ name: 'ProviderRefusal', message: expect.stringContaining('not available') });
    expect(fake.ruleSets.size).toBe(0);
  });

  it('offers the same as a CloudFormation template, with the two steps it cannot do said in words', async () => {
    const { template, templateSteps } = await setUp(await fresh(), DOMAIN, ['a.example.net']).preview(signal());
    const { Parameters, Resources, Outputs } = JSON.parse(template!) as { Parameters: object; Outputs: object; Resources: Record<string, { Type: string; Properties: any }> };
    const of = (type: string) => Object.values(Resources).filter(({ Type }) => Type === type).map(({ Properties }) => Properties);
    expect(Object.keys(Parameters)).toEqual(['RuleSet', 'LastRule']);
    expect(Object.keys(Outputs)).toEqual(['MailQueueAddress', 'MailBucket']);
    expect([of('AWS::SNS::Topic')[0].TopicName, of('AWS::SQS::Queue')[0].QueueName, of('AWS::S3::Bucket')[0].BucketName]).toEqual([MAIL, MAIL, { 'Fn::Sub': 'inlet-ecn-contract-${AWS::Region}-${AWS::AccountId}' }]);
    expect(of('AWS::S3::Bucket')[0]).toMatchObject({ PublicAccessBlockConfiguration: { BlockPublicAcls: true, RestrictPublicBuckets: true }, LifecycleConfiguration: { Rules: [{ ExpirationInDays: 30 }] } });
    const rules = of('AWS::SES::ReceiptRule');
    expect(rules.map(({ Rule }) => Rule.Recipients)).toEqual([['a.example.net'], [DOMAIN]]);
    // After those there are, and one after the other: without `After` they would go first.
    expect(rules[0].After).toEqual({ 'Fn::If': ['HasRules', { Ref: 'LastRule' }, { Ref: 'AWS::NoValue' }] });
    expect(Object.keys(Resources)).toContain(rules[1].After.Ref);
    const names = rules.map(({ Rule }) => ({ 'Fn::Sub': `arn:\${AWS::Partition}:ses:\${AWS::Region}:\${AWS::AccountId}:receipt-rule-set/*:receipt-rule/${Rule.Name}` }));
    for (const type of ['AWS::S3::BucketPolicy', 'AWS::SNS::TopicPolicy']) expect(of(type)[0].PolicyDocument.Statement[0].Condition).toEqual({ StringEquals: { 'AWS:SourceAccount': { Ref: 'AWS::AccountId' } }, ArnLike: { 'AWS:SourceArn': names } });
    // It makes no set and activates none.
    expect(template).not.toContain('AWS::SES::ReceiptRuleSet');
    const said = templateSteps!.join('\n');
    expect(said).toContain('find the rule set that is active');
    expect(said).toContain('Only if none is active, create a rule set');
    // On an update the last of all is Inlet's own.
    expect(said).toContain("the last rule that is not Inlet's");
    expect(template).toContain("the last rule of that set that is not Inlet's");
  });

  it('says that the region cannot receive', async () => {
    const receives = async (region: string) => {
      const client = createSesAdapter({ endpoint: (await fresh()).endpoint }).connect(accountWith(new FakeSes(), { region, configurationSet: undefined, queueUrl: undefined, ...NOT_SET_UP }));
      clients.push(client);
      const checked = await client.checkConnection(signal());
      return { client, receives: 'capabilities' in checked ? checked.capabilities.receives : null };
    };
    for (const region of ['eu-central-2', 'us-gov-west-1', 'ap-east-2']) {
      const found = await receives(region);
      expect(found.receives).toBe(false);
      expect(() => found.client.receive!.setUp(DOMAIN, [])).toThrow(`does not receive mail in the region ${region}`);
      await expect(found.client.receive!.mx(DOMAIN, signal())).rejects.toThrow(`does not receive mail in the region ${region}`);
    }
    const paris = await receives('eu-west-3');
    expect(paris.receives).toMatchObject({ spam: true, virus: true, dkimComparesFrom: true });
    expect(await paris.client.receive!.mx(DOMAIN, signal())).toEqual({ host: 'inbound-smtp.eu-west-3.amazonaws.com', priority: 10 });
  });

  it('names each missing permission, and marks sending no worse for it', async () => {
    const { permissions } = sesAdapter.form(loadEnv(TEST_ENV));
    const actions = (feature: RegExp) => permissions.find((one) => feature.test(one.feature))!.permissions;
    // Without these two it goes on where it can: each has its own test.
    for (const action of actions(/^Set up receiving/).filter((one) => !/DeleteReceiptRule|DescribeReceiptRuleSet/.test(one))) {
      // For what only a set-up of another kind asks.
      const fake = await fresh();
      if (/GetQueueUrl|SetQueueAttributes/.test(action)) fake.queues.set(MAIL, { attributes: { VisibilityTimeout: '1' }, messages: [] });
      if (/UpdateReceiptRule/.test(action)) await setUp(fake).run(signal());
      fake.denied.add(action);
      await expect(setUp(fake).run(signal()), action).rejects.toMatchObject({ name: 'ProviderRefusal', permission: true, message: expect.stringMatching(new RegExp(action, 'i')) });
    }
    for (const action of actions(/^Receiving mail/)) {
      const fake = await open();
      const client = connect(fake);
      const before = (await client.checkConnection(signal())) as { capabilities: unknown };
      if (action === 'sqs:DeleteMessage') fake.put(MAIL, fake.receipt(MAIL, BUCKET));
      // The queue of the events is another, with the same three actions: only that of the mail refuses here.
      fake.denied.add(action);
      if (action === 'sqs:ReceiveMessage') await expect(client.receive!.pull!(signal())).rejects.toThrow();
      if (action === 'sqs:DeleteMessage') await expect((await client.receive!.pull!(signal())).done()).rejects.toThrow();
      const checked = await client.checkConnection(signal());
      const said = action === 'ses:GetEmailIdentity' ? await client.receive!.check(DOMAIN, signal()) : checked.reasons;
      expect(said.map(({ message }) => message).join(' '), action).toContain(action);
      if (action !== 'sqs:GetQueueAttributes') expect(checked, action).toMatchObject({ state: 'ready', capabilities: before.capabilities });
    }
  });

  it('says what is missing between SES and the mail queue, and nothing of a connection that receives none', async () => {
    const codes = async (change: (fake: FakeSes) => void, settings: Record<string, unknown> = {}) => {
      const fake = await open();
      change(fake);
      const checked = await connect(fake, settings).checkConnection(signal());
      expect(checked.state).toBe('ready');
      return checked.reasons.map(({ code }) => code);
    };
    expect(await codes(() => undefined)).toEqual([]);
    expect(await codes((fake) => fake.buckets.clear())).toEqual(['mail_bucket_missing']);
    expect(await codes((fake) => fake.queues.delete(MAIL))).toEqual(['mail_queue_missing']);
    expect(await codes((fake) => (fake.activeSet = null))).toEqual(['receipt_rule_missing']);
    expect(await codes((fake) => (fake.ruleSets.get('default')![0]!.Enabled = false))).toEqual(['receipt_rule_changed']);
    expect(await codes(() => undefined, { mailBucket: undefined })).toEqual(['receiving_settings']);
    // S3 that does not answer says nothing, and stops nothing.
    expect(await codes((fake) => (fake.onAny = (action) => (action.startsWith('s3:') ? refuses(503, 'SlowDown', 'x') : undefined)))).toEqual([]);
    const fake = await fresh();
    expect((await connect(fake, NOT_SET_UP).checkConnection(signal())).reasons).toEqual([]);
    expect(fake.calls.filter((action) => /^s3:|Receipt/.test(action))).toEqual([]);
  });

  it('says that a receipt of something else is left on the queue, and that a delete is refused until one works', async () => {
    const fake = await open();
    const client = connect(fake);
    const said = async () => (await client.checkConnection(signal())).reasons.map(({ code, message }) => (code === 'receiving_permission' ? message : code));
    const moved = fake.receipt(MAIL, BUCKET);
    moved.receipt.action.objectKey = `mail/${moved.mail.messageId}`;
    fake.put(MAIL, moved);
    await client.receive!.pull!(signal());
    expect(await said()).toEqual(['receiving_unread']);
    // Hidden for a minute, and not gone.
    await client.receive!.pull!(signal());
    expect(await said()).toEqual(['receiving_unread']);

    const other = await open();
    const second = connect(other);
    other.put(MAIL, other.receipt(MAIL, BUCKET));
    other.denied.add('sqs:DeleteMessage');
    await expect((await second.receive!.pull!(signal())).done()).rejects.toThrow();
    await second.receive!.pull!(signal());
    const reasons = async () => (await second.checkConnection(signal())).reasons;
    expect(await reasons()).toMatchObject([{ message: expect.stringContaining('sqs:DeleteMessage') }]);
    other.denied.clear();
    other.reveal();
    await (await second.receive!.pull!(signal())).done();
    expect(await reasons()).toEqual([]);
  });

  it('says when a rule of Inlet was changed, or when one before it stops the mail', async () => {
    const said = async (change: (fake: FakeSes, rule: FakeSes['ruleSets'] extends Map<string, (infer R)[]> ? R : never) => void) => {
      const fake = await open();
      change(fake, fake.ruleSets.get('default')![0]!);
      const client = connect(fake);
      const [checked, asked] = [await client.checkConnection(signal()), await client.receive!.check(DOMAIN, signal())];
      expect(checked.state).toBe('ready');
      expect(checked.reasons.map(({ code }) => code)).toEqual(asked.map(({ code }) => code));
      return asked.map(({ code }) => code);
    };
    expect(await said(() => undefined)).toEqual([]);
    for (const change of [{ prefix: 'mail' }, { topic: 'arn:aws:sns:eu-west-1:123456789012:other' }, { key: 'arn:aws:kms:eu-west-1:123456789012:alias/aws/ses' }, { bucket: 'other' }, { Enabled: false }, { ScanEnabled: false }, { Recipients: ['other.example.com'] }]) {
      expect(await said((_, rule) => Object.assign(rule, change)), JSON.stringify(change)).toEqual(['receipt_rule_changed']);
    }
    const before = (more: object) => said((fake) => void fake.ruleSets.get('default')!.unshift({ ...foreign('theirs'), ...more }));
    for (const Recipients of [[DOMAIN], ['IN.example.com'], ['.example.com'], [`info@${DOMAIN}`], []]) expect(await before({ Recipients, stop: true }), JSON.stringify(Recipients)).toEqual(['receipt_rule_stopped']);
    for (const other of [{ Recipients: ['example.com'], stop: true }, { Recipients: ['.in.example.com'], stop: true }, { Recipients: [DOMAIN], stop: true, Enabled: false }, { Recipients: [DOMAIN] }]) expect(await before(other), JSON.stringify(other)).toEqual([]);
    expect(await said((fake) => void fake.ruleSets.get('default')!.push({ ...foreign('theirs'), Recipients: [], stop: true }))).toEqual([]);
  });

  it('tells of one domain whether it has a rule and is verified, which the check of the connection cannot', async () => {
    const fake = await open();
    const client = connect(fake);
    const codes = async (domain: string) => (await client.receive!.check(domain, signal())).map(({ code }) => code);
    expect(await codes(DOMAIN)).toEqual([]);
    expect(await codes('a.example.net')).toEqual(['receipt_rule_missing']);
    expect((await client.checkConnection(signal())).reasons).toEqual([]);
    fake.identities.delete('example.com');
    expect(await codes(DOMAIN)).toEqual(['domain_not_verified']);
    fake.activeSet = null;
    expect(await codes(DOMAIN)).toEqual(['receipt_rule_missing', 'domain_not_verified']);
    expect(await connect(fake, NOT_SET_UP).receive!.check(DOMAIN, signal())).toMatchObject([{ code: 'receiving_settings' }]);
    // Nothing was learnt.
    fake.onAny = (action) => (action === 'ses:DescribeActiveReceiptRuleSet' ? refuses(500, 'InternalFailure', 'x') : undefined);
    await expect(client.receive!.check(DOMAIN, signal())).rejects.toThrow();
  });

  it('has a policy that fits in one of IAM', () => {
    // Without white space, which AWS does not count.
    expect(JSON.stringify(JSON.parse(sesAdapter.form(loadEnv(TEST_ENV)).policy!)).length).toBeLessThan(6_144);
  });
});

describe('ending it for a domain (EM-247)', () => {
  const both = async () => {
    const fake = await fresh();
    fake.ruleSets.set('theirs', [foreign('first')]);
    fake.activeSet = 'theirs';
    const { settings } = await connect(fake, NOT_SET_UP).receive!.setUp(DOMAIN, ['a.example.net']).run(signal());
    return { fake, client: connect(fake, settings), rules: () => fake.ruleSets.get(fake.activeSet!)!.map(({ Recipients }) => Recipients[0]) };
  };

  it('deletes the one rule of the domain, and nothing else', async () => {
    const { fake, client, rules } = await both();
    fake.buckets.get(BUCKET)!.objects.set('waiting', Buffer.from('x'));
    fake.put(MAIL, fake.receipt(MAIL, BUCKET));
    const waiting = fake.queues.get(MAIL)!.messages.length;
    const gone = fake.ruleSets.get('theirs')!.find(({ Recipients }) => Recipients[0] === DOMAIN)!.Name;
    const down = client.receive!.tearDown(DOMAIN);
    expect((await down.preview(signal())).resources).toEqual([{ kind: 'SES receipt rule', name: gone }]);
    expect(rules()).toHaveLength(3);
    fake.calls = [];
    expect(await down.run(signal())).toEqual({ resources: [{ kind: 'SES receipt rule', name: gone }], left: [] });
    expect(rules()).toEqual(['shop.example.com', 'a.example.net']);
    expect(fake.calls.filter((action) => !/Describe/.test(action))).toEqual(['ses:DeleteReceiptRule']);
    expect(fake.brings('a.example.net')).toBe(true);
    expect([fake.buckets.get(BUCKET)!.objects.size, fake.queues.get(MAIL)!.messages.length]).toEqual([1, waiting]);
    // Again, and the last one: the set stays active, whatever it holds.
    expect(await down.run(signal())).toEqual({ resources: [], left: [] });
    await client.receive!.tearDown('a.example.net').run(signal());
    expect([rules(), fake.activeSet]).toEqual([['shop.example.com'], 'theirs']);
  });

  it('deletes it also in the set of Inlet that is no longer active', async () => {
    const fake = await fresh();
    const { settings } = await connect(fake, NOT_SET_UP).receive!.setUp(DOMAIN, []).run(signal());
    fake.ruleSets.set('theirs', []);
    fake.activeSet = 'theirs';
    expect((await connect(fake, settings).receive!.tearDown(DOMAIN).run(signal()))).toEqual({ resources: [{ kind: 'SES receipt rule', name: expect.any(String) }], left: [] });
    expect([...fake.ruleSets]).toEqual([['inlet-receiving', []], ['theirs', []]]);
    fake.activeSet = null;
    await connect(fake, settings).receive!.tearDown(DOMAIN).run(signal());
    expect(fake.activeSet).toBeNull();
  });

  it('cuts off no other domain, whichever set is active then, and whichever is afterwards', async () => {
    const [ONE, OTHER, THIRD] = [DOMAIN, 'a.example.net', 'b.example.net'];
    const fake = await fresh();
    const { settings } = await connect(fake, NOT_SET_UP).receive!.setUp(ONE, [OTHER]).run(signal());
    fake.ruleSets.set('theirs', [foreign('first')]);
    const receive = connect(fake, settings).receive!;
    // Ended, then another set up, while a set of somebody else is active.
    fake.activeSet = 'theirs';
    await receive.tearDown(ONE).run(signal());
    fake.activeSet = 'inlet-receiving';
    expect([fake.brings(ONE), fake.brings(OTHER)]).toEqual([false, true]);
    fake.activeSet = 'theirs';
    await receive.setUp(THIRD, [OTHER]).run(signal());
    expect([fake.brings(OTHER), fake.brings(THIRD)]).toEqual([true, true]);
    fake.activeSet = 'inlet-receiving';
    expect(fake.brings(OTHER)).toBe(true);
  });

  it('is over once a person has deleted the rule, for a credential that may do nothing but look', async () => {
    const { fake, client } = await both();
    for (const action of ['ses:DeleteReceiptRule', 'SNS:SetTopicAttributes', 's3:PutBucketPolicy']) fake.denied.add(action);
    const down = client.receive!.tearDown(DOMAIN);
    const [, rule] = (await down.run(signal())).left;
    fake.ruleSets.set('theirs', fake.ruleSets.get('theirs')!.filter(({ Name }) => Name !== rule!.name));
    expect(await down.run(signal())).toEqual({ resources: [], left: [] });
  });

  it('says that a rule may be left in a set of Inlet that it may not read, nor delete from', async () => {
    const { fake, client } = await both();
    const { Name } = fake.ruleSets.get('theirs')!.find(({ Recipients }) => Recipients[0] === DOMAIN)!;
    fake.ruleSets.set('inlet-receiving', [...fake.ruleSets.get('theirs')!]);
    fake.ruleSets.set('theirs', [foreign('first')]);
    const down = client.receive!.tearDown(DOMAIN);
    fake.denied.add('ses:DeleteReceiptRule');
    expect((await down.run(signal())).left).toEqual([{ kind: 'SES receipt rule set', name: 'inlet-receiving' }, { kind: 'SES receipt rule', name: Name }]);
    fake.denied.add('ses:DescribeReceiptRuleSet');
    expect((await down.run(signal())).left).toEqual([{ kind: 'SES receipt rule set', name: 'inlet-receiving' }, { kind: 'SES receipt rule, if that set is there and holds it', name: Name }]);
    // Without the right to read, deleting is enough.
    fake.denied.delete('ses:DeleteReceiptRule');
    expect((await down.run(signal())).left).toEqual([]);
    expect(fake.ruleSets.get('inlet-receiving')!.map(({ Name: one }) => one)).not.toContain(Name);
  });

  it('names the set and the rule for a person, when the credential may not', async () => {
    const { fake, client, rules } = await both();
    fake.denied.add('ses:DeleteReceiptRule');
    const policy = JSON.stringify(fake.buckets.get(BUCKET)!.policy);
    const { Name } = fake.ruleSets.get('theirs')!.find(({ Recipients }) => Recipients[0] === DOMAIN)!;
    expect(await client.receive!.tearDown(DOMAIN).run(signal())).toEqual({ resources: [], left: [{ kind: 'SES receipt rule set', name: 'theirs' }, { kind: 'SES receipt rule', name: Name }] });
    expect(rules()).toHaveLength(3);
    expect(JSON.stringify(fake.buckets.get(BUCKET)!.policy)).toBe(policy);
    fake.denied.add('ses:DescribeActiveReceiptRuleSet');
    expect((await client.receive!.tearDown(DOMAIN).run(signal())).left).toEqual([{ kind: 'SES receipt rule, if the set that is active holds it', name: Name }]);
  });
});

describe('whether a sender is verified (SU-055)', () => {
  const told = (change: Partial<Verdicts>): Verdicts => ({ spam: 'pass', virus: 'pass', spf: 'pass', dkim: 'unknown', dmarc: 'unknown', ...change });
  const read = { from: { address: 'ada@example.org', key: 'ada@example.org' } };
  const receives = { spam: true, virus: true, dkimComparesFrom: true, largest: 1 };
  it('believes DMARC, or DKIM where there is no DMARC, and only for one sender', () => {
    const all: Verdict[] = ['pass', 'fail', 'gray', 'unknown'];
    const believed = all.flatMap((dmarc) => all.filter((dkim) => verified(told({ dmarc, dkim }), { receives }, read)).map((dkim) => `${dmarc} ${dkim}`));
    expect(believed).toEqual(['pass pass', 'pass fail', 'pass gray', 'pass unknown', 'gray pass']);
    expect(verified(told({ dmarc: 'pass', dkim: 'pass' }), { receives }, { from: null })).toBe(false);
    expect(verified(told({ dmarc: 'pass', dkim: 'pass' }), { receives: false }, read)).toBe(false);
    expect(verified(told({ dmarc: 'gray', dkim: 'pass' }), { receives: { ...receives, dkimComparesFrom: false } }, read)).toBe(false);
  });
});
