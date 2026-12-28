import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ApiError } from '@/lib/api';
import { emailApi } from '@/lib/email';
import { frameDocument } from '@/lib/email-frame';
import { messagesApi, type ExpectedValue, type RenderAsk, type Rendered, type ValueGiven } from '@/lib/email-messages';
import { useWidth } from '@/lib/chart';
import { languageName } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Problem } from '@/components/page-parts';
import { errorText, Failed, Field, peopleKey, useAct, usePeople } from './parts';

/** A message as a reader gets it, by the code that sends it (EM-441). */

/** One choice among a few, beside the thing it changes. */
export function Switcher<T extends string>({ label, options, value, onChange }: { label: string; options: readonly { value: T; label: string }[]; value: T; onChange: (value: T) => void }) {
  return (
    <div className="flex w-fit max-w-full gap-0.5 overflow-x-auto rounded-lg bg-secondary p-1" role="group" aria-label={label}>
      {options.map((option) => (
        <Button key={option.value} type="button" size="sm" variant="ghost" aria-pressed={option.value === value} className={cn('h-6 px-2.5', option.value === value ? 'bg-card shadow-xs hover:bg-card' : 'text-muted-foreground')} onClick={() => onChange(option.value)}>
          {option.label}
        </Button>
      ))}
    </div>
  );
}

const WIDTHS = { phone: 390, desktop: 720 } as const;
/** Once for what was written in it. A second time, it went somewhere, whatever way was found: it is gone at once, with the page it had opened. `key`: what is written in it. */
function SealedFrame({ source, title, style }: { source: string; title: string; style: CSSProperties }) {
  const loads = useRef(0);
  const [left, setLeft] = useState(false);
  if (left) return <CannotShow>The message tried to open another page, so it was taken away.</CannotShow>;
  return <iframe title={title} sandbox="" referrerPolicy="no-referrer" srcDoc={source} onLoad={() => (loads.current += 1) > 1 && setLeft(true)} className="mx-auto block border-0" style={style} />;
}
const CannotShow = ({ children }: { children: ReactNode }) => (
  <p role="alert" className="h-full bg-card p-4 text-sm text-foreground">
    {children}
  </p>
);

/** The HTML of a message in a frame that runs nothing (EM-092). Wider than its place, it is drawn smaller, and stays as wide for the message. */
export function MessageFrame({ html, width, dark, remote, stranger = false, title, className }: { html: string; width: keyof typeof WIDTHS; dark: boolean; remote: boolean; stranger?: boolean; title: string; className?: string }) {
  const [box, room] = useWidth<HTMLDivElement>(WIDTHS[width]);
  const source = useMemo(() => frameDocument(html, { dark, remote, stranger }), [html, dark, remote, stranger]);
  const scale = Math.min(1, room / WIDTHS[width]);
  // `--frame-room`: of a place that stays in sight, what the window leaves it.
  const tall = `min(${640 * scale}px, var(--frame-room, 640px))`;
  return (
    <div ref={box} className={cn('mx-auto overflow-hidden rounded-md border', dark ? 'bg-[#111]' : 'bg-white', className)} style={{ height: tall, maxWidth: WIDTHS[width] + 2 }}>
      {source === null ? (
        <CannotShow>This message cannot be shown as it was sent.</CannotShow>
      ) : (
        <SealedFrame key={source} source={source} title={title} style={{ width: WIDTHS[width], height: `calc(${tall} / ${scale})`, transform: scale < 1 ? `scale(${scale})` : undefined, transformOrigin: 'top left' }} />
      )}
    </div>
  );
}

export function Heads({ message }: { message: Pick<Rendered, 'from' | 'subject' | 'preheader'> }) {
  const line = (name: string, value: ReactNode) => (
    <div className="grid grid-cols-[5rem_minmax(0,1fr)] gap-2">
      <dt className="text-muted-foreground">{name}</dt>
      <dd className="break-words" dir="auto">
        {value}
      </dd>
    </div>
  );
  return (
    <dl className="space-y-1 text-[13px]" data-testid="message-heads">
      {line('From', `${message.from.name} <${message.from.address}>`)}
      {message.from.replyTo ? line('Replies to', message.from.replyTo) : null}
      {line('Subject', <span className="font-medium">{message.subject || 'No subject'}</span>)}
      {message.preheader ? line('Preheader', message.preheader) : null}
    </dl>
  );
}

export type Part = 'html' | 'text' | 'source';
export const PARTS = [
  { value: 'html', label: 'As sent' },
  { value: 'text', label: 'Plain text' },
  { value: 'source', label: 'Source' },
] as const satisfies readonly { value: Part; label: string }[];

/** One part of a message, by the choices around it. */
export function MessageView({ message, remote, title, start = window.innerWidth < 640 ? 'phone' : 'desktop' }: { message: Pick<Rendered, 'html' | 'text' | 'direction'>; remote: boolean; title: string; start?: keyof typeof WIDTHS }) {
  const [part, setPart] = useState<Part>('html');
  const [width, setWidth] = useState<keyof typeof WIDTHS>(start);
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  // The format `text` has no other part.
  const shown = message.html === null ? 'text' : part;
  const plain = 'max-h-[40rem] overflow-auto whitespace-pre-wrap break-words rounded-md border bg-card p-4 font-mono text-[12.5px] leading-relaxed';
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        {message.html === null ? <p className="text-[13px] text-muted-foreground">This format is plain text only.</p> : <Switcher label="Part of the message" options={PARTS} value={shown} onChange={setPart} />}
        {shown === 'html' ? (
          <>
            <Switcher label="Width" options={[{ value: 'phone', label: 'Phone' }, { value: 'desktop', label: 'Desktop' }]} value={width} onChange={setWidth} />
            <Switcher label="Background" options={[{ value: 'light', label: 'Light' }, { value: 'dark', label: 'Dark' }]} value={theme} onChange={setTheme} />
          </>
        ) : null}
      </div>
      {shown === 'html' && message.html !== null ? (
        <MessageFrame html={message.html} width={width} dark={theme === 'dark'} remote={remote} title={title} />
      ) : (
        <pre tabIndex={0} dir={shown === 'source' ? 'ltr' : message.direction} className={plain} data-testid={`message-${shown}`}>
          {shown === 'source' ? message.html : message.text}
        </pre>
      )}
    </div>
  );
}

const WAIT_MS = 400;
export function useSettled<T>(value: T, ms = WAIT_MS): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(value), ms);
    return () => window.clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

/** Who the message is shown for. */
export type Reader = { kind: 'sample' } | { kind: 'contact'; id: string; address: string };

/** The live preview. `ask` is what is being written; the server compiles it a moment after the last change. */
export function Preview({ ask, reader, start, fromName }: { ask: RenderAsk; reader?: Reader; start?: keyof typeof WIDTHS; /** Of a message that leaves under another name than its sender's. */ fromName?: string | null }) {
  const { database } = usePeople();
  const settled = useSettled(JSON.stringify({ ...ask, ...(reader?.kind === 'contact' ? { contactId: reader.id } : {}) }));
  const shown = useQuery({
    queryKey: peopleKey(database.id, 'render', settled),
    queryFn: ({ signal }) => messagesApi.render(database.id, JSON.parse(settled) as RenderAsk, signal),
    placeholderData: keepPreviousData,
    // Every pause while writing makes one.
    gcTime: 30_000,
    staleTime: 10_000,
    retry: false,
  });
  // What was last whole stays on screen, under what stops the present one.
  const [last, setLast] = useState<Rendered>();
  useEffect(() => {
    if (shown.data && !shown.isPlaceholderData) setLast(shown.data);
  }, [shown.data, shown.isPlaceholderData]);
  const message = shown.data ?? last;
  const mistakes = shown.error instanceof ApiError && shown.error.code === 'content_invalid' ? shown.error : null;
  return (
    <div className="space-y-3" data-testid="preview" aria-busy={shown.isFetching}>
      {mistakes ? (
        <div role="note" className="rounded-md border border-warning/60 bg-warning/10 px-3 py-2 text-[13px]">
          <p className="font-medium">{message ? 'This is the last version without a mistake.' : 'There is nothing to show yet.'}</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-4">{mistakes.details.length > 0 ? mistakes.details.slice(0, 5).map((one, index) => <li key={index}>{one.message}</li>) : <li>{mistakes.message}</li>}</ul>
        </div>
      ) : shown.error ? (
        <Failed error={shown.error} retry={shown.refetch} />
      ) : null}
      {message ? (
        <>
          <Heads message={fromName ? { ...message, from: { ...message.from, name: fromName } } : message} />
          {ask.language && message.language !== ask.language && !shown.isPlaceholderData ? <p className="text-[13px] text-muted-foreground">Shown in {languageName(message.language) ?? message.language}.</p> : null}
          <MessageView message={message} remote title="Preview of the message" {...(start ? { start } : {})} />
          {message.emptyValues.length > 0 && !mistakes ? (
            <p className="text-[13px] text-muted-foreground">
              Empty for this reader: <span className="font-mono text-[12.5px]">{message.emptyValues.join(', ')}</span>. Add a fallback after a bar, such as {'{{first_name | "there"}}'}.
            </p>
          ) : null}
        </>
      ) : shown.error ? null : (
        <Skeleton className="h-96" />
      )}
    </div>
  );
}

/** EM-441: a real contact, found by their address, which stays out of the address of the page. */
export function ReaderChoice({ reader, onChange }: { reader: Reader; onChange: (reader: Reader) => void }) {
  const { database } = usePeople();
  const [asking, setAsking] = useState(false);
  const [address, setAddress] = useState('');
  const find = useAct({
    mutationFn: () => emailApi.findContact(database.id, address.trim()),
    onSuccess: (contact) => {
      onChange({ kind: 'contact', id: contact.id, address: contact.address });
      setAsking(false);
    },
  });
  return (
    <div className="flex flex-wrap items-center gap-2 text-[13px]">
      <span className="min-w-0 break-all text-muted-foreground">Shown for {reader.kind === 'sample' ? 'Ada Lovelace, a sample contact' : reader.address}</span>
      <Button type="button" size="sm" variant="outline" onClick={() => (find.reset(), setAsking(true))}>
        Show for a contact
      </Button>
      {reader.kind === 'contact' ? (
        <Button type="button" size="sm" variant="ghost" onClick={() => onChange({ kind: 'sample' })}>
          Back to the sample
        </Button>
      ) : null}
      <Dialog open={asking} onOpenChange={setAsking}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Show the message for a contact</DialogTitle>
            <DialogDescription>With their name, attributes, tags and lists. Nothing is sent.</DialogDescription>
          </DialogHeader>
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              event.stopPropagation();
              find.mutate();
            }}
          >
            <Field label="Their address">{(id) => <Input id={id} type="email" autoComplete="off" value={address} onChange={(event) => setAddress(event.target.value)} />}</Field>
            <Problem>{find.error ? (find.error instanceof ApiError && find.error.code === 'not_found' ? 'No contact has this address.' : errorText(find.error)) : null}</Problem>
            <DialogFooter>
              <Button type="submit" disabled={find.isPending || address.trim() === ''}>
                Show it
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}

// --- Values typed (EM-080, EM-441) -------------------------------------------------------

/** What is typed for each expected value: text, whatever the type, until it is sent. */
export type TypedValues = Record<string, string>;
export const examplesOf = (values: ExpectedValue[]): TypedValues => Object.fromEntries(values.map(({ key, type, example }) => [key, type === 'instant' ? String(example) : String(example)]));

/** As the request takes them, with what is wrong by key. One that is empty and not required is left out. */
export function valuesOf(expected: ExpectedValue[], typed: TypedValues): { values: Record<string, ValueGiven>; problems: Record<string, string> } {
  const values: Record<string, ValueGiven> = {};
  const problems: Record<string, string> = {};
  for (const { key, type, required } of expected) {
    const text = typed[key] ?? '';
    if (text.trim() === '') {
      if (required) problems[key] = `${key} is required.`;
    } else if (type === 'number') {
      if (Number.isFinite(Number(text))) values[key] = Number(text);
      else problems[key] = `${key} is a number.`;
    } else if (type === 'boolean') values[key] = text === 'true';
    else if (type === 'instant') {
      const time = new Date(text);
      if (Number.isNaN(time.getTime())) problems[key] = `${key} is a time, such as 2027-01-31T09:00:00Z.`;
      else values[key] = /T.*(?:Z|[+-]\d\d:\d\d)$/.test(text) ? text : time.toISOString();
    } else values[key] = text;
  }
  return { values, problems };
}

export function ValueFields({ expected, typed, onChange, problems = {} }: { expected: ExpectedValue[]; typed: TypedValues; onChange: (typed: TypedValues) => void; problems?: Record<string, string> }) {
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2" data-testid="value-fields">
      {expected.map(({ key, type, required, example }) => {
        const set = (text: string) => onChange({ ...typed, [key]: text });
        const problem = problems[key];
        return (
          <Field key={key} label={`${key}${required ? '' : ' (optional)'}`} hint={problem ? <span className="text-destructive">{problem}</span> : undefined}>
            {(id, hint) =>
              type === 'boolean' ? (
                <select id={id} className="select-native w-full" value={typed[key] ?? ''} onChange={(event) => set(event.target.value)}>
                  {required ? null : <option value="">Not given</option>}
                  <option value="true">Yes (true)</option>
                  <option value="false">No (false)</option>
                </select>
              ) : (
                <Input id={id} dir="auto" inputMode={type === 'number' ? 'decimal' : undefined} aria-describedby={hint} aria-invalid={problem !== undefined} placeholder={String(example)} value={typed[key] ?? ''} onChange={(event) => set(event.target.value)} />
              )
            }
          </Field>
        );
      })}
    </div>
  );
}
