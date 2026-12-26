import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { toast } from 'sonner';
import { blocksToMarkdown, type Content, type Edition } from '@inlet/shared/email';
import { ApiError } from '@/lib/api';
import { diffLines, sameText } from '@/lib/email-blocks';
import type { Difference } from '@/lib/email-messages';
import { isInDoubt } from '@/lib/email-sendings';
import { languageName } from '@/lib/format';
import { cn } from '@/lib/utils';
import { AskBeforeLeaving } from '@/components/unsaved';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { errorText } from './parts';
import { State } from './delivery-parts';

/** EM-405: a draft that saves itself, and what happens when two people write the same one. */

const SAVE_AFTER_MS = 1_500;
const TRY_AGAIN_MS = 10_000;
/** What may work the next time without a change: no answer, a server that restarts, a session that ended. */
const mayPass = (error: unknown) => !(error instanceof ApiError) || error.status === 401 || error.status === 429 || error.status >= 500;

export type SaveState = 'saved' | 'waiting' | 'saving' | 'refused' | 'conflict';

/**
 * `saved` is what the server answered last. `value` is what is on screen, and is never replaced by an answer: whoever is
 * typing keeps their words and their place. One save at a time, 1.5 seconds after the last change.
 */
export function useDraft<Value, Saved extends { revision: number }>({ first, valueOf, save, read, hold = false }: { first: Saved; valueOf: (saved: Saved) => Value; save: (value: Value, revision: number) => Promise<Saved>; read: () => Promise<Saved>; /** Something is typed that `value` does not have yet: what was read since does not take its place. */ hold?: boolean }) {
  const [saved, setSaved] = useState(first);
  const [value, setValue] = useState(() => valueOf(first));
  const [state, setState] = useState<SaveState>('saved');
  const [error, setError] = useState<unknown>(null);
  /** What a colleague saved meanwhile. */
  const [theirs, setTheirs] = useState<Saved | null>(null);
  /** Another each time what is on screen is replaced: fields that hold what is typed begin again. */
  const [generation, setGeneration] = useState(0);
  const now = useRef({ value, saved: value, revision: first.revision, conflict: false });
  const running = useRef<Promise<boolean> | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const calls = useRef({ save, read, valueOf, hold });
  calls.current = { save, read, valueOf, hold };

  const taken = (answer: Saved, held: Value) => {
    now.current.saved = held;
    now.current.revision = answer.revision;
    now.current.conflict = false;
    setSaved(answer);
    setTheirs(null);
    setError(null);
  };
  /** Everything typed so far, saved. False when it could not be. `quietly`: nobody asked for it. */
  const flush = useCallback(async (quietly = false): Promise<boolean> => {
    window.clearTimeout(timer.current);
    while (running.current) await running.current;
    const at = now.current;
    if (at.conflict) return false;
    if (at.value === at.saved) return true;
    const held = at.value;
    if (!quietly) setState('saving');
    running.current = (async () => {
      try {
        taken(await calls.current.save(held, at.revision), held);
        return true;
      } catch (failure) {
        if (failure instanceof ApiError && failure.code === 'stale_revision') {
          try {
            const other = await calls.current.read();
            // Our own last save, whose answer was lost.
            if (sameText(calls.current.valueOf(other), held)) {
              taken(other, held);
              return true;
            }
            at.conflict = true;
            setTheirs(other);
            setState('conflict');
            return false;
          } catch (unread) {
            failure = unread;
          }
        }
        setError(failure);
        setState('refused');
        return false;
      }
    })();
    const done = await running.current;
    running.current = null;
    if (!done) return false;
    // More was typed while it was being saved.
    if (now.current.value !== held) return flush();
    setState('saved');
    return true;
  }, []);

  const change = useCallback(
    (next: Value | ((before: Value) => Value)) => {
      const at = now.current;
      const value = typeof next === 'function' ? (next as (before: Value) => Value)(at.value) : next;
      if (value === at.value) return;
      at.value = value;
      setValue(() => value);
      if (at.conflict) return;
      setState('waiting');
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => void flush(), SAVE_AFTER_MS);
    },
    [flush],
  );
  // A phone closes the page of another application without a word: what is typed goes when it is left.
  useEffect(() => {
    const left = () => void (document.visibilityState === 'hidden' && flush(true));
    document.addEventListener('visibilitychange', left);
    return () => {
      document.removeEventListener('visibilitychange', left);
      window.clearTimeout(timer.current);
    };
  }, [flush]);
  // The network comes back, or somebody signed in in another tab: what was refused is tried again without a press.
  const again = state === 'refused' && mayPass(error);
  useEffect(() => {
    if (!again) return;
    const retry = () => void flush(true);
    const every = window.setInterval(retry, TRY_AGAIN_MS);
    window.addEventListener('online', retry);
    window.addEventListener('focus', retry);
    return () => {
      window.clearInterval(every);
      window.removeEventListener('online', retry);
      window.removeEventListener('focus', retry);
    };
  }, [again, flush]);

  /** What the server holds, in place of what is on screen: theirs, or what a publication or a restoration answered. */
  const adopt = useCallback((answer: Saved, inPlace: boolean) => {
    const held = inPlace ? calls.current.valueOf(answer) : now.current.value;
    if (inPlace) {
      now.current.value = held;
      setValue(() => held);
      setGeneration((count) => count + 1);
    }
    taken(answer, held);
    setState('saved');
  }, []);
  /**
   * Another act on the same row, which moves its revision: after what is typed is saved, and before what is typed meanwhile is. Null when that could
   * not be saved; what the act refuses is thrown. Without an answer, or after a colleague's save, the row is read again: `done` says whether the act
   * is, and what is there now is on screen, or beside what was typed meanwhile.
   */
  const through = useCallback(async (act: (revision: number) => Promise<Saved>, done: (now: Saved) => boolean): Promise<Saved | null> => {
    if (!(await flush())) return null;
    const { value: held, revision } = now.current;
    const acting = (async () => {
      try {
        const answer = await act(revision);
        taken(answer, held);
        return answer;
      } catch (failure) {
        const other = isInDoubt(failure) ? await calls.current.read().catch(() => null) : null;
        if (!other || other.revision <= revision) throw failure;
        if (sameText(calls.current.valueOf(other), held)) taken(other, held);
        else if (now.current.value === held && !calls.current.hold) adopt(other, true);
        else {
          now.current.conflict = true;
          setTheirs(other);
          setState('conflict');
        }
        if (done(other)) return other;
        throw failure;
      }
    })();
    running.current = acting.then(() => true, () => false);
    try {
      return await acting;
    } finally {
      running.current = null;
      if (now.current.value !== held) void flush();
    }
  }, [flush, adopt]);
  /** Ours over theirs, after reading them. Refused again if somebody saved since. */
  const replaceTheirs = useCallback(() => {
    if (!theirs) return;
    now.current.revision = theirs.revision;
    now.current.conflict = false;
    now.current.saved = calls.current.valueOf(theirs);
    setTheirs(null);
    void flush();
  }, [theirs, flush]);

  // Read again meanwhile, and nothing is being typed: what a colleague saved is shown, and not found out by a refusal.
  useEffect(() => {
    if (!hold && first.revision > now.current.revision && now.current.value === now.current.saved && !running.current) adopt(first, true);
  }, [first, adopt, hold]);

  return { generation, value, saved, state, error, theirs, change, flush, through, adopt, replaceTheirs };
}

const LEAVING = 'What you typed last is still on its way. This page closes by itself once it is saved.';
/** EM-405: nobody loses what they typed by leaving, and nobody is asked about what a moment saves. */
export function AskDraft({ draft, when }: { draft: { state: SaveState; error: unknown; flush: () => Promise<boolean> }; when: boolean }) {
  return (
    <AskBeforeLeaving
      when={when}
      save={draft.flush}
      title="Leave before it is saved?"
      lost={draft.state === 'refused' ? `It could not be saved: ${errorText(draft.error)} What you changed since the last save is lost.` : draft.state === 'conflict' ? 'Somebody else changed it, and what you typed since is not saved. Compare the two first, or lose yours.' : LEAVING}
      leave="Leave and lose it"
      stay="Stay here"
    />
  );
}

const WORDS: Record<SaveState, { tone: 'good' | 'waiting' | 'bad'; words: string }> = {
  saved: { tone: 'good', words: 'Saved' },
  waiting: { tone: 'waiting', words: 'Not saved yet' },
  saving: { tone: 'waiting', words: 'Saving' },
  refused: { tone: 'bad', words: 'Not saved' },
  conflict: { tone: 'bad', words: 'Not saved: somebody else changed it' },
};
const UNSAVED = 'unsaved-draft';
const showConflict = (event: ReactMouseEvent<HTMLButtonElement>) => {
  event.preventDefault();
  // The corner gives the focus back to the text as soon as its button loses it: it is let do so first.
  event.currentTarget.blur();
  document.querySelector<HTMLElement>('[data-conflict]')?.focus();
};
/** Beside the title. One writes far below it, so what is wrong follows in a corner of the window until it is right. */
export function SaveStateLine({ draft, ended: over }: { draft: { state: SaveState; error: unknown; flush: () => unknown }; /** It can never be saved here again: why, and what can be done with what was typed. */ ended?: { why: string; label: string; act: () => void } | null }) {
  const { tone, words } = WORDS[draft.state];
  const ended = draft.error instanceof ApiError && draft.error.status === 401;
  const why = draft.state !== 'refused' ? null : over ? over.why : ended ? 'Your session has ended' : errorText(draft.error, 'Check your connection. What you typed is still here, and is tried again by itself.');
  const act = useRef(over?.act);
  act.current = over?.act;
  useEffect(() => {
    // Taken away once it is saved, and not at each attempt: a dismissal acts a frame later, on whatever is there by then.
    if (draft.state === 'saved') toast.dismiss(UNSAVED);
    if (tone !== 'bad') return;
    toast.error(words, {
      id: UNSAVED,
      duration: Infinity,
      description: draft.state === 'conflict' ? 'Nothing more is saved until you choose between the two.' : ended ? 'Your session has ended. Sign in in another tab: what you typed stays here, and is saved when you come back.' : why,
      action:
        over
          ? { label: over.label, onClick: (event) => (event.preventDefault(), act.current?.()) }
          : draft.state === 'conflict'
          ? { label: 'Choose', onClick: showConflict }
          : ended
            ? { label: 'Sign in', onClick: (event) => (event.preventDefault(), window.open('/sign-in', '_blank')) }
            : { label: 'Try again', onClick: (event) => (event.preventDefault(), draft.flush()) },
    });
  }, [draft.state, ended, why, over?.label]);
  useEffect(() => () => void toast.dismiss(UNSAVED), []);
  return (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]" data-testid="save-state">
      <State tone={tone}>
        {words}
        {why ? `. ${why}${ended && !over ? '.' : ''}` : ''}
      </State>
      {draft.state === 'refused' && !over ? (
        <Button type="button" size="sm" variant="outline" onClick={() => void draft.flush()}>
          Try again
        </Button>
      ) : null}
    </span>
  );
}

// --- What differs ------------------------------------------------------------------

const bodyOf = (edition: Edition) => (edition.format === 'blocks' ? blocksToMarkdown(edition.blocks) : edition.format === 'html' ? edition.html : edition.text);
/** Text by text, as the server compares two versions. */
export function differences(before: { content: Content; [more: string]: unknown }, after: { content: Content; [more: string]: unknown }): Difference[] {
  const texts = ({ content, ...more }: typeof before) =>
    new Map<string, string>([
      ...Object.entries(content).flatMap(([language, edition]): [string, string][] => [
        [`${language}.format`, edition.format],
        [`${language}.subject`, edition.subject],
        [`${language}.preheader`, edition.preheader],
        [`${language}.body`, bodyOf(edition)],
        ...('plainText' in edition && edition.plainText !== undefined ? [[`${language}.plainText`, edition.plainText] as [string, string]] : []),
      ]),
      ...Object.entries(more).map(([name, value]): [string, string] => [name, JSON.stringify(value, null, 2)]),
    ]);
  const [from, to] = [texts(before), texts(after)];
  return [...new Set([...from.keys(), ...to.keys()])].map((path) => ({ path, before: from.get(path) ?? null, after: to.get(path) ?? null })).filter((one) => one.before !== one.after);
}

const PART_WORDS: Record<string, string> = { format: 'Format', subject: 'Subject', preheader: 'Preheader', body: 'Body', plainText: 'Plain text', values: 'Expected values', tracking: 'What is counted', name: 'Name', title: 'Title', stream: 'Kind of message', listId: 'List', senderId: 'Sender', senderName: 'Name shown', brandId: 'Brand', audience: 'Who receives it', plan: 'Waves', test: 'Test of two versions', goal: 'Goal', holdoutPercent: 'Held out, in %', links: 'Parameters of links', guard: 'Limits of the guard', skipFirstTenth: 'Without a first tenth', capExempt: 'Whatever the frequency cap' };
function nameOf(path: string): string {
  const cut = path.lastIndexOf('.');
  const part = PART_WORDS[path.slice(cut + 1)] ?? path;
  return cut === -1 ? part : `${part}, ${languageName(path.slice(0, cut)) ?? path.slice(0, cut)}`;
}

/** Lines that went and lines that came, each with its sign and a word for whoever does not see it. */
export function Changes({ changes, none = 'Nothing differs.' }: { changes: Difference[]; none?: string }) {
  if (changes.length === 0) return <p className="text-sm text-muted-foreground">{none}</p>;
  return (
    <div className="space-y-4" data-testid="changes">
      {changes.map(({ path, before, after }) => (
        <section key={path} className="space-y-1.5" aria-label={nameOf(path)}>
          <h4 className="text-[13px] font-medium">
            {nameOf(path)}
            {before === null ? ', added' : after === null ? ', removed' : ''}
          </h4>
          <div className="max-h-80 overflow-auto rounded-md border bg-rail py-1.5 font-mono text-[12.5px] leading-relaxed" tabIndex={0} role="region" aria-label={`What changed in ${nameOf(path)}`}>
            {diffLines(before ?? '', after ?? '').map((line, index) => (
              <div key={index} dir="auto" className={cn('whitespace-pre-wrap break-words px-3', line.kind === 'added' && 'bg-success/15', line.kind === 'removed' && 'bg-destructive/12')}>
                <span aria-hidden="true" className="inline-block w-4 select-none text-muted-foreground">
                  {line.kind === 'added' ? '+' : line.kind === 'removed' ? '−' : ''}
                </span>
                {line.kind === 'same' ? null : <span className="sr-only">{line.kind === 'added' ? 'Added: ' : 'Removed: '}</span>}
                {line.text}
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

/** EM-405: nothing is lost, theirs or ours. `keepCopy` is left out where there is nothing to copy into. */
export function Conflict({ changes, onTheirs, onOurs, keepCopy, copying = false, what }: { changes: () => Difference[]; onTheirs: () => void; onOurs: () => void; keepCopy?: () => void; copying?: boolean; what: ReactNode }) {
  const [comparing, setComparing] = useState(false);
  const acts = (
    <>
      <Button size="sm" variant="outline" onClick={onTheirs}>
        Read theirs
      </Button>
      {keepCopy ? (
        <Button size="sm" variant="outline" disabled={copying} onClick={keepCopy}>
          Keep mine as a copy
        </Button>
      ) : null}
      <Button size="sm" variant="destructive-outline" onClick={onOurs}>
        Replace theirs with mine
      </Button>
    </>
  );
  return (
    <div role="alert" tabIndex={-1} data-conflict="" className="flex scroll-mt-20 flex-wrap items-center gap-x-4 gap-y-2 rounded-md border border-destructive/50 bg-destructive/8 px-3 py-2.5 text-sm" data-testid="conflict">
      <div className="min-w-0 flex-1 basis-72 space-y-1">
        <p className="font-medium">Somebody saved {what} while you were writing.</p>
        <p>What you typed is on this page and is not saved. Compare the two before you choose: reading theirs drops yours.</p>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={() => setComparing(true)}>
          Compare
        </Button>
        {acts}
      </div>
      <Dialog open={comparing} onOpenChange={setComparing}>
        <DialogContent className="max-w-3xl">
          <DialogHeader>
            <DialogTitle>Theirs, and what yours changes in it</DialogTitle>
            <DialogDescription>A line with − is in theirs only, a line with + in yours only.</DialogDescription>
          </DialogHeader>
          <Changes changes={comparing ? changes() : []} />
          <DialogFooter className="flex-wrap">{acts}</DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
