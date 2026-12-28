import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ImagePlusIcon, MessageSquareTextIcon, PaperclipIcon, StickyNoteIcon } from 'lucide-react';
import { toast } from 'sonner';
import { SUPPORT_LIMITS, savedReplyGaps } from '@inlet/shared/support-core';
import { api, ApiError, type Member, type SupportDatabase, type SupportSavedReply } from '@/lib/api';
import { inboxApi, isImage, useSessionState, type SupportConversation, type SupportProposal, type SupportReach, type SupportThen } from '@/lib/support-inbox';
import { errorText, useAct } from '@/components/email/parts';
import { Problem } from '@/components/page-parts';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { cn } from '@/lib/utils';
import { boxOf, holds, turnTo, useBox, write, type DraftKind, type Place } from './drafts';
import { mentioned, useNaming } from './mentions';
import { Recipients, isReached, seenThrough, takesFiles, whomChanged } from './participants';
import { personName, useRefreshInbox } from './parts';
import { Proposal } from './proposal';
import { AttachedFiles, IMAGE_TYPES, useUploads } from './reply-images';
import { SavedReplyPicker } from './saved-reply-picker';
import { forgetOutcome, isKindOf, isTakenBack, startSending, stopAsking, useSending, watchSending, type Outcome } from './sending';
import { MOD, useShortcuts } from './shortcuts';
import { Unanswered } from './start-dialog';
import { catchUp } from './use-conversation';

/**
 * Where a reply and a note are written (SU-081 to SU-086, SU-152). Which of the two it is, and who will read it, is said
 * before anything is written. They are two boxes and not two buttons on one text: a press on the wrong one must not
 * tell a person what was meant for a colleague.
 */
export function ReplyBox({
  database,
  conversation,
  deleted,
  reach,
  reachFailed,
  onAddress,
  asked,
  members,
  userId,
  lastSeen,
  onSeen,
  onSent,
  onShow,
  wanted,
  onTyping,
  slot,
}: {
  database: SupportDatabase;
  conversation: SupportConversation;
  /** It is no more, and what is shown is what it was. */
  deleted: boolean;
  /** Undefined: not known yet. */
  reach: SupportReach | undefined;
  /** Why it could not be asked, the last time. */
  reachFailed: unknown;
  /** To give the person an address, or another one. */
  onAddress: () => void;
  /** What the page was opened with: the ID or the number the cache knows it by. */
  asked: string;
  members: Member[];
  userId: string;
  /** The `position` up to which the timeline was under their eyes. */
  lastSeen: RefObject<number>;
  onSeen: (position: number) => void;
  /** A reply was taken: what comes after it is new. */
  onSent: (position: number) => void;
  /** Bring this entry, or the end, into view, and give the timeline the focus when `focus`. */
  onShow: (id: string | null, focus: boolean) => void;
  /** The conversation whose box should have the focus as soon as it is there. */
  wanted: RefObject<string | null>;
  /** SU-084: whether they are writing, as it changes. */
  onTyping: (writing: boolean) => void;
  /** At the end of the timeline, where the proposed reply is shown: when it comes, nothing that is read or typed moves. */
  slot: HTMLElement | null;
}) {
  const { requester } = conversation;
  const name = personName(requester);
  const place: Place = { userId, databaseId: database.id, conversationId: conversation.id };
  const box = useBox(place, conversation.draft);
  const { kind } = box;
  const { text, images } = box[kind];
  const queryClient = useQueryClient();
  const refresh = useRefreshInbox(database.id);
  const ids = useId();
  const area = useRef<HTMLTextAreaElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const [picking, setPicking] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const session = useSessionState();
  const { attempt, silent, outcome } = useSending(place);
  /** SU-014: replying to a conversation nobody has takes it, unless they say otherwise. */
  const [takes, setTakes] = useState(true);
  const proposal = conversation.proposal;
  /** The proposal this text began from, while it is still the one that waits. */
  const basis = box.reply.proposal !== null && box.reply.proposal === proposal?.createdAt ? proposal : null;
  /** Before the first answer: their application shows it, and nobody else ever took part, nor was their address changed. The box names them already, and the server refuses what was changed since. */
  const themAlone = (requester.userIdVerified || requester.deviceId !== null) && conversation.participants.every(({ isRequester }) => isRequester) && whomChanged(conversation.entries) === 0;
  const canReach = (isReached(reach) ?? (themAlone || reachFailed !== null)) && !conversation.filteredReason;
  /** Known, and not only not known yet: what is typed meanwhile is not taken away. */
  const nobody = isReached(reach) === false || conversation.filteredReason !== null;

  /** One line high until one writes, so that the timeline has the room. */
  const [tall, setTall] = useState(false);
  const onLeave = () => {
    const shrink = () => window.setTimeout(() => document.activeElement !== area.current && setTall(false));
    // Not before the press that took the focus is over: what is pressed would move from under it.
    if (document.documentElement.matches(':active')) window.addEventListener('pointerup', shrink, { once: true });
    else shrink();
  };

  // --- The caret -----------------------------------------------------------

  const select = useRef<[number, number] | null>(null);
  const [caret, setCaret] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (select.current && area.current) {
      area.current.setSelectionRange(...select.current);
      select.current = null;
    }
    if (wanted.current === conversation.id && area.current) {
      wanted.current = null;
      area.current.focus();
    }
  });
  const begin = (next: DraftKind) => {
    if (kind === next) return area.current?.focus();
    wanted.current = conversation.id;
    turnTo(place, next);
  };
  const type = (value: string) => {
    onTyping(value.trim() !== '');
    write(place, kind, { text: value });
  };

  // --- Sending -------------------------------------------------------------

  /** `whole`: the proposal, as it is. What the author had seen is read here, at the press, and not when it goes. */
  const send = (then: SupportThen, whole?: string) => {
    setProblem(null);
    const { reply } = boxOf(place);
    const from = whole ?? basis?.createdAt;
    const common = { then, lastSeen: seenThrough(conversation.entries, lastSeen.current), assign: takes };
    startSending(queryClient, {
      place,
      name,
      written: whole ? null : reply,
      body: from ? { what: 'proposal', ...common, createdAt: from, ...(whole ? {} : { markdown: reply.text }) } : { what: 'reply', ...common, markdown: reply.text, attachmentIds: reply.images.map(({ id }) => id) },
    });
  };
  const note = () => {
    setProblem(null);
    const written = boxOf(place).note;
    startSending(queryClient, { place, name, written, body: { what: 'note', markdown: written.text, attachmentIds: written.images.map(({ id }) => id), mentions: mentioned(written.text, members, written.named).map((member) => member.userId) } });
  };

  /** SU-082: the text stays, and everything since is on the page before one can send again. */
  const refused = async ({ attempt: { body }, error, unsure }: Extract<Outcome, { entry: null }>) => {
    const what = body.what === 'note' ? 'note' : 'reply';
    if (isTakenBack(error)) return setProblem('Your reply was taken back, and is not sent again. Its text is kept here.');
    if (unsure) return setProblem(`${error === null ? '' : `${errorText(error)} `}Your ${what} may have ${what === 'note' ? 'been added' : 'left'}, and its text is kept here. Look at the timeline before you send it again.`);
    if (!(error instanceof ApiError) || error.code !== 'conversation_changed' || body.what === 'note') return setProblem(`Not sent, and your text is kept. ${errorText(error)}`);
    setProblem(`Not sent, and your text is kept. ${error.message}`);
    const from = body.lastSeen;
    const held = await catchUp(queryClient, database.id, asked, from).catch(() => undefined);
    const since = held?.id === conversation.id ? held.entries.filter((entry) => entry.position > from && entry.kind !== 'activity') : [];
    if (since.length > 0) setProblem(`Not sent: ${since.length === 1 ? 'something was' : `${since.length} entries were`} written since you last looked. Your text is kept. Read ${since.length === 1 ? 'it' : 'them'} to the end, then send again or change your reply.`);
    else if (held?.id === conversation.id && whomChanged(held.entries) > from) setProblem('Not sent: who receives the reply was changed since you last looked. Your text is kept. Read who receives it now, then send it.');
    // Not back over what they have read while the answer was on its way.
    onShow(since.find((entry) => entry.position > lastSeen.current)?.id ?? null, false);
  };
  // Whoever sent it may have been away meanwhile: what became of it waits here (`sending.ts`).
  useEffect(() => watchSending(place), []);
  useEffect(() => {
    if (!outcome) return;
    forgetOutcome(place);
    if (outcome.entry === null) return void refused(outcome);
    const { entry, attempt: done } = outcome;
    onTyping(false);
    if (done.body.what !== 'note') {
      // The server has made sure that its author had seen all that is before it.
      onSeen(entry.position);
      onSent(entry.position);
      return onShow(entry.id, true);
    }
    // A note is taken whatever was written meanwhile, which only the timeline can say was read.
    onShow(null, true);
    void catchUp(queryClient, database.id, asked, lastSeen.current).then(
      () => onShow(entry.id, false),
      () => {},
    );
  }, [outcome]);
  const discard = useAct({
    mutationFn: () => inboxApi.discardProposal(database.id, conversation.id),
    onSuccess: async () => {
      onShow(null, true);
      await refresh();
    },
    onError: (error) => (toast.error(errorText(error)), void refresh()),
  });

  const { uploading, add } = useUploads(place, kind, kind === 'note' || takesFiles(reach), setProblem);
  const gaps = savedReplyGaps(box.reply.text);
  const busy = attempt !== null;
  const away = session !== 'here';
  /** SU-081. Of a note any file is the team's to keep. */
  const anyFile = kind === 'note' || takesFiles(reach);
  const unshown = kind === 'reply' && reach && !anyFile ? images.filter((file) => !isImage(file)) : [];
  const mayReply = canReach && !deleted && !busy && !away && uploading === 0 && box.reply.text.trim() !== '' && gaps.length === 0 && unshown.length === 0;
  const mayNote = !deleted && !busy && !away && uploading === 0 && box.note.text.trim() !== '';

  const noImages = kind === 'reply' && basis !== null;

  // --- Saved replies (SU-086) -------------------------------------------------

  const shown = useQuery({ queryKey: ['support-shown-name', database.id], queryFn: () => api.getSupportShownName(database.id) });
  const tags = useQuery({ queryKey: ['support-tags', database.id], queryFn: () => api.listSupportTags(database.id) });
  const label = useAct({ mutationFn: (names: string[]) => inboxApi.change(database.id, conversation.id, { tags: { add: names } }), onSuccess: refresh, onError: (error) => toast.error(errorText(error)) });
  const insert = (saved: SupportSavedReply, filled: string) => {
    const now = boxOf(place).reply.text;
    // Where the caret was left, or at the end of a text that nobody has been in yet.
    const [at, to] = kind === 'reply' && caret !== null && area.current ? [area.current.selectionStart, area.current.selectionEnd] : [now.length, now.length];
    write(place, 'reply', { text: now.slice(0, at) + filled + now.slice(to) });
    const gap = /\{\{[^{}]*\}\}/.exec(filled);
    select.current = gap && savedReplyGaps(gap[0]).length > 0 ? [at + gap.index, at + gap.index + gap[0].length] : [at + filled.length, at + filled.length];
    const names = (tags.data ?? []).filter(({ id }) => saved.tagIds.includes(id) && !conversation.tags.some((tag) => tag.id === id)).map((tag) => tag.name);
    if (names.length > 0) label.mutate(names);
    setPicking(false);
  };
  const toGap = () => {
    const match = [...box.reply.text.matchAll(/\{\{[^{}]*(?:\}\}|$)/g)].find(([part]) => savedReplyGaps(part).length > 0);
    area.current?.focus();
    if (match) area.current?.setSelectionRange(match.index, match.index + match[0].length);
  };

  useShortcuts({ r: () => begin('reply'), n: () => begin('note'), ';': canReach && !busy ? () => setPicking(true) : undefined });

  const naming = useNaming({
    members,
    userId,
    before: kind === 'note' ? text.slice(0, caret ?? 0) : null,
    onName: ({ userId: id, displayName }, from) => {
      const at = from + displayName.length + 1;
      type(`${text.slice(0, from)}${displayName} ${text.slice(caret ?? text.length)}`);
      write(place, 'note', { named: [...(box.note.named ?? []), id] });
      select.current = [at, at];
      area.current?.focus();
    },
  });
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (naming.onKey(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      onShow(null, true);
    } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      if (kind === 'note') mayNote && note();
      else if (mayReply) send(event.shiftKey ? 'solve' : 'wait');
      else if (gaps.length > 0) toGap();
      // A key has no look that says it does nothing.
      else if (reach === undefined && !canReach && !conversation.filteredReason && text.trim() !== '') setProblem('Not sent: who receives it is still being looked up. Press again in a moment.');
    }
  };

  const edit = ({ markdown, createdAt }: SupportProposal) => {
    const now = boxOf(place).reply;
    if (kind === 'reply' && now.proposal === createdAt && holds(now)) return area.current?.focus();
    // What was begun is not replaced. Images cannot go with a proposal, so it is then a reply of one's own.
    const all = [now.text, markdown].filter((part) => part.trim() !== '').join('\n\n');
    write(place, 'reply', { text: all, proposal: now.images.length > 0 ? null : createdAt });
    select.current = [all.length, all.length];
    wanted.current = conversation.id;
  };
  const recipients = <Recipients database={database} conversation={conversation} reach={reach} failed={reachFailed} onAddress={onAddress} />;
  const proposed = proposal ? (
    <Proposal
      proposal={proposal}
      name={name}
      recipients={kind === 'reply' ? null : recipients}
      acts={{ busy: busy || away || discard.isPending, canUse: canReach, onUse: () => send('wait', proposal.createdAt), onEdit: () => edit(proposal), onDiscard: () => discard.mutate() }}
    />
  ) : null;

  const switchTo = (to: DraftKind, words: string) => (
    <button
      type="button"
      aria-pressed={kind === to}
      onClick={() => begin(to)} className={cn('h-7 rounded-md px-2.5 text-[13px] font-medium text-muted-foreground hover:text-foreground', kind === to && 'bg-card text-foreground shadow-xs')}>
      {words}
      {kind !== to && holds(box[to]) ? <span className="font-normal"> (begun)</span> : null}
    </button>
  );

  return (
    <div
      data-testid="reply-box"
      data-kind={kind}
      className={cn('shrink-0 space-y-1.5 border-t px-4 py-2', kind === 'note' && 'border-t-2 border-dashed border-warning bg-warning/8')}
      onDragOver={(event) => event.dataTransfer.types.includes('Files') && event.preventDefault()}
      onDrop={(event) => {
        if (event.dataTransfer.files.length === 0) return;
        event.preventDefault();
        if (!noImages && !busy) add([...event.dataTransfer.files]);
      }}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <div role="group" aria-label="What to write" className="inline-flex h-8 items-center gap-0.5 rounded-lg bg-secondary p-0.5">
          {switchTo('reply', 'Write a reply')}
          {switchTo('note', 'Write a note')}
        </div>
        <div id={`${ids}-to`} className="min-w-0 flex-1 basis-56 break-words text-[13px] text-muted-foreground">
          {deleted ? (
            'This conversation was deleted, and nothing can be sent in it. What you have written is kept in this tab only: copy what you need.'
          ) : kind === 'note' ? (
            <span className="flex items-start gap-1.5">
              <StickyNoteIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-foreground" />
              <span>
                <strong className="font-semibold text-foreground">For the team only.</strong> <bdi>{name}</bdi> never sees it.
              </span>
            </span>
          ) : conversation.filteredReason ? (
            'This conversation is in Filtered. Bring it back to the inbox to reply.'
          ) : (
            recipients
          )}
        </div>
      </div>

      {basis && kind === 'reply' ? (
        <p className="flex flex-wrap items-center gap-x-2 text-[13px]">
          You are changing the proposed reply. Sending it takes its place.
          <button type="button" className="font-medium underline underline-offset-4" onClick={() => (write(place, 'reply', { proposal: null }), area.current?.focus())}>
            Keep both apart
          </button>
        </p>
      ) : null}

      <div className="relative">
        {naming.list}
        <textarea
          ref={area}
          key={kind}
          dir="auto"
          rows={text === '' ? 1 : 3}
          value={text}
          maxLength={SUPPORT_LIMITS.replyMax}
          // What is typed after the press would be neither in what leaves nor in what stays.
          readOnly={busy}
          disabled={kind === 'reply' && nobody && text === ''}
          aria-label={kind === 'note' ? 'Note for the team' : `Reply to ${name}`}
          aria-describedby={`${ids}-to`}
          {...naming.field}
          placeholder={kind === 'note' ? 'Type @ to name a colleague' : 'Markdown works: **bold**, lists, links, `code`'}
          className={cn(
            'field-sizing-content block max-h-[34dvh] min-h-9 w-full resize-none rounded-md border border-input bg-card px-3 py-1.5 text-sm leading-relaxed shadow-xs transition-colors',
            'placeholder:text-muted-foreground hover:border-muted-foreground/50 focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-60',
            kind === 'note' && 'border-dashed border-warning',
            (tall || text !== '') && 'min-h-16',
          )}
          onChange={(event) => {
            type(event.target.value);
            setCaret(event.target.selectionStart);
            naming.onType();
          }}
          onBlur={onLeave}
          onFocus={(event) => {
            setTall(true);
            // The first time, one goes on from the end of what was written before.
            if (caret === null && event.target.selectionEnd === 0) event.target.setSelectionRange(text.length, text.length);
          }}
          onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
          onKeyDown={onKeyDown}
          onPaste={(event) => {
            const files = [...event.clipboardData.files].filter(({ type: media }) => media.startsWith('image/'));
            // A copied table or page brings its picture along: the text is what was meant.
            if (files.length === 0 || noImages || busy || event.clipboardData.getData('text/plain') !== '') return;
            event.preventDefault();
            add(files);
          }}
        />
      </div>

      <AttachedFiles files={images} uploading={uploading} onRemove={busy ? null : (file) => (write(place, kind, { images: images.filter(({ id }) => id !== file.id) }), area.current?.focus())} />
      {unshown.length > 0 ? <p className="text-[13px]">This reply goes to the app alone, which shows images: PNG, JPEG or WebP. Remove {unshown.length === 1 ? 'the other file' : 'the other files'} to send it.</p> : null}

      {kind === 'reply' && gaps.length > 0 ? (
        <p data-testid="reply-gaps" className="flex flex-wrap items-center gap-x-2 text-[13px]">
          <span>
            Left to fill before you can send:{' '}
            {gaps.map((gap) => (
              <mark key={gap} className="mr-1 rounded-sm bg-warning/25 px-1 font-mono text-xs text-foreground outline outline-warning/60">{`{{${gap}}}`}</mark>
            ))}
          </span>
          <button type="button" className="font-medium underline underline-offset-4" onClick={toGap}>
            Go to it
          </button>
        </p>
      ) : null}
      <Problem>{problem}</Problem>
      {silent && attempt ? <Unanswered what={isKindOf(attempt)} onStop={() => stopAsking(place)} /> : null}
      {box.unsaved && !away && !deleted ? <p className="text-[13px] text-muted-foreground">Inlet could not be reached, so this text is kept in this tab only for now.</p> : null}

      <div className="flex flex-wrap items-center gap-2">
        <input ref={file} type="file" {...(anyFile ? {} : { accept: IMAGE_TYPES.join() })} multiple hidden onChange={(event) => (add([...(event.target.files ?? [])]), (event.target.value = ''))} />
        <Button variant="ghost" size="icon-sm" aria-label={anyFile ? 'Attach files' : 'Attach images'} title={noImages ? 'Files cannot go with a proposed reply' : anyFile ? 'Attach files, 10 MB in all' : 'Attach images, or paste one'} disabled={busy || noImages || (kind === 'reply' && !canReach) || images.length >= SUPPORT_LIMITS.imagesPerReply} onClick={() => file.current?.click()}>
          {anyFile ? <PaperclipIcon /> : <ImagePlusIcon />}
        </Button>
        {kind === 'reply' ? (
          <Button variant="ghost" size="sm" className="px-2" aria-label="Saved replies" title="Find a saved reply (;)" disabled={!canReach || busy} onClick={() => setPicking(true)}>
            <MessageSquareTextIcon />
            <span className="hidden @min-[30rem]/inbox:inline">Saved replies</span>
          </Button>
        ) : null}
        {kind === 'reply' && conversation.assignee === null && canReach ? (
          <span className="flex items-center gap-1.5">
            <Checkbox id={`${ids}-take`} checked={takes} onCheckedChange={(on) => setTakes(on === true)} />
            <Label htmlFor={`${ids}-take`} className="text-xs font-normal">
              Assign to me
            </Label>
          </span>
        ) : null}
        <div className="ms-auto flex gap-2">
          {kind === 'note' ? (
            <Button size="sm" disabled={!mayNote} title={`${MOD} Enter`} onClick={note}>
              <StickyNoteIcon />
              Note
            </Button>
          ) : (
            <>
              <Button size="sm" variant="outline" disabled={!mayReply} title={`${MOD} Shift Enter`} onClick={() => send('solve')}>
                Send and solve
              </Button>
              <Button size="sm" disabled={!mayReply} title={`${MOD} Enter`} onClick={() => send('wait')}>
                Send
              </Button>
            </>
          )}
        </div>
      </div>
      {slot && proposed ? createPortal(proposed, slot) : null}
      {picking ? (
        <SavedReplyPicker
          databaseId={database.id}
          defaultLanguage={database.defaultLanguage}
          language={conversation.language}
          values={{ name: requester.name, agent: shown.data?.shownName ?? 'Support', number: conversation.number, appVersion: conversation.appVersion }}
          onPick={insert}
          onClose={() => setPicking(false)}
          onClosed={() => area.current?.focus()}
        />
      ) : null}
    </div>
  );
}
