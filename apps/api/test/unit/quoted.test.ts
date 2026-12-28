import { describe, expect, it } from 'vitest';
import { foldAt, quoteIn } from '../../src/services/email/inbound/quoted.js';

/** Folding what is quoted and the signature (SU-059): never discarded, and in doubt left as it is. */

const QUOTE = '> Does the window open?\n>\n> The team\n';
const outlook = (from: string, sent: string, to: string, subject: string) =>
  `________________________________\n${from} Support <help@support.example.com>\n${sent} 12/12/2026 10:00\n${to} Ana Example <ana@example.org>\n${subject} Re: The window\n\nDoes the window open?\n`;

/** What each client writes above what it quotes, in English, French, German and Spanish. */
const CLIENTS: Record<string, string[]> = {
  // Gmail breaks the line where it is long.
  Gmail: [
    `On Sat, Dec 12, 2026 at 10:00 AM Support <help@support.example.com>\nwrote:\n\n${QUOTE}`,
    `Le sam. 12 déc. 2026 à 10:00, Support <help@support.example.com> a\nécrit :\n\n${QUOTE}`,
    `Am Sa., 12. Dez. 2026 um 10:00 Uhr schrieb Support <\nhelp@support.example.com>:\n\n${QUOTE}`,
    `El sáb, 12 dic 2026 a las 10:00, Support (<help@support.example.com>)\nescribió:\n\n${QUOTE}`,
  ],
  Outlook: [
    outlook('From:', 'Sent:', 'To:', 'Subject:'),
    outlook('De :', 'Envoyé :', 'À :', 'Objet :'),
    outlook('Von:', 'Gesendet:', 'An:', 'Betreff:'),
    outlook('De:', 'Enviado:', 'Para:', 'Asunto:'),
  ],
  'Apple Mail': [
    `On 12 Dec 2026, at 10:00, Support <help@support.example.com> wrote:\n\n${QUOTE}`,
    `Le 12 déc. 2026 à 10:00, Support <help@support.example.com> a écrit :\n\n${QUOTE}`,
    `Am 12.12.2026 um 10:00 schrieb Support <help@support.example.com>:\n\n${QUOTE}`,
    `El 12 dic 2026, a las 10:00, Support <help@support.example.com> escribió:\n\n${QUOTE}`,
  ],
  Thunderbird: [
    `On 12/12/2026 10:00, Support wrote:\n${QUOTE}`,
    `Le 12/12/2026 à 10:00, Support a écrit\u00a0:\n${QUOTE}`,
    `Am 12.12.26 um 10:00 schrieb Support:\n${QUOTE}`,
    `El 12/12/26 a las 10:00, Support escribió:\n${QUOTE}`,
  ],
  Proton: [
    `On Saturday, December 12th, 2026 at 10:00, Support <help@support.example.com> wrote:\n\n${QUOTE}`,
    `Le samedi 12 décembre 2026 à 10:00, Support <help@support.example.com> a écrit :\n\n${QUOTE}`,
    `Am Samstag, 12. Dezember 2026 um 10:00 schrieb Support <help@support.example.com>:\n\n${QUOTE}`,
    `El sábado, 12 de diciembre de 2026 a las 10:00, Support <help@support.example.com> escribió:\n\n${QUOTE}`,
  ],
};

const ANSWER = 'It opens now.\n\nThank you: 2 of 2 work.\n\n';
const nothing = (text: string) => expect(foldAt(text)).toEqual({ shown: text, folded: '' });

describe('foldAt', () => {
  it.each(Object.keys(CLIENTS))('folds what %s quotes, in English, French, German and Spanish', (client) => {
    for (const quoted of CLIENTS[client]!) {
      expect(foldAt(ANSWER + quoted)).toEqual({ shown: ANSWER, folded: quoted });
      const crlf = (text: string) => text.replace(/\n/g, '\r\n');
      expect(foldAt(crlf(ANSWER + quoted))).toEqual({ shown: crlf(ANSWER), folded: crlf(quoted) });
    }
  });

  it('folds nothing when the person answers between the quoted lines', () => {
    const [attribution] = CLIENTS.Thunderbird!;
    nothing(`${attribution}\nYes.\n\n> And the other one?\n\nNo.\n`);
    nothing(`${attribution}\nYes.\n\n> And the other one?\n`);
    nothing(`${attribution}\nIt opens now.\n`);
    // Under a separator too: what stands between it and the quote is not a signature then.
    nothing(`Hello\n-- \n${QUOTE}Yes.\n> And the other one?\n`);
  });

  it('folds the signature after "-- " and after "Sent from my iPhone"', () => {
    for (const signature of [
      '-- \nAna Example\nThe shop, example.org\n', 'Sent from my iPhone\n', 'Envoyé de mon iPhone\n', 'Von meinem iPhone gesendet\n', 'Enviado desde mi iPhone', 'Get Outlook for iOS\n',
      'Sent with Proton Mail secure email.\n\n',
    ]) {
      expect(foldAt(ANSWER + signature)).toEqual({ shown: ANSWER, folded: signature });
      const quoted = signature + '\n' + CLIENTS['Apple Mail']![0];
      expect(foldAt(ANSWER + quoted), signature).toEqual({ shown: ANSWER, folded: quoted });
    }
    // Thunderbird can put it below what it quotes.
    const below = `${CLIENTS.Thunderbird![0]}\n-- \nAna\n`;
    expect(foldAt(ANSWER + below)).toEqual({ shown: ANSWER, folded: below });
  });

  it('folds nothing in doubt', () => {
    nothing('');
    nothing(ANSWER);
    // The whole message would be folded.
    nothing(CLIENTS.Gmail![0]!);
    nothing('Sent from my iPhone\n');
    // What somebody forwards is what they write about.
    nothing(`Please look at this.\n\n---------- Forwarded message ---------\nFrom: Bob <bob@example.net>\nDate: Sat, Dec 12, 2026\nSubject: The window\nTo: Ana <ana@example.org>\n\nIt is broken.\n`);
    nothing(`Please look at this.\n\nBegin forwarded message:\n\n> From: Bob <bob@example.net>\n> It is broken.\n`);
    // Outlook announces it by the subject alone.
    for (const start of ['FW:', 'TR :', 'WG:', 'RV:', 'Fwd:']) nothing(`Please look at this.\n\n${CLIENTS.Outlook![0]!.replace('Subject: Re:', `Subject: ${start}`)}`);
    // Words that only look like a signature, a separator or a header.
    nothing('The mail was sent from my iPhone and it broke.\nWhat now?\n');
    nothing('Sent from my iPhone\nPS: call me.\n');
    nothing(`One\n-- \n${'A long second part.\n'.repeat(30)}`);
    nothing('From: the shop\nI bought two.\n');
  });

  it('leaves to the reader the line above a quote that names nobody', () => {
    expect(foldAt('On reflection, as Bob wrote:\n> It is broken.\n')).toEqual({ shown: 'On reflection, as Bob wrote:\n', folded: '> It is broken.\n' });
  });

  it('loses nothing and does not hang, whatever the text', () => {
    for (const text of ['>'.repeat(900_000), '> \n'.repeat(300_000), 'From: a\n'.repeat(100_000), `On 1 ${'a '.repeat(400_000)}\n> b`, '\n'.repeat(900_000), 'a\n'.repeat(2_000_000), '-- \n'.repeat(200_000)]) {
      const start = performance.now();
      const { shown, folded } = foldAt(text);
      expect(shown + folded === text).toBe(true);
      expect(performance.now() - start).toBeLessThan(10_000);
    }
  });
});

describe('what is quoted, apart from the signature, in what was folded', () => {
  const signature = '-- \nAna Example\nThe Harbour Company';
  it.each(Object.entries(CLIENTS).flatMap(([client, quotes]) => quotes.map((quote, i) => [`${client} ${i}`, quote] as const)))('%s, with a signature above it or none', (_client, quote) => {
    for (const above of ['', `${signature}\n\n`]) {
      const { folded } = foldAt(`It opens now.\n\n${above}${quote}`);
      const parts = quoteIn(folded.trim())!;
      expect(parts.before.trim()).toBe(above.trim());
      expect(`${parts.quote}\n${parts.after}`.trim()).toBe(quote.trim());
    }
  });
  it('a signature below the quote, and one alone', () => {
    expect(quoteIn(`${QUOTE}\n${signature}`)).toMatchObject({ before: '', after: signature });
    expect(quoteIn(signature)).toBeNull();
  });
});
