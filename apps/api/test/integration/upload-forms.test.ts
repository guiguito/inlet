import net from 'node:net';
import { ListMultipartUploadsCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, ids, referenceDefinition, type Harness } from '../setup/harness.js';
import { asAdmin, createIntent, createProject, enableHostedForm, hostedIntent, setupPublishedForm } from '../setup/api.js';
import { TEST_BUCKET, TEST_ENV } from '../setup/config.js';

/** Every route that takes a file in a form: one it cannot read is the caller's mistake, never a failure of the server. */
describe('uploads whose form cannot be read', () => {
  let h: Harness;
  /** Each route by name: its address, the headers that open it, a file it takes and a field that goes with it. */
  let routes: Record<string, { url: string; headers: Record<string, string>; good: Buffer; field: [string, string] }>;
  let origin: string;
  let png: Buffer;

  beforeAll(async () => {
    h = await createHarness();
    origin = await h.app.listen({ host: '127.0.0.1', port: 0 });
    png = await sharp(Buffer.alloc(200 * 200 * 3, 7), { raw: { width: 200, height: 200, channels: 3 } }).png().toBuffer();
  });
  afterAll(() => h.close());
  beforeEach(async () => {
    await h.reset();
    const f = ids();
    const form = await setupPublishedForm(h, referenceDefinition(f));
    const { slug } = await enableHostedForm(h, form.databaseId);
    const [intent, hosted] = [await createIntent(h, form.publishableKey, form.databaseId), await hostedIntent(h, slug)];
    const email = (await asAdmin(h, 'POST', `/v1/projects/${await createProject(h, 'Shop')}/email-databases`, { name: 'Harbour' })).json().id as string;
    routes = {
      screenshot: { url: `/v1/feedback-databases/${form.databaseId}/submission-intents/${intent.intentId}/attachments`, headers: { authorization: `Bearer ${form.publishableKey}`, 'x-inlet-intent-token': intent.token }, good: png, field: ['questionId', f.shot] },
      'hosted screenshot': { url: `/v1/hosted/${slug}/submission-intents/${hosted.intentId}/attachments`, headers: { 'x-inlet-intent-token': hosted.token }, good: png, field: ['questionId', f.shot] },
      logo: { url: `/v1/feedback-databases/${form.databaseId}/hosted-form/logo`, headers: { cookie: h.cookie }, good: png, field: ['alt', 'Harbour'] },
      media: { url: `/v1/email-databases/${email}/media`, headers: { cookie: h.cookie }, good: png, field: ['alternativeText', 'Harbour'] },
      import: { url: `/v1/email-databases/${email}/imports`, headers: { cookie: h.cookie }, good: Buffer.from('email\nada@example.com\n'), field: ['note', 'x'] },
    };
  });

  const FORM = 'multipart/form-data; boundary=x';
  const file = (name: string) => `--x\r\ncontent-disposition: form-data; name="file"; filename="${name}"\r\n\r\nabc,def`;
  const field = '--x\r\ncontent-disposition: form-data; name="questionId"\r\n\r\nq1\r\n';
  const BODIES: [string, string, string][] = [
    ['cut short in the file', FORM, file('a.png')],
    ['cut short in the headers of a part', FORM, `${field}--x\r\ncontent-disposition: form-data; na`],
    ['cut short in a field', FORM, '--x\r\ncontent-disposition: form-data; name="questionId"\r\n\r\nq'],
    ['without a boundary', 'multipart/form-data', 'x'],
    ['nothing of a form', FORM, 'nothing of a form'],
    ['empty', FORM, ''],
    ['of no part', FORM, '--x--\r\n'],
  ];

  it.each(['screenshot', 'hosted screenshot', 'logo', 'media', 'import'])('%s: answers 400 in the error shape of the API', async (name) => {
    const { url, headers } = routes[name]!;
    const answers: unknown[] = [];
    for (const [what, type, payload] of BODIES) {
      const answer = await h.app.inject({ method: 'POST', url, headers: { ...headers, 'content-type': type }, payload });
      const { error } = answer.json();
      answers.push([what, answer.statusCode, error?.code, typeof error?.details?.[0]?.path]);
    }
    expect(answers).toEqual(BODIES.map(([what]) => [what, 400, 'validation_failed', 'string']));
  });

  it.each(['screenshot', 'hosted screenshot', 'logo', 'media'])('%s: refuses a body that is no form with 415, and a second file', async (name) => {
    const { url, headers } = routes[name]!;
    const json = await h.app.inject({ method: 'POST', url, headers, payload: { file: 'abc' } });
    expect([json.statusCode, json.json().error.code]).toEqual([415, 'unsupported_media_type']);
    const two = await h.app.inject({ method: 'POST', url, headers: { ...headers, 'content-type': FORM }, payload: `${file('a.png')}\r\n${file('b.png')}\r\n--x--\r\n` });
    expect([two.statusCode, two.json().error.code]).toEqual([400, 'validation_failed']);
  });

  // --- As a browser and a slow line send them -------------------------------------------

  const NAMES = ['screenshot', 'hosted screenshot', 'logo', 'media', 'import'];
  /** Sent by `fetch`, whose forms are a browser's. */
  const send = async (name: string, parts: [string, string | Buffer][]) => {
    const { url, headers } = routes[name]!;
    const form = new FormData();
    for (const [field, value] of parts) {
      if (typeof value === 'string') form.append(field, value);
      else form.append(field, new Blob([new Uint8Array(value)], { type: 'image/png' }), 'Été "1".png');
    }
    const answer = await fetch(origin + url, { method: 'POST', headers, body: form });
    return { status: answer.status, body: (await answer.json()) as { error?: { code: string }; logoAlt?: string } };
  };
  const partOf = (name: string, bytes: Buffer) => Buffer.concat([Buffer.from(`--x\r\ncontent-disposition: form-data; name="${name}"; filename="a.png"\r\n\r\n`), bytes, Buffer.from('\r\n')]);
  /** Piece by piece, without a length. Answers the status, or nothing when the sender goes away after the last piece. */
  const slowly = (name: string, pieces: Buffer[], goesAway = false): Promise<string> =>
    new Promise((resolve, reject) => {
      const { url, headers } = routes[name]!;
      const socket = net.connect(Number(new URL(origin).port), '127.0.0.1');
      let answer = '';
      socket.on('data', (bytes: Buffer) => { answer += bytes; });
      socket.on('error', () => undefined).on('close', () => resolve(answer.slice(9, 12)));
      const write = async () => {
        socket.write(`POST ${url} HTTP/1.1\r\nhost: inlet\r\nconnection: close\r\ntransfer-encoding: chunked\r\ncontent-type: ${FORM}\r\n${Object.entries(headers).map(([key, value]) => `${key}: ${value}\r\n`).join('')}\r\n`);
        for (const piece of pieces) {
          socket.write(Buffer.concat([Buffer.from(`${piece.length.toString(16)}\r\n`), piece, Buffer.from('\r\n')]));
          await new Promise((next) => setTimeout(next, 100));
        }
        if (goesAway) socket.destroy();
        else socket.write('0\r\n\r\n');
      };
      write().catch(reject);
    });
  const END = Buffer.from('--x--\r\n');

  it.each(NAMES)('%s: takes a good file, with its field before it, after it, and in pieces', async (name) => {
    const { good, field } = routes[name]!;
    const ok = name === 'logo' ? 200 : 201;
    expect((await send(name, [field, ['file', good]])).status).toBe(ok);
    expect((await send(name, [['file', good], field])).status).toBe(ok);
    const whole = Buffer.concat([Buffer.from(`--x\r\ncontent-disposition: form-data; name="${field[0]}"\r\n\r\n${field[1]}\r\n`), partOf('file', good), END]);
    expect(await slowly(name, [whole.subarray(0, 90), whole.subarray(90, 220), whole.subarray(220)])).toBe(String(ok));
  });

  it.each(NAMES)('%s: refuses a second file however late it comes, no file, and one that is empty or damaged, with 400', async (name) => {
    const { good, field } = routes[name]!;
    expect(await slowly(name, [partOf('file', good), partOf('file', good), END])).toBe('400');
    expect(await send(name, [field])).toMatchObject({ status: 400, body: { error: { code: 'validation_failed' } } });
    expect(await send(name, [field, ['picture', good]])).toMatchObject({ status: 400, body: { error: { code: 'validation_failed' } } });
    const code = name === 'import' ? 'validation_failed' : 'unsupported_image_format';
    expect(await send(name, [field, ['file', Buffer.alloc(0)]])).toMatchObject({ status: 400, body: { error: { code } } });
    const damaged = name === 'import' ? Buffer.from([0x61, 0xff, 0xfe]) : good.subarray(0, good.length - 30);
    expect(await send(name, [field, ['file', damaged]])).toMatchObject({ status: 400, body: { error: { code } } });
  });

  it.each(['screenshot', 'hosted screenshot', 'logo', 'media'])('%s: refuses a file over the limit with 413', async (name) => {
    expect(await send(name, [routes[name]!.field, ['file', Buffer.alloc(10 * 1024 * 1024 + 1, 1)]])).toMatchObject({ status: 413, body: { error: { code: 'file_too_large' } } });
  });

  it('keeps nothing of a form refused, or whose sender went away', async () => {
    const s3 = new S3Client({ endpoint: TEST_ENV.INLET_S3_ENDPOINT, region: TEST_ENV.INLET_S3_REGION, forcePathStyle: true, credentials: { accessKeyId: TEST_ENV.INLET_S3_ACCESS_KEY_ID, secretAccessKey: TEST_ENV.INLET_S3_SECRET_ACCESS_KEY } });
    const stored = async () => {
      let [keys, token]: [number, string | undefined] = [0, undefined];
      do {
        const page: { KeyCount?: number; NextContinuationToken?: string } = await s3.send(new ListObjectsV2Command({ Bucket: TEST_BUCKET, ContinuationToken: token }));
        [keys, token] = [keys + (page.KeyCount ?? 0), page.NextContinuationToken];
      } while (token);
      return [keys, (await s3.send(new ListMultipartUploadsCommand({ Bucket: TEST_BUCKET }))).Uploads?.length ?? 0];
    };
    const before = await stored();
    const long = Buffer.from('email\n'.padEnd(12 * 1024 * 1024, 'ada@example.com\n'));
    for (const name of NAMES) {
      await slowly(name, [partOf('file', name === 'import' ? long : routes[name]!.good).subarray(0, -10)], true);
      await slowly(name, [partOf('file', routes[name]!.good), partOf('file', routes[name]!.good), END]);
    }
    await expect.poll(stored, { timeout: 5_000 }).toEqual(before);
    s3.destroy();
    expect((await fetch(`${origin}/v1/health`)).status).toBe(200);
  });

  it("holds a logo's alternative text to what its settings take", async () => {
    expect(await send('logo', [['file', png], ['alt', 'x'.repeat(201)]])).toMatchObject({ status: 400, body: { error: { code: 'validation_failed', details: [{ path: 'alt' }] } } });
    expect(await send('logo', [['file', png], ['alt', ` ${'x'.repeat(200)} `]])).toMatchObject({ status: 200, body: { logoAlt: 'x'.repeat(200) } });
    expect((await send('logo', [['file', png]])).body.logoAlt).toBeNull();
  });
});
