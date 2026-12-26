import type { ValueGiven } from '@/lib/email-messages';

/** What a backend copies to send a message, to add a contact and to report what one did (EM-080, EM-630), with the addresses and the IDs of this database. */

const json = (value: unknown, indent = 2) => JSON.stringify(value, null, indent);
/** Inside single quotes for a shell. */
const quoted = (text: string) => text.replaceAll("'", "'\\''");
const indented = (text: string, by: string) => text.split('\n').join(`\n${by}`);

export type Sample = { what: string; note: string; snippets: { runtime: string; code: string; note?: string }[] };

function sample(api: string, path: string, body: unknown, idempotencyKey?: string): Sample['snippets'] {
  return [
    {
      runtime: 'curl',
      code: [
        `curl -s -X POST "${api}${path}" \\`,
        '  -H "Authorization: Bearer $INLET_SECRET_KEY" \\',
        '  -H "Content-Type: application/json" \\',
        ...(idempotencyKey ? [`  -H "Idempotency-Key: ${idempotencyKey}" \\`] : []),
        `  -d '${quoted(json(body))}'`,
      ].join('\n'),
    },
    {
      runtime: 'Node',
      note: 'Save it as example.mjs and run node example.mjs, with Node 18 or later. It needs no package.',
      code: [
        `const response = await fetch('${api}${path}', {`,
        "  method: 'POST',",
        '  headers: {',
        '    Authorization: `Bearer ${process.env.INLET_SECRET_KEY}`,',
        "    'Content-Type': 'application/json',",
        ...(idempotencyKey ? [`    'Idempotency-Key': '${idempotencyKey}',`] : []),
        '  },',
        `  body: JSON.stringify(${indented(json(body), '  ')}),`,
        '});',
        'const answer = await response.json();',
        'if (!response.ok) throw new Error(answer.error.message);',
        'console.log(answer);',
      ].join('\n'),
    },
  ];
}

export function emailSamples({ origin, databaseId, template, list }: { origin: string; databaseId: string; template: { key: string; values: Record<string, ValueGiven> } | null; list: string | null }): Sample[] {
  const api = `${origin}/v1/email-databases/${databaseId}`;
  const about = template?.key ?? 'message';
  return [
    {
      what: 'Send a message',
      note: template
        ? 'delivered@test.inlet is an address of the test connection: put your customer’s in its place. Make the Idempotency-Key from what the message is about, such as the order: repeated with it, a request sends nothing more.'
        : 'No transactional template is published yet, so this one carries its content. delivered@test.inlet is an address of the test connection.',
      snippets: sample(
        api,
        '/messages',
        { to: 'delivered@test.inlet', ...(template ? { template: template.key, values: template.values } : { content: { en: { format: 'blocks', subject: 'Your order is on its way', markdown: 'It leaves today.' } } }), labels: [about] },
        `${about}-A-1042`,
      ),
    },
    {
      what: 'Create a contact and subscribe them',
      note: list
        ? 'Sent again with the same address, it updates the contact. If the list asks for a confirmation, the person receives it and is subscribed once they press Confirm. When they agreed on your own form already, add "consent": "Sign-up form of example.com" beside "list", in the same braces.'
        : 'There is no list yet, so this creates the contact alone.',
      snippets: sample(api, '/contacts', { address: 'ada@example.com', userId: 'user-1', firstName: 'Ada', attributes: { plan: 'pro' }, ...(list ? { subscriptions: [{ list }] } : {}) }),
    },
    {
      what: 'Report what a contact did',
      note: 'It is on the timeline of the contact, and segments and the goals of campaigns read it. Nothing is sent. Repeated with the same eventId, it is recorded once: make it from what happened, such as the order. The contact exists already, or add "createContact": true, which puts them on no list.',
      snippets: sample(api, '/events', { contact: { address: 'ada@example.com' }, name: 'order_paid', params: { total: 42, currency: 'EUR' }, eventId: 'order-A-1042-paid' }),
    },
  ];
}
