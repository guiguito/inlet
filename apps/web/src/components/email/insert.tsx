import { createContext, useContext, useId, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { BoldIcon, CodeIcon, ItalicIcon, LinkIcon, StrikethroughIcon } from 'lucide-react';
import type { MessageKind } from '@inlet/shared/email';
import type { ExpectedValue, Reference } from '@/lib/email-messages';
import { linkTarget } from '@/lib/email-paste';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Field, MenuWords } from './parts';

/** What is written into a text of a message (EM-410 to EM-414): tags, conditions, links and marks, at the cursor of the field one was in. */

export type Writable = HTMLInputElement | HTMLTextAreaElement;
/** What a text of this message may read. */
export type Readable = { kind: MessageKind; reference: Reference | undefined; values: ExpectedValue[] };
export const ReadableContext = createContext<Readable>({ kind: 'transactional', reference: undefined, values: [] });

/** Marks a field the toolbar writes into. `rich`: its text is Markdown, and takes bold and links. */
export const writable = (rich: boolean) => ({ 'data-write': rich ? 'rich' : 'plain' });
export const isWritable = (element: EventTarget | null): element is Writable => element instanceof HTMLElement && element.dataset.write !== undefined;

/** As typed: the browser can undo it, and React hears of it. */
export function writeInto(field: Writable, text: string): void {
  field.focus();
  // Deprecated and without a successor that the browser's own undo knows.
  if (document.execCommand('insertText', false, text)) return;
  field.setRangeText(text, field.selectionStart ?? 0, field.selectionEnd ?? 0, 'end');
  field.dispatchEvent(new Event('input', { bubbles: true }));
}
export function wrapIn(field: Writable, before: string, after: string): void {
  const [start, end] = [field.selectionStart ?? 0, field.selectionEnd ?? 0];
  const chosen = field.value.slice(start, end);
  writeInto(field, `${before}${chosen}${after}`);
  field.setSelectionRange(start + before.length, start + before.length + chosen.length);
}

/** In a block, whose own frame is around it: a second one would make boxes in boxes of a page of text. */
export const QUIET = 'border-transparent bg-transparent px-2 py-1 shadow-none hover:border-input supports-[field-sizing:content]:resize-none';
/** Text that grows with what it holds. */
export function Grows({ className, rich = true, ...props }: ComponentProps<'textarea'> & { rich?: boolean }) {
  // `rows` for a browser that does not size a field by its content.
  return <Textarea rows={Math.min(24, String(props.value ?? '').split('\n').length)} dir="auto" className={cn('field-sizing-content min-h-9 max-h-[32rem] resize-y', className)} {...writable(rich)} {...props} />;
}

// --- The fields of a message -----------------------------------------------------

type Readings = { name: string; words: string; type: 'text' | 'number' | 'boolean' | 'any'; options?: { value: string; label: string }[] };
/** Everything a tag or a test may name here. */
function readings({ kind, reference, values }: Readable, testable: boolean): Readings[] {
  const tags = (reference?.tags ?? []).filter((one) => one.kinds.includes(kind) && one.tag !== '{{value.key}}' && !(testable && /_url\}\}$/.test(one.tag)));
  return [
    ...values.filter(({ key }) => key !== '').map(({ key, type }): Readings => ({ name: `value.${key}`, words: 'A value of the request', type: type === 'number' || type === 'boolean' ? type : 'text' })),
    ...(testable
      ? [
          { name: 'tag', words: 'A tag of the contact', type: 'text' as const },
          { name: 'list', words: 'A list they are subscribed to', type: 'text' as const, options: (reference?.lists ?? []).map(({ key, name }) => ({ value: key, label: name })) },
        ]
      : []),
    ...tags.map(({ tag, description }): Readings => ({ name: tag.slice(2, -2), words: description, type: /\(.*\bor\b.*\)$/.test(description) ? 'any' : /\(number\)$/.test(description) ? 'number' : /\(boolean\)$/.test(description) ? 'boolean' : 'text' })),
  ];
}

/** EM-410: the tags that mean something in this message, with the database's own attributes. The focus goes back to the field, where the tag is. */
export function TagMenu({ disabled, onPick, children }: { disabled?: boolean; onPick: (tag: string) => void; children: ReactNode }) {
  const readable = useContext(ReadableContext);
  // Written once the menu is gone: until then it holds the focus.
  const picked = useRef<string | null>(null);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild disabled={disabled}>
        {children}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-80 max-w-[calc(100vw-2rem)]" onCloseAutoFocus={(event) => {
        if (picked.current === null) return;
        event.preventDefault();
        onPick(picked.current);
        picked.current = null;
      }}>
        <p className="px-2 pb-1 pt-1.5 text-xs text-muted-foreground">
          Filled in for each person. For somebody without a value, add one after a bar: <code className="font-mono">{'{{first_name | "there"}}'}</code>
        </p>
        {readings(readable, false).map(({ name, words }) => (
          <DropdownMenuItem key={name} onSelect={() => void (picked.current = `{{${name}}}`)}>
            <MenuWords label={name} hint={words} />
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const quoted = (text: string) => `"${text.replace(/["\\]/g, '\\$&')}"`;
const OPERATORS = [
  { value: 'present', label: 'has a value', bare: true },
  { value: 'absent', label: 'has no value', bare: true },
  { value: '==', label: 'is' },
  { value: '!=', label: 'is not' },
  { value: 'contains', label: 'contains' },
  { value: 'not contains', label: 'does not contain' },
  { value: '>', label: 'is more than, or after' },
  { value: '>=', label: 'is at least, or from' },
  { value: '<', label: 'is less than, or before' },
  { value: '<=', label: 'is at most, or until' },
];

/** EM-414: a test, by choosing. What it writes can be edited, and joined with `and`, `or` and `not`. */
export function TestDialog({ title, explains, act, onDone, onClose }: { title: string; explains: string; act: string; onDone: (test: string) => void; onClose: () => void }) {
  const readable = useContext(ReadableContext);
  const names = readings(readable, true);
  const [name, setName] = useState(names[0]?.name ?? 'tag');
  const [operator, setOperator] = useState('==');
  const [value, setValue] = useState('');
  const what = names.find((one) => one.name === name);
  const bare = OPERATORS.find((one) => one.value === operator)?.bare === true;
  const isNumber = /^-?\d+(\.\d+)?$/.test(value.trim());
  const literal = what?.type === 'boolean' ? (value === 'false' ? 'false' : 'true') : isNumber && (what?.type === 'number' || what?.type === 'any' || /[<>]/.test(operator)) ? value.trim() : quoted(value.trim());
  const test = operator === 'present' ? name : operator === 'absent' ? `not ${name}` : `${name} ${operator} ${literal}`;
  const ready = bare || what?.type === 'boolean' || value.trim() !== '';
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent onCloseAutoFocus={(event) => event.preventDefault()}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{explains}</DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            event.stopPropagation();
            if (ready) onDone(test);
          }}
        >
          <Field label="What to look at">
            {(id) => (
              <select id={id} className="select-native w-full" value={name} onChange={(event) => (setName(event.target.value), setValue(''))}>
                {names.map((one) => (
                  <option key={one.name} value={one.name}>
                    {one.name}: {one.words}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Comparison">
              {(id) => (
                <select id={id} className="select-native w-full" value={operator} onChange={(event) => setOperator(event.target.value)}>
                  {OPERATORS.map((one) => (
                    <option key={one.value} value={one.value}>
                      {one.label}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            {bare ? null : (
              <Field label="Compared with">
                {(id) =>
                  what?.options || what?.type === 'boolean' ? (
                    <select id={id} className="select-native w-full" value={value} onChange={(event) => setValue(event.target.value)}>
                      {what.type === 'boolean' ? null : <option value="">Choose one</option>}
                      {(what.options ?? [{ value: 'true', label: 'Yes' }, { value: 'false', label: 'No' }]).map((one) => (
                        <option key={one.value} value={one.value}>
                          {one.label}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <Input id={id} dir="auto" value={value} placeholder={/[<>]/.test(operator) ? '10, or 2026-12-31' : 'pro'} onChange={(event) => setValue(event.target.value)} />
                  )
                }
              </Field>
            )}
          </div>
          <p className="text-[13px] text-muted-foreground">
            It is written <code className="break-all font-mono text-[12.5px] text-foreground">{test}</code>. You can edit it afterwards, and join tests with <code className="font-mono">and</code>, <code className="font-mono">or</code> and <code className="font-mono">not</code>.
          </p>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!ready}>
              {act}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** EM-252: beside the address of a link. One that holds a tag is never counted, so there is nothing to choose. */
export function Counting({ address, untracked, onChange }: { address: string; untracked: boolean; onChange: (untracked: boolean) => void }) {
  return address.includes('{{') && !untracked ? (
    <p className="text-[13px] text-muted-foreground">Its address holds a tag, so its clicks are never counted.</p>
  ) : (
    <Tick label="Do not count its clicks" checked={untracked} onChange={onChange} />
  );
}
export function Tick({ label, explains, checked, onChange }: { label: string; explains?: string; checked: boolean; onChange: (checked: boolean) => void }) {
  const id = useId();
  return (
    <div className="flex items-start gap-2.5">
      <Checkbox id={id} className="mt-0.5" checked={checked} aria-describedby={explains ? `${id}-hint` : undefined} onCheckedChange={(on) => onChange(on === true)} />
      <div className="space-y-0.5">
        <Label htmlFor={id} className="block font-normal leading-snug">
          {label}
        </Label>
        {explains ? (
          <p id={`${id}-hint`} className="text-[13px] text-muted-foreground">
            {explains}
          </p>
        ) : null}
      </div>
    </div>
  );
}

function LinkDialog({ text: first, onDone, onClose }: { text: string; onDone: (link: string) => void; onClose: () => void }) {
  const [text, setText] = useState(first);
  const [address, setAddress] = useState('https://');
  const [untracked, setUntracked] = useState(false);
  const ready = text.trim() !== '' && !/^https?:\/\/$|^$/.test(address.trim());
  const target = address.trim();
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent onCloseAutoFocus={(event) => event.preventDefault()}>
        <DialogHeader>
          <DialogTitle>Add a link</DialogTitle>
          <DialogDescription>To a page, an address (mailto:) or a telephone number (tel:).</DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            event.stopPropagation();
            if (ready) onDone(`[${text.trim().replace(/[\\[\]]/g, '\\$&')}](${linkTarget(target)})${untracked ? '{untracked}' : ''}`);
          }}
        >
          <Field label="Words to press">{(id) => <Input id={id} dir="auto" value={text} onChange={(event) => setText(event.target.value)} />}</Field>
          <Field label="Where it leads">{(id) => <Input id={id} dir="ltr" spellCheck={false} value={address} onChange={(event) => setAddress(event.target.value)} />}</Field>
          <Counting address={address} untracked={untracked} onChange={setUntracked} />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!ready}>
              Add the link
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// --- The toolbar --------------------------------------------------------------------

const MARKS = [
  { label: 'Bold', key: 'b', icon: BoldIcon, before: '**', after: '**' },
  { label: 'Italic', key: 'i', icon: ItalicIcon, before: '*', after: '*' },
  { label: 'Strikethrough', key: undefined, icon: StrikethroughIcon, before: '~~', after: '~~' },
  { label: 'Code', key: 'e', icon: CodeIcon, before: '`', after: '`' },
];
/** Ctrl or Cmd with B, I and E, in a text that takes them. */
export function markByKey(event: React.KeyboardEvent): boolean {
  const mark = (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey ? MARKS.find((one) => one.key === event.key.toLowerCase()) : undefined;
  if (!mark || !isWritable(event.target) || event.target.dataset.write !== 'rich') return false;
  event.preventDefault();
  wrapIn(event.target, mark.before, mark.after);
  return true;
}

/** `field`: the one that had the focus last. Pressing a button here does not take its selection away. */
/** `always`: the only field there is, which is there once the page is drawn. */
export function WriteTools({ field, rich, always = false }: { field: () => Writable | null; rich: boolean; always?: boolean }) {
  const [asking, setAsking] = useState<'link' | 'condition' | null>(null);
  const [chosen, setChosen] = useState('');
  const none = !always && field() === null;
  const ask = (what: 'link' | 'condition') => {
    const at = field()!;
    setChosen(at.value.slice(at.selectionStart ?? 0, at.selectionEnd ?? 0));
    setAsking(what);
  };
  return (
    <>
      {MARKS.map(({ label, key, icon: Icon, before, after }) => (
        <Button key={label} type="button" size="icon-sm" variant="ghost" disabled={!rich || none} aria-label={label} title={key ? `${label} (Ctrl or Cmd ${key.toUpperCase()})` : label} onMouseDown={(event) => event.preventDefault()} onClick={() => wrapIn(field()!, before, after)}>
          <Icon />
        </Button>
      ))}
      <Button type="button" size="icon-sm" variant="ghost" disabled={!rich || none} aria-label="Add a link" title="Add a link" onMouseDown={(event) => event.preventDefault()} onClick={() => ask('link')}>
        <LinkIcon />
      </Button>
      <span aria-hidden="true" className="mx-1 h-5 w-px bg-border" />
      <TagMenu disabled={none} onPick={(tag) => writeInto(field()!, tag)}>
        <Button type="button" size="sm" variant="ghost" className="px-2">
          Tag
        </Button>
      </TagMenu>
      <Button type="button" size="sm" variant="ghost" className="px-2" disabled={none} onMouseDown={(event) => event.preventDefault()} onClick={() => ask('condition')}>
        Condition
      </Button>
      {asking === 'link' ? <LinkDialog text={chosen} onClose={() => (setAsking(null), window.requestAnimationFrame(() => field()?.focus()))} onDone={(link) => (setAsking(null), window.requestAnimationFrame(() => writeInto(field()!, link)))} /> : null}
      {asking === 'condition' ? (
        <TestDialog
          title="Show some words to some people"
          explains={chosen ? 'The words you selected are shown only when this holds.' : 'What you write between the two marks is shown only when this holds.'}
          act="Add the condition"
          onClose={() => (setAsking(null), window.requestAnimationFrame(() => field()?.focus()))}
          onDone={(test) => (setAsking(null), window.requestAnimationFrame(() => wrapIn(field()!, `{% if ${test} %}`, '{% endif %}')))}
        />
      ) : null}
    </>
  );
}
