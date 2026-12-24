import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type DragEvent, type ReactNode } from 'react';
import {
  Columns2Icon, CodeIcon, CodeXmlIcon, EllipsisVerticalIcon, GripVerticalIcon, Heading2Icon, ImageIcon, ListIcon, MegaphoneIcon, MinusIcon, MousePointerClickIcon, PanelTopIcon, PlusIcon, QuoteIcon, Redo2Icon, SplitIcon, TextIcon, TriangleAlertIcon, UnfoldVerticalIcon, Undo2Icon, type LucideIcon,
} from 'lucide-react';
import { markdownToBlocks, type Block, type Button as ButtonOf } from '@inlet/shared/email';
import { blockAt, copyOf, firstChange, goBack, insertAt, into, keyOf, linesOfList, listAt, listOf, listOfLines, moveTo, outOf, partsOf, pathText, placeOf, removeAt, replaceAt, step, type History, type Path } from '@/lib/email-blocks';
import { htmlToBlocks } from '@/lib/email-paste';
import type { Finding, Media } from '@/lib/email-messages';
import { pluralize } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Counting, Grows, isWritable, markByKey, QUIET, TestDialog, Tick, writable, writeInto, WriteTools, type Writable } from './insert';
import { AltField, imageOf, Picture, PickMedia, UploadDialog } from './media-parts';
import { Field, focusNext, MenuWords } from './parts';

/**
 * The body of a message as blocks (EM-403, EM-406). Each text is its Markdown, in a plain field: what is typed is what is stored, so
 * nothing is lost between this and the Markdown view, and the browser brings undo, spelling and a screen reader. The preview beside it
 * shows how it looks.
 */

type Kind = Block['type'];
type Words = { label: string; hint: string; icon: LucideIcon; make: () => Block };
const LINK = 'https://';
const text = (words = ''): Block => ({ type: 'text', text: words });
export const BLOCKS: Partial<Record<Kind, Words>> = {
  text: { label: 'Text', hint: 'A paragraph', icon: TextIcon, make: () => text() },
  heading: { label: 'Heading', hint: 'A title, in three sizes', icon: Heading2Icon, make: () => ({ type: 'heading', level: 2, text: '' }) },
  image: { label: 'Picture', hint: 'With its alternative text', icon: ImageIcon, make: () => ({ type: 'image', src: '', alt: '' }) },
  button: { label: 'Button', hint: 'The one thing to press', icon: MousePointerClickIcon, make: () => ({ type: 'button', label: '', href: LINK }) },
  list: { label: 'List', hint: 'Bullets or numbers', icon: ListIcon, make: () => ({ type: 'list', ordered: false, items: [{ text: '' }] }) },
  columns: { label: 'Two columns', hint: 'One under the other on a phone', icon: Columns2Icon, make: () => ({ type: 'columns', left: [text()], right: [text()] }) },
  callout: { label: 'Callout', hint: 'Set apart on a tinted ground', icon: MegaphoneIcon, make: () => ({ type: 'callout', blocks: [text()] }) },
  hero: { label: 'Hero', hint: 'Picture, title, text and button, centred', icon: PanelTopIcon, make: () => ({ type: 'hero', title: '', text: '' }) },
  quote: { label: 'Quote', hint: 'Somebody’s words', icon: QuoteIcon, make: () => ({ type: 'quote', text: '' }) },
  code: { label: 'Code', hint: 'Kept as it is typed', icon: CodeIcon, make: () => ({ type: 'code', code: '' }) },
  divider: { label: 'Divider', hint: 'A line', icon: MinusIcon, make: () => ({ type: 'divider' }) },
  spacer: { label: 'Space', hint: 'Between two blocks', icon: UnfoldVerticalIcon, make: () => ({ type: 'spacer', height: 24 }) },
  condition: { label: 'Condition', hint: 'Blocks that only some people see', icon: SplitIcon, make: () => ({ type: 'condition', branches: [{ if: 'first_name', blocks: [text()] }] }) },
  html: { label: 'Safe HTML', hint: 'A piece of your own HTML', icon: CodeXmlIcon, make: () => ({ type: 'html', html: '' }) },
};
export const blockName = (type: Kind) => BLOCKS[type]?.label ?? 'A line that is no block';

type Editing = {
  blocks: Block[];
  disabled: boolean;
  findings: Finding[];
  set: (blocks: Block[]) => void;
  /** Puts blocks somewhere and the cursor in the first of them. */
  add: (list: Path, index: number, ...blocks: Block[]) => void;
  move: (from: Path, to: { list: Path; index: number }) => void;
  remove: (path: Path) => void;
  /** Enter twice in a text, or once in a heading: it ends there, and a text begins with the rest. */
  split: (path: Path, before: Block, after: Block) => void;
  /** Backspace in an empty text: it goes, and the cursor goes to the end of the one before. */
  joinBack: (path: Path) => void;
  dragging: React.RefObject<Path | null>;
};
const EditingContext = createContext<Editing | null>(null);
const useEditing = () => useContext(EditingContext)!;

/** The kinds of blocks. What is picked is added once the menu is gone, so that the cursor stays in it. */
function AddMenu({ onPick, children, align = 'start' }: { onPick: (block: Block) => void; children: ReactNode; align?: 'start' | 'center' }) {
  const picked = useRef<Block | null>(null);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
      <DropdownMenuContent
        align={align}
        className="w-64"
        onCloseAutoFocus={(event) => {
          if (!picked.current) return;
          event.preventDefault();
          onPick(picked.current);
          picked.current = null;
        }}
      >
        {Object.values(BLOCKS).map(({ label, hint, icon: Icon, make }) => (
          <DropdownMenuItem key={label} onSelect={() => void (picked.current = make())}>
            <Icon className="text-muted-foreground" />
            <MenuWords label={label} hint={hint} />
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Where one writes in a block, else what there is to set, else its menu. */
const firstField = (frame: HTMLElement | null | undefined): HTMLElement | null => frame?.querySelector<HTMLElement>('[data-write]') ?? frame?.querySelector<HTMLElement>('fieldset :is(input, select, textarea, button)') ?? frame?.querySelector('button') ?? null;

const DRAGGED = 'application/x-inlet-block';
const isBlockDrag = (event: DragEvent) => event.dataTransfer.types.includes(DRAGGED);
const isFileDrag = (event: DragEvent) => event.dataTransfer.types.includes('Files');

/** What just happened to the blocks, for the eye and the ear, with the way back when something went. */
type Notice = { words: string; undo: boolean };

export function BlockEditor({ blocks, onChange, onBack, history, findings, disabled = false, target }: {
  blocks: Block[];
  onChange: (blocks: Block[]) => void;
  /** To what the body was, or to what an undo took back: no act to remember. */
  onBack: (blocks: Block[]) => void;
  history: History;
  findings: Finding[];
  disabled?: boolean;
  /** A block to go to, such as one with a problem. */
  target?: { path: string } | null;
}) {
  const root = useRef<HTMLDivElement>(null);
  const last = useRef<Writable | null>(null);
  /** The last thing in a block that had the focus: a divider has no text, and the next block still goes after it. */
  const place = useRef<HTMLElement | null>(null);
  const [rich, setRich] = useState(false);
  const [held, setHeld] = useState(false);
  const focusOn = useRef<{ key: string; end?: boolean } | null>(null);
  /** What moved keeps the cursor: moving an element in a page takes the focus from it. */
  const keep = useRef<{ field: HTMLElement; from?: number | null; to?: number | null } | null>(null);
  const dragging = useRef<Path | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const undo = useRef<HTMLButtonElement>(null);
  const offerUndo = useRef(false);
  const [upload, setUpload] = useState<{ file: File; list: Path; index: number } | null>(null);
  const [said, setSaid] = useState('');

  useLayoutEffect(() => {
    if (focusOn.current) {
      const frame = root.current?.querySelector<HTMLElement>(`[data-block="${focusOn.current.key}"]`);
      const field = firstField(frame);
      field?.focus();
      if (focusOn.current.end && field && isWritable(field)) field.setSelectionRange(field.value.length, field.value.length);
      focusOn.current = null;
      frame?.scrollIntoView({ block: 'nearest' });
    }
    if (offerUndo.current && undo.current) {
      offerUndo.current = false;
      undo.current.focus();
    }
    if (keep.current) {
      const { field, from, to } = keep.current;
      keep.current = null;
      field.focus();
      if (isWritable(field)) field.setSelectionRange(from ?? null, to ?? null);
      field.scrollIntoView({ block: 'nearest' });
    }
  });
  useEffect(() => {
    if (!target) return;
    // The deepest block that holds the place.
    const frames = [...(root.current?.querySelectorAll<HTMLElement>('[data-path]') ?? [])].filter((one) => target.path === one.dataset.path || target.path.startsWith(`${one.dataset.path}.`));
    const frame = frames.at(-1);
    frame?.scrollIntoView({ block: 'center' });
    firstField(frame)?.focus();
  }, [target]);

  const change = (next: Block[]) => {
    setNotice(null);
    onChange(next);
  };
  const back = (way: 'past' | 'future') => {
    const next = goBack(history, blocks, way);
    if (!next) return;
    const changed = firstChange(blocks, next);
    if (changed) focusOn.current = { key: keyOf(changed), end: true };
    onBack(next);
    setNotice(null);
    setSaid(way === 'past' ? 'Undone' : 'Done again');
  };
  const editing: Editing = {
    blocks,
    disabled,
    findings,
    dragging,
    set: change,
    add: (list, index, ...added) => {
      if (added[0]) focusOn.current = { key: keyOf(added[0]) };
      change(insertAt(blocks, list, index, ...added));
    },
    move: (from, { list, index }) => {
      const block = blockAt(blocks, from);
      const next = moveTo(blocks, from, list, index);
      if (!block || next === blocks) return;
      const field = document.activeElement;
      if (field instanceof HTMLElement && root.current?.contains(field)) keep.current = { field, ...(isWritable(field) ? { from: field.selectionStart, to: field.selectionEnd } : {}) };
      // Into another list it is another element of the page: the cursor goes to its first field.
      if (list.join('.') !== listOf(from).join('.')) (keep.current = null), (focusOn.current = { key: keyOf(block) });
      change(next);
      const at = findPath(next, block);
      if (at) setSaid(`${blockName(block.type)} moved to place ${placeOf(at) + 1} of ${listAt(next, listOf(at)).length}`);
    },
    remove: (path) => {
      const block = blockAt(blocks, path);
      if (!block) return;
      onChange(removeAt(blocks, path));
      setNotice({ words: `${blockName(block.type)} deleted.`, undo: true });
      offerUndo.current = true;
    },
    split: (path, before, after) => {
      focusOn.current = { key: keyOf(after) };
      change(insertAt(replaceAt(blocks, path, before), listOf(path), placeOf(path) + 1, after));
    },
    joinBack: (path) => {
      const above = listAt(blocks, listOf(path))[placeOf(path) - 1];
      if (above) focusOn.current = { key: keyOf(above), end: true };
      change(removeAt(blocks, path));
    },
  };

  /** A dialog opened from here is inside it for React, and elsewhere in the page. */
  const here = (event: { target: EventTarget }) => root.current?.contains(event.target as Node) === true;
  /** Where the cursor is: the list, and the place after the block one is in. */
  const cursor = (): { path: Path; field: Writable | null } | null => {
    const frame = place.current?.isConnected ? place.current.closest<HTMLElement>('[data-path]') : null;
    return frame ? { path: readPath(frame.dataset.path!), field: last.current?.closest('[data-path]') === frame ? last.current : null } : null;
  };
  /** EM-406: at the cursor. In the middle of a text, the text is cut there. */
  const insert = (...added: Block[]) => {
    const at = cursor();
    if (!at) return editing.add([], blocks.length, ...added);
    const block = blockAt(blocks, at.path)!;
    const [list, index] = [listOf(at.path), placeOf(at.path)];
    const from = at.field?.selectionStart ?? 0;
    if (block.type === 'text' && at.field) {
      const [before, after] = [block.text.slice(0, from).replace(/\n+$/, ''), block.text.slice(at.field.selectionEnd ?? from).replace(/^\n+/, '')];
      const parts = [...(before ? [{ ...block, text: before }] : []), ...added, ...(after ? [text(after)] : [])];
      if (added[0]) focusOn.current = { key: keyOf(added[0]) };
      return change(insertAt(removeAt(blocks, at.path), list, index, ...parts));
    }
    editing.add(list, index + 1, ...added);
  };
  const addPicture = (media: Media, { list, index }: { list: Path; index: number }) => editing.add(list, index, { type: 'image', src: media.url, alt: media.alternativeText });

  return (
    <EditingContext.Provider value={editing}>
      <div
        ref={root}
        data-testid="block-editor"
        className="space-y-3"
        onFocusCapture={(event) => {
          if (event.target.closest('[data-path]') && here(event)) place.current = event.target;
          if (!isWritable(event.target)) return;
          last.current = event.target;
          setHeld(true);
          setRich(event.target.dataset.write === 'rich');
        }}
        onKeyDown={(event) => {
          if (disabled || !here(event) || markByKey(event)) return;
          // The browser's own undo knows one field, and nothing of a block that was moved or deleted.
          const key = event.key.toLowerCase();
          if ((event.metaKey || event.ctrlKey) && !event.altKey && (key === 'z' || (key === 'y' && !event.shiftKey))) {
            event.preventDefault();
            back(key === 'z' && !event.shiftKey ? 'past' : 'future');
            return;
          }
          if (event.altKey && event.shiftKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
            const frame = (event.target as HTMLElement).closest<HTMLElement>('[data-path]');
            const path = frame && readPath(frame.dataset.path!);
            const to = path && step(blocks, path, event.key === 'ArrowUp' ? -1 : 1);
            if (path) event.preventDefault();
            if (path && to) editing.move(path, to);
          }
        }}
        onPaste={(event) => {
          if (disabled || !here(event)) return;
          const at = cursor();
          const pasted = event.clipboardData.getData('text/plain').trim();
          // Word gives a picture of the words beside them: the words are meant.
          const file = pasted === '' ? imageOf(event.clipboardData.files) : undefined;
          if (file) {
            event.preventDefault();
            setUpload({ file, ...(at ? { list: listOf(at.path), index: placeOf(at.path) + 1 } : { list: [], index: blocks.length }) });
            return;
          }
          const block = at && blockAt(blocks, at.path);
          if (!at?.field || event.target !== at.field || at.field.dataset.write !== 'rich' || !block) return;
          const made = htmlToBlocks(event.clipboardData.getData('text/html'));
          const missing = made?.lost ? `${pluralize(made.lost, 'picture')} did not come along: the other program keeps ${made.lost === 1 ? 'it' : 'them'}. Add ${made.lost === 1 ? 'it' : 'each'} from your computer.` : '';
          const [first, ...more] = made?.blocks ?? [];
          // A few words go where the cursor is, with their links and marks.
          const words = more.length > 0 || !first ? null : first.type === 'text' ? first.text : first.type === 'list' && block.type === 'list' ? linesOfList(first) : null;
          if (words !== null) {
            event.preventDefault();
            writeInto(at.field, at.field instanceof HTMLInputElement ? words.replace(/\n/g, ' ') : words);
            if (missing) setNotice({ words: missing, undo: false });
            return;
          }
          if (block.type !== 'text') return;
          // Several paragraphs, or Markdown, pasted into a text are blocks.
          const read = made ? made.blocks : /\n[ \t]*\r?\n/.test(pasted) ? markdownToBlocks(pasted).blocks : [];
          if (!made && read.length < 2) return;
          event.preventDefault();
          insert(...read);
          setNotice({ words: `${pluralize(read.length, 'block')} pasted.${missing ? ` ${missing}` : ''}`, undo: true });
        }}
      >
        {disabled ? null : (
          <div role="toolbar" aria-label="Write in the message" data-sticky-tools="" className="sticky top-[3.25rem] z-10 -mx-1 flex flex-wrap items-center gap-0.5 rounded-md border bg-card/95 px-1 py-1 shadow-xs backdrop-blur">
            <AddMenu onPick={(block) => insert(block)}>
              <Button type="button" size="sm" variant="ghost">
                <PlusIcon />
                Add a block
              </Button>
            </AddMenu>
            <span aria-hidden="true" className="mx-1 h-5 w-px bg-border" />
            <WriteTools field={() => (held && last.current?.isConnected ? last.current : null)} rich={rich} />
            <span aria-hidden="true" className="mx-1 h-5 w-px bg-border" />
            <Button type="button" size="icon-sm" variant="ghost" aria-label="Undo" title="Undo (Ctrl or Cmd Z)" disabled={history.past.length === 0} onMouseDown={(event) => event.preventDefault()} onClick={() => back('past')}>
              <Undo2Icon />
            </Button>
            <Button type="button" size="icon-sm" variant="ghost" aria-label="Redo" title="Redo (Ctrl or Cmd Shift Z)" disabled={history.future.length === 0} onMouseDown={(event) => event.preventDefault()} onClick={() => back('future')}>
              <Redo2Icon />
            </Button>
          </div>
        )}
        <div className="text-[13px]" role="status">
          {notice ? (
            <span className="flex flex-wrap items-center gap-2">
              {notice.words}
              {notice.undo ? (
                <Button ref={undo} type="button" size="sm" variant="outline" onClick={() => back('past')}>
                  <Undo2Icon />
                  Undo
                </Button>
              ) : null}
            </span>
          ) : (
            <span className="sr-only">{said}</span>
          )}
        </div>
        <BlockList path={[]} name="The message" onFile={(file, list, index) => setUpload({ file, list, index })} />
        {disabled ? null : <p className="text-[13px] text-muted-foreground">Drag a block by its handle, or press Alt, Shift and an arrow to move the one you are in. Paste or drop a picture where it goes.</p>}
      </div>
      {upload ? <UploadDialog file={upload.file} onClose={() => setUpload(null)} onDone={(media) => (setUpload(null), addPicture(media, upload))} /> : null}
    </EditingContext.Provider>
  );
}

const readPath = (path: string): Path => path.split('.').slice(1).map((one) => (/^\d+$/.test(one) ? Number(one) : one));
function findPath(blocks: Block[], wanted: Block, list: Path = []): Path | null {
  for (const [index, block] of listAt(blocks, list).entries()) {
    if (keyOf(block) === keyOf(wanted)) return [...list, index];
    for (const part of partsOf(block)) {
      const found = findPath(blocks, wanted, [...list, index, ...part.path]);
      if (found) return found;
    }
  }
  return null;
}

type OnFile = (file: File, list: Path, index: number) => void;
function BlockList({ path, name, onFile }: { path: Path; name: string; onFile: OnFile }) {
  const { blocks, disabled, add, move, dragging } = useEditing();
  const list = listAt(blocks, path);
  const items = useRef<HTMLDivElement>(null);
  const [over, setOver] = useState<number | null>(null);
  /** The place nearest to the pointer. */
  const placeAt = (event: DragEvent) => {
    const frames = [...(items.current?.children ?? [])].filter((one) => one instanceof HTMLElement && one.dataset.block);
    const index = frames.findIndex((one) => event.clientY < one.getBoundingClientRect().top + one.getBoundingClientRect().height / 2);
    return index === -1 ? frames.length : index;
  };
  return (
    <div
      ref={items}
      role="group"
      aria-label={name}
      className="relative space-y-2"
      onDragOver={(event) => {
        if (disabled || !(isBlockDrag(event) || isFileDrag(event))) return;
        event.preventDefault();
        event.stopPropagation();
        setOver(placeAt(event));
      }}
      onDragLeave={(event) => !event.currentTarget.contains(event.relatedTarget as Node | null) && setOver(null)}
      onDrop={(event) => {
        if (disabled || !(isBlockDrag(event) || isFileDrag(event))) return;
        event.preventDefault();
        event.stopPropagation();
        setOver(null);
        const index = placeAt(event);
        const file = imageOf(event.dataTransfer.files);
        if (file) onFile(file, path, index);
        else if (dragging.current) move(dragging.current, { list: path, index });
        dragging.current = null;
      }}
    >
      {list.map((block, index) => (
        <BlockFrame key={keyOf(block)} block={block} path={[...path, index]} of={list.length} marked={over === index ? 'before' : over === list.length && index === list.length - 1 ? 'after' : null} onFile={onFile} />
      ))}
      {path.length === 0 && list.length === 0 && !disabled ? (
        <button type="button" className="block min-h-24 w-full rounded-md border bg-card px-4 py-3 text-left text-sm text-muted-foreground hover:border-muted-foreground/50" onClick={() => add([], 0, text())}>
          Write here, or paste a text you have
        </button>
      ) : null}
      {disabled ? (
        list.length === 0 ? <p className="text-[13px] text-muted-foreground">Nothing here.</p> : null
      ) : (
        <AddMenu onPick={(block) => add(path, list.length, block)}>
          <button type="button" className={cn('flex h-8 w-full items-center justify-center gap-1.5 rounded-md border border-dashed border-input text-[13px] text-muted-foreground hover:bg-accent hover:text-foreground', over !== null && list.length === 0 && 'border-primary bg-primary/10')}>
            <PlusIcon className="size-3.5" />
            Add a block{path.length > 0 ? <span className="sr-only"> to {name}</span> : null}
          </button>
        </AddMenu>
      )}
    </div>
  );
}

function BlockFrame({ block, path, of, marked, onFile }: { block: Block; path: Path; of: number; marked: 'before' | 'after' | null; onFile: OnFile }) {
  const { blocks, disabled, findings, add, move, remove, set, dragging } = useEditing();
  const frame = useRef<HTMLDivElement>(null);
  const [lifted, setLifted] = useState(false);
  const here = pathText(path);
  const inner = partsOf(block).map((part) => `${pathText([...path, ...part.path])}.`);
  // Of this block and not of one inside it, which shows its own.
  const own = findings.filter(({ path: at }) => at !== undefined && (at === here || at.startsWith(`${here}.`)) && !inner.some((part) => at.startsWith(part)));
  const Icon = BLOCKS[block.type]?.icon ?? TriangleAlertIcon;
  const name = blockName(block.type);
  const places = { up: step(blocks, path, -1), down: step(blocks, path, 1), into: into(blocks, path), out: outOf(blocks, path) };
  const [list, index] = [listOf(path), placeOf(path)];
  const after = useRef<(() => void) | null>(null);
  const act = (what: () => void) => () => void (after.current = what);
  return (
    <div
      ref={frame}
      role="group"
      aria-label={`${name}, block ${index + 1} of ${of}`}
      data-block={keyOf(block)}
      data-path={here}
      data-type={block.type}
      className={cn(
        'group/block relative rounded-md border bg-card',
        own.some((one) => one.status === 'failure') ? 'border-destructive/60' : 'focus-within:border-muted-foreground/50',
        lifted && 'opacity-40',
        marked && 'before:absolute before:inset-x-0 before:h-0.5 before:rounded-full before:bg-primary',
        marked === 'before' && 'before:-top-[5px]',
        marked === 'after' && 'before:-bottom-[5px]',
      )}
    >
      <div className="flex items-center gap-1.5 px-2 pt-1 text-xs text-muted-foreground">
        {disabled ? null : (
          // For the mouse. The menu beside it, and the arrows, do the same for whoever has none.
          <span
            aria-hidden="true"
            draggable
            data-testid="drag-handle"
            className="grid size-6 cursor-grab place-items-center rounded-sm hover:bg-accent"
            onDragStart={(event) => {
              dragging.current = path;
              setLifted(true);
              event.dataTransfer.setData(DRAGGED, here);
              event.dataTransfer.effectAllowed = 'move';
              if (frame.current) event.dataTransfer.setDragImage(frame.current, 12, 12);
            }}
            onDragEnd={() => {
              dragging.current = null;
              setLifted(false);
            }}
          >
            <GripVerticalIcon className="size-4" />
          </span>
        )}
        <Icon aria-hidden="true" className="size-3.5" />
        <span className="min-w-0 flex-1 truncate">{name}</span>
        {disabled ? null : (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" size="icon-sm" variant="ghost" className="size-7" aria-label={`What to do with ${name}, block ${index + 1}`}>
                <EllipsisVerticalIcon />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              onCloseAutoFocus={(event) => {
                if (!after.current) return;
                event.preventDefault();
                after.current();
                after.current = null;
              }}
            >
              <DropdownMenuItem disabled={!places.up} onSelect={act(() => places.up && move(path, places.up))}>
                Move up
              </DropdownMenuItem>
              <DropdownMenuItem disabled={!places.down} onSelect={act(() => places.down && move(path, places.down))}>
                Move down
              </DropdownMenuItem>
              {places.into ? (
                <DropdownMenuItem onSelect={act(() => move(path, places.into!))}>Move into the {blockName(blockAt(blocks, [...list, index - 1])!.type).toLowerCase()} above</DropdownMenuItem>
              ) : null}
              {places.out ? <DropdownMenuItem onSelect={act(() => move(path, places.out!))}>Move out of here</DropdownMenuItem> : null}
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={act(() => add(list, index, text()))}>Add a text above</DropdownMenuItem>
              <DropdownMenuItem onSelect={act(() => add(list, index + 1, text()))}>Add a text below</DropdownMenuItem>
              <DropdownMenuItem onSelect={act(() => add(list, index + 1, copyOf(block)))}>Duplicate</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onSelect={act(() => remove(path))}>
                Delete
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      <fieldset disabled={disabled} className="@container min-w-0 space-y-2.5 px-2 pb-2">
        <BlockFields block={block} path={path} onChange={(next) => set(replaceAt(blocks, path, next))} onFile={onFile} />
        <Findings findings={own} />
      </fieldset>
    </div>
  );
}

/** EM-407: at the block, with the line where there is one. */
export function Findings({ findings }: { findings: Finding[] }) {
  if (findings.length === 0) return null;
  return (
    <ul className="space-y-1 text-[13px]" data-testid="findings">
      {findings.map((one, index) => (
        <li key={index} className={cn('flex gap-1.5', one.status === 'failure' && 'text-destructive')}>
          <TriangleAlertIcon aria-hidden="true" className={cn('mt-0.5 size-3.5 shrink-0', one.status === 'warning' && 'text-warning')} />
          <span className="min-w-0 break-words">
            {one.message}
            {one.line !== undefined && one.line > 1 ? ` (line ${one.line})` : ''}
          </span>
        </li>
      ))}
    </ul>
  );
}

// --- What is in a block ------------------------------------------------------------------

function ButtonFields({ button, onChange }: { button: ButtonOf; onChange: (button: ButtonOf) => void }) {
  const { untracked, ...rest } = button;
  return (
    <div className="space-y-2.5">
      <div className="grid grid-cols-1 gap-2.5 @sm:grid-cols-2">
        <Field label="Words on the button">{(id) => <Input id={id} dir="auto" {...writable(false)} value={button.label} onChange={(event) => onChange({ ...button, label: event.target.value })} />}</Field>
        <Field label="Where it leads">{(id) => <Input id={id} dir="ltr" spellCheck={false} {...writable(false)} value={button.href} onChange={(event) => onChange({ ...button, href: event.target.value })} />}</Field>
      </div>
      <Counting address={button.href} untracked={untracked === true} onChange={(on) => onChange(on ? { ...button, untracked: true } : rest)} />
    </div>
  );
}
function PictureFields({ image, onChange }: { image: { src: string; alt: string }; onChange: (image: { src: string; alt: string }) => void }) {
  const { disabled } = useEditing();
  const shown = /^https?:\/\//.test(image.src) && !image.src.includes('{{');
  return (
    <div className="grid grid-cols-1 gap-2.5 @sm:grid-cols-[7rem_minmax(0,1fr)]">
      {shown ? <Picture src={image.src} alt="" className="h-20 w-full @sm:h-24" /> : <span aria-hidden="true" className="grid h-20 place-items-center rounded-md border border-dashed border-input text-muted-foreground @sm:h-24"><ImageIcon className="size-5" /></span>}
      <div className="min-w-0 space-y-2.5">
        <Field label="Address of the picture">{(id) => <Input id={id} dir="ltr" spellCheck={false} {...writable(false)} placeholder="https://" value={image.src} onChange={(event) => onChange({ ...image, src: event.target.value })} />}</Field>
        {disabled ? null : <PickMedia onPick={(media) => onChange({ src: media.url, alt: media.alternativeText || image.alt })}>{image.src ? 'Choose another' : 'Choose a picture'}</PickMedia>}
        <AltField value={image.alt} onChange={(alt) => onChange({ ...image, alt })} />
      </div>
    </div>
  );
}

/** One item a line. What is typed stays as it is while it is typed: an empty last line is where the next item goes. */
function ListFields({ block, onChange }: { block: Extract<Block, { type: 'list' }>; onChange: (block: Block) => void }) {
  const [lines, setLines] = useState(() => linesOfList(block));
  const shown = linesOfList(listOfLines(lines, block)) === linesOfList(block) ? lines : linesOfList(block);
  const nested = block.items.some((item) => item.items);
  return (
    <div className="space-y-2.5">
      <Field label="One item on each line" hint="Two spaces first put an item under the one above.">
        {(id, hint) => <Grows id={id} aria-describedby={hint} value={shown} onChange={(event) => (setLines(event.target.value), onChange(listOfLines(event.target.value, block)))} />}
      </Field>
      <div className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
        <Tick label="Numbered" checked={block.ordered} onChange={(ordered) => onChange({ ...block, ordered })} />
        {nested ? (
          <Tick label="Second level numbered" checked={block.items.every((item) => item.items?.ordered !== false)} onChange={(ordered) => onChange({ ...block, items: block.items.map((item) => (item.items ? { ...item, items: { ...item.items, ordered } } : item)) })} />
        ) : null}
      </div>
    </div>
  );
}

function TestField({ value, label, onChange }: { value: string; label: string; onChange: (test: string) => void }) {
  const { disabled } = useEditing();
  const [asking, setAsking] = useState(false);
  const field = useRef<HTMLButtonElement>(null);
  return (
    <div className="flex flex-wrap items-end gap-2">
      <Field label={label} className="flex-1 basis-56">
        {(id) => <Input id={id} dir="ltr" spellCheck={false} className="font-mono text-[12.5px]" maxLength={1000} value={value} onChange={(event) => onChange(event.target.value)} />}
      </Field>
      {disabled ? null : (
        <Button ref={field} type="button" variant="outline" onClick={() => setAsking(true)}>
          Choose
        </Button>
      )}
      {asking ? <TestDialog title="Who sees these blocks" explains="For everybody else, the blocks of the next case are shown, or nothing." act="Use this test" onClose={() => (setAsking(false), focusNext(field))} onDone={(test) => (setAsking(false), onChange(test), focusNext(field))} /> : null}
    </div>
  );
}

const HEADING_SIZE = { 1: 'text-xl', 2: 'text-lg', 3: 'text-base' } as const;
function BlockFields({ block, path, onChange, onFile }: { block: Block; path: Path; onChange: (block: Block) => void; onFile: OnFile }) {
  const { disabled, split, joinBack } = useEditing();
  switch (block.type) {
    case 'heading':
      return (
        <div className="flex flex-wrap gap-2">
          <Grows
            aria-label="Heading"
            placeholder="A title"
            className={cn('w-auto min-w-0 flex-1 basis-56 font-semibold', QUIET, HEADING_SIZE[block.level])}
            value={block.text}
            onChange={(event) => onChange({ ...block, text: event.target.value.replace(/\s*\n\s*/g, ' ') })}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
              // A title is one line, and what follows it is a paragraph.
              event.preventDefault();
              const { selectionStart: from, selectionEnd: to, value } = event.currentTarget;
              split(path, { ...block, text: value.slice(0, from).trim() }, text(value.slice(to).trim()));
            }}
          />
          <select className="select-native w-28" aria-label="Size of the heading" value={block.level} onChange={(event) => onChange({ ...block, level: Number(event.target.value) as 1 })}>
            <option value={1}>Large</option>
            <option value={2}>Medium</option>
            <option value={3}>Small</option>
          </select>
        </div>
      );
    case 'text':
      return (
        <Grows
          aria-label="Text"
          className={QUIET}
          placeholder="Write, or press Add a block"
          value={block.text}
          onChange={(event) => onChange({ ...block, text: event.target.value })}
          onKeyDown={(event) => {
            const { selectionStart: from, selectionEnd: to, value } = event.currentTarget;
            // A second Enter on an empty line begins another paragraph, which is another block.
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && from === to && value[from - 1] === '\n') {
              event.preventDefault();
              split(path, { ...block, text: value.slice(0, from).replace(/\n+$/, '') }, text(value.slice(from).replace(/^\n+/, '')));
            } else if (event.key === 'Backspace' && value === '' && placeOf(path) > 0) {
              event.preventDefault();
              joinBack(path);
            }
          }}
        />
      );
    case 'image':
      return (
        <div className="space-y-2.5">
          <PictureFields image={block} onChange={(image) => onChange({ ...block, ...image })} />
          <Field label="Where a press on it leads (optional)">
            {(id) => (
              <Input
                id={id}
                dir="ltr"
                spellCheck={false}
                {...writable(false)}
                value={block.href ?? ''}
                onChange={(event) => {
                  const { href: _, untracked, ...rest } = block;
                  onChange(event.target.value === '' ? rest : { ...rest, href: event.target.value, ...(untracked ? { untracked } : {}) });
                }}
              />
            )}
          </Field>
          {block.href ? (
            <Counting
              address={block.href}
              untracked={block.untracked === true}
              onChange={(on) => {
                const { untracked: _, ...rest } = block;
                onChange(on ? { ...rest, untracked: true } : rest);
              }}
            />
          ) : null}
        </div>
      );
    case 'button':
      return <ButtonFields button={block} onChange={(button) => onChange({ type: 'button', ...button })} />;
    case 'columns':
      return (
        <div className="grid grid-cols-1 gap-3 @md:grid-cols-2">
          {partsOf(block).map((part) => (
            <Inner key={part.name} path={[...path, ...part.path]} name={part.name} onFile={onFile} />
          ))}
        </div>
      );
    case 'callout':
      return <BlockList path={[...path, 'blocks']} name="Callout" onFile={onFile} />;
    case 'list':
      return <ListFields block={block} onChange={onChange} />;
    case 'quote':
      return <Grows aria-label="Quote" placeholder="Somebody’s words" className={cn('italic', QUIET)} value={block.text} onChange={(event) => onChange({ ...block, text: event.target.value })} />;
    case 'code':
      return (
        <div className="space-y-2.5">
          <Grows aria-label="Code" rich={false} dir="ltr" spellCheck={false} className="font-mono text-[12.5px]" value={block.code} onChange={(event) => onChange({ ...block, code: event.target.value })} />
          <Field label="Language (optional)" className="max-w-48">
            {(id) => (
              <Input
                id={id}
                maxLength={40}
                spellCheck={false}
                placeholder="js"
                value={block.language ?? ''}
                onChange={(event) => {
                  const language = event.target.value.replace(/[\s`]/g, '');
                  onChange({ type: 'code', code: block.code, ...(language ? { language } : {}) });
                }}
              />
            )}
          </Field>
        </div>
      );
    case 'divider':
      return <hr className="my-2" />;
    case 'spacer':
      return (
        <Field label="Height in pixels, 4 to 200" className="max-w-48">
          {(id) => <Height id={id} height={block.height} onChange={(height) => onChange({ ...block, height })} />}
        </Field>
      );
    case 'hero': {
      const { image, button, ...rest } = block;
      const next = (patch: { image?: typeof image; button?: typeof button; title?: string; text?: string }) => {
        const all = { ...block, ...patch };
        onChange({ ...rest, title: all.title, text: all.text, ...(all.image ? { image: all.image } : {}), ...(all.button ? { button: all.button } : {}) });
      };
      return (
        <div className="space-y-2.5">
          {image ? <PictureFields image={image} onChange={(image) => next({ image })} /> : null}
          <Field label="Title">{(id) => <Input id={id} dir="auto" className="font-semibold" {...writable(true)} value={block.title} onChange={(event) => next({ title: event.target.value })} />}</Field>
          <Field label="Text">{(id) => <Grows id={id} value={block.text} onChange={(event) => next({ text: event.target.value })} />}</Field>
          {button ? <ButtonFields button={button} onChange={(button) => next({ button })} /> : null}
          {disabled ? null : (
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" variant="outline" onClick={() => next({ image: image ? undefined : { src: '', alt: '' } })}>
                {image ? 'Without a picture' : 'With a picture'}
              </Button>
              <Button type="button" size="sm" variant="outline" onClick={() => next({ button: button ? undefined : { label: '', href: LINK } })}>
                {button ? 'Without a button' : 'With a button'}
              </Button>
            </div>
          )}
        </div>
      );
    }
    case 'condition':
      return (
        <div className="space-y-3">
          {block.branches.map((branch, index) => (
            <div key={index} className="space-y-2.5 border-l-2 pl-3">
              <TestField label={index === 0 ? 'Shown if' : 'Otherwise, shown if'} value={branch.if} onChange={(test) => onChange({ ...block, branches: block.branches.map((one, at) => (at === index ? { ...one, if: test } : one)) })} />
              <BlockList path={[...path, 'branches', index, 'blocks']} name={partsOf(block)[index]!.name} onFile={onFile} />
              {disabled || block.branches.length === 1 ? null : (
                <Button type="button" size="sm" variant="ghost" onClick={() => onChange({ ...block, branches: block.branches.filter((_, at) => at !== index) })}>
                  Remove this case and its blocks
                </Button>
              )}
            </div>
          ))}
          {block.else ? (
            <div className="space-y-2.5 border-l-2 pl-3">
              <p className="text-sm font-medium">For everybody else</p>
              <BlockList path={[...path, 'else']} name="Shown otherwise" onFile={onFile} />
            </div>
          ) : null}
          {disabled ? null : (
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" variant="outline" onClick={() => onChange({ ...block, branches: [...block.branches, { if: 'first_name', blocks: [text()] }] })}>
                Another case
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  const { else: otherwise, ...rest } = block;
                  onChange(otherwise ? rest : { ...rest, else: [text()] });
                }}
              >
                {block.else ? 'Nothing for everybody else' : 'Something for everybody else'}
              </Button>
            </div>
          )}
        </div>
      );
    case 'html':
      return <Grows aria-label="HTML" rich={false} dir="ltr" spellCheck={false} className="font-mono text-[12.5px]" placeholder="<p>…</p>" value={block.html} onChange={(event) => onChange({ ...block, html: event.target.value })} />;
    case 'broken':
      return <Input aria-label="A line that is no block" className="font-mono text-[12.5px]" value={block.markdown} onChange={(event) => onChange({ ...block, markdown: event.target.value })} />;
  }
}

function Inner({ path, name, onFile }: { path: Path; name: string; onFile: OnFile }) {
  return (
    <div className="min-w-0 space-y-1.5">
      <p className="text-[13px] text-muted-foreground">{name}</p>
      <BlockList path={path} name={name} onFile={onFile} />
    </div>
  );
}

/** A number being typed passes through ones that are too small: it is taken once it can be. */
function Height({ id, height, onChange }: { id: string; height: number; onChange: (height: number) => void }) {
  const [typed, setTyped] = useState({ text: String(height), height });
  return (
    <Input
      id={id}
      type="number"
      min={4}
      max={200}
      value={typed.height === height ? typed.text : height}
      onChange={({ target }) => {
        const asked = Math.round(Number(target.value));
        const next = asked >= 4 && asked <= 200 ? asked : height;
        setTyped({ text: target.value, height: next });
        if (next !== height) onChange(next);
      }}
      onBlur={() => setTyped({ text: String(height), height })}
    />
  );
}
