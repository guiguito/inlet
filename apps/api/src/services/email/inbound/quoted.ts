/**
 * Where the quoted message and the signature begin (SU-059). They are folded, never discarded, and only
 * at the end of a text: whatever is in doubt stays in sight, since an answer that is folded is not read.
 */

/** Longer than anybody writes: shown whole. */
const TEXT_MAX = 1_000_000;
/** Longer than any line looked for here. It keeps the patterns below short of work. */
const LINE_MAX = 500;
/** What follows "-- " is a signature up to this many lines; beyond, it may be a separator somebody drew. */
const SIGNATURE_LINES = 15;

/** What Gmail, Apple Mail, Thunderbird and Proton write above a quote, each in one of the four languages. */
const ATTRIBUTION = /^(?:On .* wrote|Le .* a écrit|Am .* schrieb .*|El .* escribió) ?:$/;
/** Outlook marks no line: it writes the headers of the message above it. */
const FROM = /^\*?(?:From|De|Von) ?:/;
const SENT = /^\*?(?:Sent|Date|Envoyé|Gesendet|Datum|Enviado(?: el)?|Fecha) ?:/;
const SUBJECT = /^\*?(?:Subject|Objet|Betreff|Asunto) ?:/;
/** What Outlook puts before the subject of what is forwarded. It writes nothing above it. */
const FORWARDED_SUBJECT = /^\*?(?:Subject|Objet|Betreff|Asunto) ?:\*? ?(?:FW|Fwd|TR|WG|RV) ?:/i;
const RULE = /^(?:[-_]{5,}|-{2,} ?(?:Original Message|Message d['’]origine|Message original|Ursprüngliche Nachricht|Mensaje original) ?-{2,})$/i;
/** What is forwarded is what the person writes about, so it is not folded. */
const FORWARDED = /^(?:-{2,} ?)?(?:(?:Begin )?forwarded message|(?:Début du )?message (?:transféré|réexpédié)|(?:Anfang der )?weitergeleiteten? Nachricht|(?:Inicio del )?mensaje reenviado)/i;
/** What an application signs with by itself. */
const DEVICE =
  /^(?:Sent from my .{1,40}|Envoyé (?:de|depuis) mon .{1,40}|Von meinem .{1,40} gesendet|Enviado desde mi .{1,40}|(?:Sent (?:from|with)|Envoyé (?:avec|depuis|à partir de)|Gesendet (?:mit|von)|Enviado (?:con|desde)) .{0,40}(?:Outlook|Proton ?Mail|Yahoo ?Mail).{0,40}|(?:Get|Obtenir|Téléchargez|Holen Sie sich|Obtener|Descargar) Outlook (?:for|pour|für|para) (?:iOS|Android))$/i;

/** `isFolded`: a text that was folded already, in which nothing is of whoever answers between the lines. */
function reader(raw: readonly string[], isFolded = false) {
  /** A line as the patterns read it: one kind of space, none around it, and no address of a link. */
  const line = (i: number): string => {
    const one = raw[i] ?? '';
    return one.length > LINE_MAX ? '…' : one.normalize('NFC').replace(/[(<]https?:[^)>]*[)>]/g, '').replace(/\s+/g, ' ').trim();
  };
  const isBlank = (i: number) => raw[i]!.trim() === '';
  const isQuoted = (i: number) => raw[i]!.startsWith('>');
  /** The line that is not blank above `i`, or -1. */
  const above = (i: number): number => {
    do i--; while (i >= 0 && isBlank(i));
    return i;
  };
  const fromRule = (i: number): number => (RULE.test(line(above(i))) ? above(i) : i);

  /** Where a quote that runs to `end` begins, with the line that names its author. */
  const quoteBefore = (end: number): number | null => {
    for (let i = 0; i < end; i++) {
      if (!FROM.test(line(i))) continue;
      const next: string[] = [];
      for (let j = i + 1; j < end && j < i + 20 && next.length < 8; j++) if (!isBlank(j)) next.push(line(j));
      if (next.some((each) => SENT.test(each)) && next.some((each) => SUBJECT.test(each))) return FORWARDED.test(line(above(i))) || next.some((each) => FORWARDED_SUBJECT.test(each)) ? null : fromRule(i);
    }
    let start = end;
    while (start > 0 && (isQuoted(start - 1) || isBlank(start - 1))) start--;
    while (start < end && isBlank(start)) start++;
    if (start === end) return null;
    // Quoted lines further up: the person answered between them.
    if (!isFolded) for (let i = 0; i < start; i++) if (isQuoted(i)) return null;
    const last = above(start);
    if (FORWARDED.test(line(last))) return null;
    // A long attribution is broken over two or three lines. One without a date may be a sentence of the person's.
    for (let first = last, joined = ''; first >= 0 && first > last - 3; first--) {
      joined = `${line(first)} ${joined}`.trim();
      if (/\d/.test(joined) && ATTRIBUTION.test(joined)) return fromRule(first);
    }
    return start;
  };

  /** Where a signature that runs to `end` begins. */
  const signatureBefore = (end: number): number | null => {
    const last = above(end);
    for (let i = last, lines = 0; i >= 0 && lines <= SIGNATURE_LINES; i = above(i), lines++) {
      if (/^--[ \u00A0]\r?$/.test(raw[i]!)) return i;
      if (isQuoted(i) || FORWARDED.test(line(i))) break;
    }
    return last >= 0 && DEVICE.test(line(last).replace(/\.$/, '')) ? last : null;
  };
  return { quoteBefore, signatureBefore };
}

export function foldAt(text: string): { shown: string; folded: string } {
  const whole = { shown: text, folded: '' };
  if (text.length > TEXT_MAX) return whole;
  const raw = text.split('\n');
  const { quoteBefore, signatureBefore } = reader(raw);

  let at = quoteBefore(raw.length);
  if (at === null) {
    // A signature below the quote, or one alone.
    const signature = signatureBefore(raw.length);
    if (signature === null) return whole;
    at = quoteBefore(signature) ?? signature;
  } else at = signatureBefore(at) ?? at;

  const shown = raw.slice(0, at).map((each) => `${each}\n`).join('');
  return shown.trim() === '' ? whole : { shown, folded: text.slice(shown.length) };
}

/** What `foldAt` folded, apart: what is quoted, with the line that names its author, and what stands around it, which is the signature. Null: nothing is quoted. */
export function quoteIn(folded: string): { before: string; quote: string; after: string } | null {
  const raw = folded.split('\n');
  const { quoteBefore, signatureBefore } = reader(raw, true);
  let end = raw.length;
  let at = quoteBefore(end);
  if (at === null) {
    end = signatureBefore(raw.length) ?? end;
    at = quoteBefore(end);
  }
  return at === null ? null : { before: raw.slice(0, at).join('\n'), quote: raw.slice(at, end).join('\n'), after: raw.slice(end).join('\n') };
}
