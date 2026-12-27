import { useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { BracesIcon, PlusIcon, TrashIcon } from 'lucide-react';
import { blocksToMarkdown, canonicalLanguage, CONTENT_LIMITS, isCompleteEdition, languageDirection, markdownToBlocks, type Block, type Content, type Edition, type MessageKind } from '@inlet/shared/email';
import { copyOf, newHistory, remember, type History } from '@/lib/email-blocks';
import { htmlToBlocks } from '@/lib/email-paste';
import { ApiError } from '@/lib/api';
import { messagesApi, type Check, type ExpectedValue, type Finding, type ValueType } from '@/lib/email-messages';
import { languageName, pluralize } from '@/lib/format';
import { cn } from '@/lib/utils';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Problem } from '@/components/page-parts';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { BlockEditor, Findings } from './block-editor';
import { State } from './delivery-parts';
import { Grows, isWritable, markByKey, ReadableContext, TagMenu, writable, writeInto, WriteTools } from './insert';
import { calledLanguage } from './message-words';
import { Switcher } from './preview';
import { Field, focusNext, peopleKey, usePeople } from './parts';

/** The content of a message in every language (EM-400 to EM-416, EM-452): of a template and of a list's confirmation alike. */

export function useReference() {
  const { database } = usePeople();
  return useQuery({ queryKey: peopleKey(database.id, 'reference'), queryFn: () => messagesApi.reference(database.id), staleTime: 60_000 });
}

/** The mistakes of one edition, those of its body by the path of a block. */
export const findingsOf = (checks: Check[], language: string): Finding[] => checks.flatMap(({ findings }) => findings.filter((one) => one.language === language));

/** The same, of content that was refused as it could not be shown or sent: `en.blocks.2` is a place in the English edition. */
export function mistakesOf(error: unknown): Check[] {
  if (!(error instanceof ApiError) || error.code !== 'content_invalid') return [];
  const findings = error.details.map(({ path = '', message }): Finding => {
    const [language, ...rest] = path.split('.');
    return { status: 'failure', message, ...(language ? { language } : {}), ...(rest.length > 0 ? { path: rest.join('.') } : {}) };
  });
  return findings.length === 0 ? [] : [{ check: 'body', status: 'failure', findings }];
}

/** Nothing is written yet: what is missing is known, and no mistake. */
export const isBlank = (edition: Edition): boolean => edition.subject.trim() === '' && !isCompleteEdition({ ...edition, subject: 'x' });
const missing = (edition: Edition, title = 'subject') => (isBlank(edition) ? `has no ${title} and no body` : edition.subject.trim() === '' ? `has no ${title}` : 'has no body');

/** A mistake to go to: the edition, and the path in it. */
export type Target = { language: string; path: string };

export function ContentEditor({ content, onChange, language, onLanguage, defaultLanguage, kind, values, checks, disabled, target, page = false }: {
  content: Content;
  onChange: (change: (before: Content) => Content) => void;
  language: string;
  onLanguage: (language: string) => void;
  defaultLanguage: string;
  kind: MessageKind;
  values: ExpectedValue[];
  checks: Check[];
  disabled: boolean;
  target: Target | null;
  /** EM-472: of the page of an issue, and of no message: it has no inbox, no preheader and no plain text. */
  page?: boolean;
}) {
  const reference = useReference();
  const edition = content[language];
  const set = (next: Edition) => onChange((before) => ({ ...before, [language]: next }));
  const findings = !edition || isBlank(edition) ? [] : findingsOf(checks, language);
  // Of each language, and kept while one looks at another or at the Markdown.
  const histories = useRef<Record<string, History>>({});
  const readable = useMemo(() => ({ kind, reference: reference.data, values }), [kind, reference.data, values]);
  return (
    <ReadableContext.Provider value={readable}>
      <Card data-testid="content-editor">
        <CardContent className="space-y-4 pt-5">
          <Languages history={(histories.current[language] ??= newHistory())} content={content} language={language} onLanguage={onLanguage} defaultLanguage={defaultLanguage} onChange={onChange} disabled={disabled} page={page} />
          {edition ? <EditionFields key={language} history={histories.current[language]!} edition={edition} language={language} onChange={set} findings={findings} disabled={disabled} target={target?.language === language ? target : null} {...(page ? { page: language === defaultLanguage ? 'default' : 'translation' } : {})} /> : null}
        </CardContent>
      </Card>
    </ReadableContext.Provider>
  );
}

// --- Languages ------------------------------------------------------------------------

function Languages({ history, content, language, onLanguage, defaultLanguage, onChange, disabled, page }: { history: History; page: boolean; content: Content; language: string; onLanguage: (language: string) => void; defaultLanguage: string; onChange: (change: (before: Content) => Content) => void; disabled: boolean }) {
  const [adding, setAdding] = useState(false);
  const [asking, setAsking] = useState<'remove' | 'copy' | null>(null);
  const add = useRef<HTMLButtonElement>(null);
  const id = useId();
  const codes = Object.keys(content).sort((a, b) => (a === defaultLanguage ? -1 : b === defaultLanguage ? 1 : calledLanguage(a).localeCompare(calledLanguage(b))));
  const incomplete = codes.filter((code) => !isCompleteEdition(content[code]!));
  const fromDefault = content[defaultLanguage];
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-0 flex-1 basis-48 space-y-1.5">
          <Label htmlFor={id}>Language</Label>
          <select id={id} className="select-native w-full" value={language} onChange={(event) => onLanguage(event.target.value)}>
            {codes.map((code) => (
              <option key={code} value={code}>
                {calledLanguage(code)}
                {code === defaultLanguage ? ', the default' : ''}
                {incomplete.includes(code) ? ' (not complete)' : ''}
              </option>
            ))}
          </select>
        </div>
        {disabled ? null : (
          <>
            <Button ref={add} type="button" variant="outline" onClick={() => setAdding(true)}>
              <PlusIcon />
              Add a language
            </Button>
            {language !== defaultLanguage && fromDefault ? (
              <Button type="button" variant="outline" onClick={() => setAsking('copy')}>
                Copy the {calledLanguage(defaultLanguage)} one
              </Button>
            ) : null}
            {language !== defaultLanguage ? (
              <Button type="button" variant="destructive-outline" size="icon" aria-label={`Remove ${calledLanguage(language)}`} onClick={() => setAsking('remove')}>
                <TrashIcon />
              </Button>
            ) : null}
          </>
        )}
      </div>
      <p className="text-[13px] text-muted-foreground" data-testid="completeness">
        {codes.length === 1
          ? incomplete.length === 0
            ? page ? 'Everybody reads this one.' : 'Everybody receives this one.'
            : page ? 'It needs a body.' : 'It needs a subject and a body.'
          : incomplete.length === 0
            ? `All ${codes.length} languages are complete. Whoever reads another ${page ? 'gets' : 'receives'} the ${calledLanguage(defaultLanguage)} one.`
            : incomplete.includes(defaultLanguage) && fromDefault
              ? `${calledLanguage(defaultLanguage)}, the default, ${missing(fromDefault)}. ${page ? 'The page cannot do without' : 'Nothing can be sent before'}: it is for whoever reads a language you do not write.`
              : `${codes.length - incomplete.length} of ${codes.length} are complete. ${incomplete
                .slice(0, 3)
                .map((code) => `${calledLanguage(code)} ${missing(content[code]!, page ? 'title' : undefined)}`)
                .join(', ')}${incomplete.length > 3 ? ` and ${incomplete.length - 3} more` : ''}: ${incomplete.length === 1 ? 'its' : 'their'} readers ${page ? 'get' : 'receive'} the ${calledLanguage(defaultLanguage)} one.`}
      </p>
      {adding ? (
        <AddLanguage
          content={content}
          defaultLanguage={defaultLanguage}
          page={page}
          onClose={() => setAdding(false)}
          onAdd={(code, copy) => {
            const model = fromDefault ?? Object.values(content)[0]!;
            onChange((before) => ({ ...before, [code]: copy ? copyOf(model) : emptyLike(model) }));
            onLanguage(code);
            setAdding(false);
          }}
        />
      ) : null}
      <ConfirmDialog
        open={asking === 'remove'}
        onOpenChange={(open) => !open && setAsking(null)}
        title={`Remove ${calledLanguage(language)}?`}
        description={page ? <p>Its title and its text leave the page once you correct it. Its readers get the {calledLanguage(defaultLanguage)} one.</p> : <p>Its subject and its body go from this draft. Its readers receive the {calledLanguage(defaultLanguage)} one. What is published stays until you publish again.</p>}
        confirmLabel="Remove the language"
        onConfirm={() => {
          setAsking(null);
          onLanguage(defaultLanguage);
          Object.assign(history, newHistory());
          onChange(({ [language]: _, ...rest }) => rest);
          focusNext(add);
        }}
      />
      <ConfirmDialog
        open={asking === 'copy'}
        onOpenChange={(open) => !open && setAsking(null)}
        title={`Copy ${calledLanguage(defaultLanguage)} into ${calledLanguage(language)}?`}
        description={<p>What is written in {calledLanguage(language)} is replaced by the {calledLanguage(defaultLanguage)} {page ? 'title and text' : 'subject and body'}, for you to translate.</p>}
        confirmLabel="Replace it"
        onConfirm={() => {
          setAsking(null);
          const replaced = content[language];
          if (replaced?.format === 'blocks') remember(history, replaced.blocks);
          onChange((before) => ({ ...before, [language]: copyOf(before[defaultLanguage]!) }));
        }}
      />
    </div>
  );
}

export function emptyLike(edition: Pick<Edition, 'format'>): Edition {
  const heads = { subject: '', preheader: '' };
  return edition.format === 'blocks' ? { format: 'blocks', ...heads, blocks: [] } : edition.format === 'html' ? { format: 'html', ...heads, html: '' } : { format: 'text', ...heads, text: '' };
}

function AddLanguage({ content, defaultLanguage, page, onAdd, onClose }: { page: boolean; content: Content; defaultLanguage: string; onAdd: (language: string, copy: boolean) => void; onClose: () => void }) {
  const [typed, setTyped] = useState('');
  const [copy, setCopy] = useState(true);
  const id = useId();
  const code = typed.trim() && languageName(typed) ? canonicalLanguage(typed.trim()) : null;
  const there = code !== null && Object.hasOwn(content, code);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add a language</DialogTitle>
          <DialogDescription>{page ? 'The page opens in the language of whoever reads it, or the nearest: a reader of fr-CA gets fr. The words Inlet adds, such as the date, follow.' : 'Each contact receives their own language, or the nearest: a reader of fr-CA receives fr. The words Inlet adds, such as the footer, follow.'}</DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (code && !there) onAdd(code, copy);
          }}
        >
          <Field label="Language code" hint={there ? 'This language is there already.' : code ? languageName(code) : 'Such as fr, de or pt-BR.'}>
            {(field, hint) => <Input id={field} maxLength={35} spellCheck={false} autoComplete="off" aria-describedby={hint} aria-invalid={typed.trim() !== '' && code === null} value={typed} onChange={(event) => setTyped(event.target.value)} />}
          </Field>
          <div className="flex items-center gap-2.5">
            <Checkbox id={id} checked={copy} onCheckedChange={(on) => setCopy(on === true)} />
            <Label htmlFor={id} className="font-normal">
              Begin with a copy of {calledLanguage(defaultLanguage)}
            </Label>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!code || there}>
              Add it
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// --- One edition -----------------------------------------------------------------------

const VIEWS = [
  { value: 'blocks', label: 'Blocks' },
  { value: 'markdown', label: 'Markdown' },
] as const;

function EditionFields({ edition, language, history, onChange, findings, disabled, target, page }: { page?: 'default' | 'translation'; edition: Edition; language: string; history: History; onChange: (edition: Edition) => void; findings: Finding[]; disabled: boolean; target: Target | null }) {
  const [view, setView] = useState<'blocks' | 'markdown'>('blocks');
  const at = (path: string) => findings.filter((one) => one.path === path);
  const dir = languageDirection(language);
  const setBlocks = (blocks: Block[]) => edition.format === 'blocks' && onChange({ ...edition, blocks });
  /** Letters come with an event of their own, and are taken back together. */
  const editBlocks = (blocks: Block[]) => {
    if (edition.format === 'blocks') remember(history, edition.blocks, window.event?.type === 'input' ? document.activeElement : null);
    setBlocks(blocks);
  };
  // Of the message as a whole, or of an edition that has no block at the place named.
  const rest = findings.filter(({ path }) => path === undefined || (!['subject', 'preheader', 'plainText'].includes(path) && !(edition.format === 'blocks' && view === 'blocks' && path.startsWith('blocks.'))));
  if (target?.path.startsWith('blocks.') && view !== 'blocks' && edition.format === 'blocks') setView('blocks');
  return (
    <div className="space-y-4">
      {page ? null : <Heading label="Subject" value={edition.subject} dir={dir} disabled={disabled} findings={at('subject')} onChange={(subject) => onChange({ ...edition, subject })} />}
      {page === 'translation' ? (
        <Field label={`Title in ${calledLanguage(language)}`}>
          {(id) => <Input id={id} dir={edition.subject ? 'auto' : dir} maxLength={CONTENT_LIMITS.subjectLength} disabled={disabled} value={edition.subject} onChange={(event) => onChange({ ...edition, subject: event.target.value })} />}
        </Field>
      ) : null}
      {page ? null : (
        <Heading
          label="Preheader"
          hint={edition.format === 'blocks' ? (at('preheader').length > 0 ? 'What an inbox shows after the subject.' : 'What an inbox shows after the subject. Left empty, the first words of the body.') : `Not sent in the ${edition.format} format.`}
          value={edition.preheader}
          dir={dir}
          disabled={disabled}
          findings={at('preheader')}
          onChange={(preheader) => onChange({ ...edition, preheader })}
        />
      )}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-medium">Body</h3>
          {edition.format === 'blocks' ? <Switcher label="How to write the body" options={VIEWS} value={view} onChange={setView} /> : null}
        </div>
        {edition.format !== 'blocks' ? (
          <SourceField label={edition.format === 'html' ? 'HTML' : page ? 'Text of the page' : 'Text of the message'} mono={edition.format === 'html'} value={edition.format === 'html' ? edition.html : edition.text} disabled={disabled} dir={edition.format === 'html' ? 'ltr' : dir} onChange={(body) => onChange(edition.format === 'html' ? { ...edition, html: body } : { ...edition, text: body })} />
        ) : view === 'blocks' ? (
          <BlockEditor blocks={edition.blocks} history={history} onChange={editBlocks} onBack={setBlocks} findings={findings} disabled={disabled} target={target} />
        ) : (
          <MarkdownField edition={edition} dir={dir} disabled={disabled} onChange={editBlocks} />
        )}
        <Findings findings={rest} />
      </div>
      {edition.format === 'text' || page ? null : <PlainText edition={edition} dir={dir} disabled={disabled} findings={at('plainText')} onChange={onChange} />}
    </div>
  );
}

function Heading({ label, hint, value, dir, disabled, findings, onChange }: { label: string; hint?: string; value: string; dir: string; disabled: boolean; findings: Finding[]; onChange: (value: string) => void }) {
  const field = useRef<HTMLInputElement>(null);
  const count = [...value].length;
  return (
    <div className="space-y-1.5" onKeyDown={markByKey}>
      <Field label={label} hint={hint}>
        {(id, hintId) => (
          <div className="flex gap-1.5">
            <Input ref={field} id={id} dir={value ? 'auto' : dir} maxLength={CONTENT_LIMITS.subjectLength} aria-describedby={hintId} disabled={disabled} {...writable(false)} value={value} onChange={(event) => onChange(event.target.value)} />
            {disabled ? null : (
              <TagMenu onPick={(tag) => field.current && writeInto(field.current, tag)}>
                <Button type="button" size="icon" variant="outline" aria-label={`Add a tag to the ${label.toLowerCase()}`}>
                  <BracesIcon />
                </Button>
              </TagMenu>
            )}
          </div>
        )}
      </Field>
      {label === 'Subject' && count > 60 ? <p className="numeric text-[13px] text-muted-foreground">{count} characters. A phone shows about 40, most inboxes fewer than 90.</p> : null}
      <Findings findings={findings} />
    </div>
  );
}

/** The body of all blocks at once, in the one form each has (EM-400, Appendix A). */
function MarkdownField({ edition, dir, disabled, onChange }: { edition: Extract<Edition, { format: 'blocks' }>; dir: string; disabled: boolean; onChange: (blocks: Block[]) => void }) {
  // What is typed stays as it is typed: the blocks are read from it at each change, and written back only by the other view.
  const [typed, setTyped] = useState(() => blocksToMarkdown(edition.blocks));
  const read = useMemo(() => markdownToBlocks(typed), [typed]);
  return (
    <div className="space-y-2">
      <SourceField
        label="Body in Markdown"
        mono
        rich
        value={typed}
        dir={dir}
        disabled={disabled}
        onChange={(next) => {
          setTyped(next);
          onChange(markdownToBlocks(next).blocks);
        }}
      />
      {read.problems.length > 0 ? (
        <ul className="space-y-1 text-[13px] text-destructive" data-testid="markdown-problems">
          {read.problems.map((one, index) => (
            <li key={index}>
              Line {one.line}: {one.message}
            </li>
          ))}
        </ul>
      ) : null}
      <details className="text-[13px]">
        <summary className="font-medium">How each block is written</summary>
        <Written />
      </details>
    </div>
  );
}
function Written() {
  const reference = useReference();
  return (
    <ul className="mt-2 grid grid-cols-1 gap-2 md:grid-cols-2">
      {(reference.data?.blocks ?? []).map(({ type, markdown }) => (
        <li key={markdown}>
          <pre tabIndex={0} className="overflow-x-auto rounded-md border bg-rail p-2.5 font-mono text-xs leading-relaxed" aria-label={type}>
            {markdown}
          </pre>
        </li>
      ))}
    </ul>
  );
}

function SourceField({ label, value, onChange, mono, rich = false, dir, disabled }: { label: string; value: string; onChange: (value: string) => void; mono: boolean; rich?: boolean; dir: string; disabled: boolean }) {
  const field = useRef<HTMLTextAreaElement>(null);
  return (
    <div className="space-y-2" onKeyDown={(event) => void (disabled || markByKey(event))}>
      {disabled ? null : (
        <div role="toolbar" aria-label={`Write in ${label}`} className="flex flex-wrap items-center gap-0.5 rounded-md border bg-card px-1 py-1">
          <WriteTools field={() => (isWritable(field.current) ? field.current : null)} rich={rich} always />
        </div>
      )}
      <Grows
        ref={field}
        rich={rich}
        onPaste={(event) => {
          const pasted = rich && !disabled ? htmlToBlocks(event.clipboardData.getData('text/html')) : null;
          if (!pasted) return;
          event.preventDefault();
          writeInto(event.currentTarget, blocksToMarkdown(pasted.blocks));
        }}
        aria-label={label} dir={dir} spellCheck={!mono || rich} disabled={disabled} className={mono ? 'min-h-72 max-h-[44rem] font-mono text-[12.5px] leading-relaxed' : 'min-h-56 max-h-[44rem]'} value={value} onChange={(event) => onChange(event.target.value)} />
    </div>
  );
}

/** EM-416. */
function PlainText({ edition, dir, disabled, findings, onChange }: { edition: Extract<Edition, { format: 'blocks' | 'html' }>; dir: string; disabled: boolean; findings: Finding[]; onChange: (edition: Edition) => void }) {
  const id = useId();
  const byHand = edition.plainText !== undefined;
  return (
    <div className="space-y-2">
      <div className="flex items-start gap-2.5">
        <Checkbox
          id={id}
          className="mt-0.5"
          checked={byHand}
          disabled={disabled}
          aria-describedby={`${id}-hint`}
          onCheckedChange={(on) => {
            const { plainText: _, plainTextFor: __, ...rest } = edition;
            onChange(on === true ? { ...edition, plainText: edition.format === 'blocks' ? blocksToMarkdown(edition.blocks) : '' } : (rest as Edition));
          }}
        />
        <div className="space-y-0.5">
          <Label htmlFor={id} className="block leading-snug">
            Write the plain text by hand
          </Label>
          <p id={`${id}-hint`} className="text-[13px] text-muted-foreground">
            {byHand ? 'It stays as it is when the body changes, and the checks say so. Untick to have it made from the body again: what is here goes.' : 'Every message has a plain-text part. It is made from the body: read it in the preview.'}
          </p>
        </div>
      </div>
      {byHand ? <Grows rich={false} aria-label="Plain text" dir={dir} disabled={disabled} className="min-h-32" value={edition.plainText} onChange={(event) => onChange({ ...edition, plainText: event.target.value })} /> : null}
      <Findings findings={findings} />
    </div>
  );
}

// --- Side by side (EM-452) -----------------------------------------------------------------

/** The default edition beside the one being translated, to read from. */
export function Beside({ edition, language }: { edition: Edition; language: string }) {
  const line = (name: string, value: string) => (
    <div className="space-y-0.5">
      <p className="text-[13px] text-muted-foreground">{name}</p>
      <p dir="auto" className="break-words text-sm">
        {value || 'Empty'}
      </p>
    </div>
  );
  return (
    <section aria-label={`The ${calledLanguage(language)} edition`} className="space-y-3" data-testid="beside">
      {line('Subject', edition.subject)}
      {line('Preheader', edition.preheader)}
      <div className="space-y-2">
        <p className="text-[13px] text-muted-foreground">Body</p>
        {edition.format === 'blocks' ? (
          edition.blocks.map((block, index) => (
            <pre key={index} dir="auto" className="whitespace-pre-wrap break-words rounded-md border bg-card px-3 py-2 font-sans text-sm">
              {blocksToMarkdown([block])}
            </pre>
          ))
        ) : (
          <pre dir="auto" className="max-h-[40rem] overflow-auto whitespace-pre-wrap break-words rounded-md border bg-card px-3 py-2 font-mono text-[12.5px]">
            {edition.format === 'html' ? edition.html : edition.text}
          </pre>
        )}
      </div>
    </section>
  );
}

// --- Expected values (EM-420) ------------------------------------------------------------------

const TYPES: Record<ValueType, string> = { string: 'Text', number: 'Number', boolean: 'Yes or no', instant: 'Time' };
const exampleOf = (type: ValueType, before: unknown): ExpectedValue['example'] => (type === 'number' ? (Number.isFinite(Number(before)) && before !== '' ? Number(before) : 1) : type === 'boolean' ? before !== false && before !== 'false' : type === 'instant' ? '2027-01-31T09:00:00Z' : String(before));

/** The first reason the values cannot be saved, said before the server says it. */
export function valuesProblem(values: ExpectedValue[]): string | null {
  const wrong = values.find(({ key }) => !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key));
  if (wrong) return wrong.key === '' ? 'Name each value.' : `${wrong.key} cannot be a name: a letter first, then letters, digits and _.`;
  const twice = values.find(({ key }, index) => values.findIndex((one) => one.key === key) !== index);
  if (twice) return `Two values are named ${twice.key}.`;
  const time = values.find(({ type, example }) => type === 'instant' && !/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/.test(String(example)));
  return time ? `The example of ${time.key} is a time, such as 2027-01-31T09:00:00Z.` : null;
}

const VALUE_COLUMNS = 'sm:grid-cols-[minmax(0,1.1fr)_6.75rem_minmax(0,1fr)_5.5rem] sm:gap-2';
/** Its label is above it on a phone, and at the head of the column elsewhere. */
function ValueField({ label, children }: { label: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="min-w-0 space-y-1.5 sm:space-y-0">
      <Label htmlFor={id} className="sm:sr-only">
        {label}
      </Label>
      {children(id)}
    </div>
  );
}
/** The values a content reads, by name, in a tag or in a test. */
const readIn = (content: Content): string[] => {
  const marks = JSON.stringify(content).match(/\{\{.*?\}\}|\{%.*?%\}|"if":"(?:[^"\\]|\\.)*"/g) ?? [];
  return [...new Set(marks.flatMap((mark) => [...mark.matchAll(/(?<![\w.])value\.([A-Za-z]\w{0,63})/g)].map(([, key]) => key!)))];
};
export function ExpectedValues({ values, content, onChange, disabled }: { values: ExpectedValue[]; content: Content; onChange: (values: ExpectedValue[]) => void; disabled: boolean }) {
  const unknown = disabled ? [] : readIn(content).filter((name) => !values.some(({ key }) => key === name));
  const add = useRef<HTMLButtonElement>(null);
  const change = (index: number, patch: Partial<ExpectedValue>) => onChange(values.map((one, at) => (at === index ? { ...one, ...patch } : one)));
  const problem = valuesProblem(values);
  return (
    <Card data-testid="expected-values">
      <CardHeader>
        <CardTitle>Expected values</CardTitle>
        <CardDescription>
          What your code gives with each message, such as an order number. Write <code className="font-mono text-[12.5px]">{'{{value.order}}'}</code> where <code className="font-mono text-[12.5px]">order</code> goes. The examples fill the preview and the tests.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {values.length > 0 ? (
          <div className="divide-y sm:divide-y-0" data-testid="expected-values-list">
            <div aria-hidden="true" className={cn('hidden pb-1.5 text-[13px] text-muted-foreground sm:grid', VALUE_COLUMNS)}>
              <span>Name</span>
              <span>Type</span>
              <span>Example</span>
              <span>Required</span>
            </div>
            {values.map((value, index) => (
              <fieldset key={index} disabled={disabled} className={cn('grid grid-cols-1 items-center gap-2 py-3 first-of-type:pt-0 sm:py-1', VALUE_COLUMNS)} data-testid="expected-value">
                <legend className="sr-only">Value {value.key || index + 1}</legend>
                <ValueField label="Name">{(id) => <Input id={id} autoFocus={!disabled && value.key === '' && index === values.length - 1} className="font-mono text-[12.5px]" placeholder="order" maxLength={64} spellCheck={false} title={value.key} value={value.key} onChange={(event) => change(index, { key: event.target.value })} />}</ValueField>
                <ValueField label="Type">
                  {(id) => (
                    <select id={id} className="select-native w-full" value={value.type} onChange={(event) => change(index, { type: event.target.value as ValueType, example: exampleOf(event.target.value as ValueType, value.example) })}>
                      {(Object.entries(TYPES) as [ValueType, string][]).map(([type, words]) => (
                        <option key={type} value={type}>
                          {words}
                        </option>
                      ))}
                    </select>
                  )}
                </ValueField>
                <ValueField label="Example">
                  {(id) =>
                    value.type === 'boolean' ? (
                      <select id={id} className="select-native w-full" value={String(value.example)} onChange={(event) => change(index, { example: event.target.value === 'true' })}>
                        <option value="true">Yes (true)</option>
                        <option value="false">No (false)</option>
                      </select>
                    ) : value.type === 'number' ? (
                      <NumberExample id={id} value={Number(value.example)} onChange={(example) => change(index, { example })} />
                    ) : (
                      <Input id={id} dir="auto" maxLength={2000} title={String(value.example)} value={String(value.example)} onChange={(event) => change(index, { example: event.target.value })} />
                    )
                  }
                </ValueField>
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5 sm:pl-5">
                    <Checkbox id={`required-${index}`} checked={value.required} onCheckedChange={(on) => change(index, { required: on === true })} />
                    <Label htmlFor={`required-${index}`} className="font-normal sm:sr-only">
                      Required
                    </Label>
                  </div>
                  {disabled ? null : (
                    <Button type="button" size="icon-sm" variant="ghost" aria-label={`Remove ${value.key || 'this value'}`} onClick={() => (onChange(values.filter((_, at) => at !== index)), focusNext(add))}>
                      <TrashIcon />
                    </Button>
                  )}
                </div>
              </fieldset>
            ))}
          </div>
        ) : null}
        {unknown.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2 text-[13px]" data-testid="values-read">
            <span>The message reads {unknown.length === 1 ? 'a value' : 'values'} that {unknown.length === 1 ? 'is' : 'are'} not here:</span>
            {unknown.slice(0, 10).map((key) => (
              <Button key={key} type="button" size="sm" variant="outline" onClick={() => (onChange([...values, { key, type: 'string', required: true, example: /url$|link$/i.test(key) ? 'https://example.com' : key }]), focusNext(add))}>
                <PlusIcon />
                Add {key}
              </Button>
            ))}
          </div>
        ) : null}
        {problem ? <Problem>{problem} The draft is not saved until then.</Problem> : null}
        {disabled ? (
          values.length === 0 ? <p className="text-sm text-muted-foreground">It expects none.</p> : null
        ) : (
          <Button ref={add} type="button" size="sm" variant="outline" disabled={values.length >= 100} onClick={() => onChange([...values, { key: '', type: 'string', required: true, example: '' }])}>
            <PlusIcon />
            Add a value
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
/** What is typed is kept while it stands for the value; another value, as when the line above has gone, is shown as it is. */
function NumberExample({ id, value, onChange }: { id: string; value: number; onChange: (value: number) => void }) {
  const [typed, setTyped] = useState({ text: String(value), value });
  const text = typed.value === value ? typed.text : String(value);
  const valid = (one: string) => one.trim() !== '' && Number.isFinite(Number(one));
  return (
    <Input
      id={id}
      inputMode="decimal"
      value={text}
      aria-invalid={!valid(text)}
      onChange={({ target }) => {
        const next = valid(target.value) ? Number(target.value) : value;
        setTyped({ text: target.value, value: next });
        if (next !== value) onChange(next);
      }}
      onBlur={() => setTyped({ text: String(value), value })}
    />
  );
}

// --- Checks (EM-440) ----------------------------------------------------------------------------

const CHECK_WORDS: Record<string, string> = {
  audience: 'People', connection: 'Connection', public_address: 'Public address', domain: 'Domain', sender: 'Sender', subject: 'Subject', body: 'Body', tags: 'Tags and conditions', unsubscribe: 'Unsubscribe link', links: 'Links', size: 'Size', images: 'Pictures', plain_text: 'Plain text', languages: 'Languages', words: 'Words',
};
/** The same remark on eighteen editions is one remark. */
function alike(findings: Finding[]): { one: Finding; languages: string[] }[] {
  const found = new Map<string, { one: Finding; languages: string[] }>();
  for (const one of findings) {
    const same = found.get(one.message) ?? { one, languages: [] };
    if (one.language && !same.languages.includes(one.language)) same.languages.push(one.language);
    found.set(one.message, same);
  }
  return [...found.values()];
}

/** The failures, the warnings, then what passed in one line. */
export function CheckList({ checks, onGo }: { checks: Check[]; onGo?: (target: Target) => void }) {
  const passed = checks.filter(({ status }) => status === 'pass');
  const found = checks.filter(({ status }) => status !== 'pass').sort((a, b) => (a.status === b.status ? 0 : a.status === 'failure' ? -1 : 1));
  const several = new Set(checks.flatMap(({ findings }) => findings.flatMap(({ language }) => language ?? []))).size > 1;
  return (
    <div className="space-y-3 text-sm" data-testid="checks">
      {found.map(({ check, status, findings }) => (
        <div key={check} className="space-y-1">
          <State tone={status === 'failure' ? 'bad' : 'warn'} className="font-medium">
            {CHECK_WORDS[check] ?? check}
            {status === 'failure' ? ': to correct' : ': worth a look'}
          </State>
          <ul className="space-y-1 pl-[1.4rem] text-[13px]">
            {alike(findings).map(({ one, languages }, index) => (
              <li key={index} className="break-words">
                {several && languages.length > 0 ? <span className="text-muted-foreground">{languages.length > 3 ? `${languages.slice(0, 2).map(calledLanguage).join(', ')} and ${languages.length - 2} more` : languages.map(calledLanguage).join(', ')}: </span> : null}
                {one.message}{' '}
                {onGo && one.language && one.path && /^(?:blocks\.|subject|preheader)/.test(one.path) ? (
                  <button type="button" className="rounded-sm font-medium underline underline-offset-4" onClick={() => onGo({ language: one.language!, path: one.path! })}>
                    Go to it
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ))}
      {passed.length > 0 ? (
        <State tone="good" className="text-[13px] text-muted-foreground">
          {found.length === 0 ? `All ${pluralize(passed.length, 'check')} pass.` : `Nothing wrong with: ${passed.map(({ check }) => (CHECK_WORDS[check] ?? check).toLowerCase()).join(', ')}.`}
        </State>
      ) : null}
    </div>
  );
}
