import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ImagePlusIcon, MessageSquareTextIcon, StickyNoteIcon } from 'lucide-react';
import { toast } from 'sonner';
import { SUPPORT_LIMITS, savedReplyGaps } from '@inlet/shared/support-core';
import { api, ApiError, type Member, type SupportDatabase, type SupportSavedReply } from '@/lib/api';
import { inboxApi, type SupportConversation, type SupportEntry, type SupportProposal, type SupportThen } from '@/lib/support-inbox';
import { errorText, useAct } from '@/components/email/parts';
import { Problem } from '@/components/page-parts';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { cn } from '@/lib/utils';
import { boxOf, holds, resume, sent, settle, turnTo, useBox, write, type DraftKind, type Place } from './drafts';
import { mentioned, useNaming } from './mentions';
import { personName, useRefreshInbox } from './parts';
import { Proposal } from './proposal';
import { AttachedImages, IMAGE_TYPES, useUploads } from './reply-images';
import { SavedReplyPicker } from './saved-reply-picker';
import { MOD, useShortcuts } from './shortcuts';
import { catchUp, editConversation, isNewTo } from './use-conversation';

/** SU-065, in this release: a proven user ID, or the device it was written from. */
export const isReachable = ({ userIdVerified, deviceId }: SupportConversation['requester']) => userIdVerified || deviceId !== null;

export type Left = { entry: SupportEntry; conversationId: string; name: string };

/**
 * Where a reply and a note are written (SU-081 to SU-086, SU-152). Which of the two it is, and who will read it, is said
 * before anything is written. They are two boxes and not two buttons on one text: a press on the wrong one must not
 * tell a person what was meant for a colleague.
 */
export function ReplyBox({
  database,
  conversation,
  asked,
  members,
  userId,
  lastSeen,
  onSeen,
  onLeft,
  onShow,
  wanted,
  onTyping,
  slot,
}: {
  database: SupportDatabase;
  conversation: SupportConversation;
  /** What the page was opened with: the ID or the number the cache knows it by. */
  asked: string;
  members: Member[];
  userId: string;
  /** The `position` up to which the timeline was under their eyes. */
  lastSeen: RefObject<number>;
  onSeen: (position: number) => void;
  /** A reply has been taken, and leaves in ten seconds. */
  onLeft: (left: Left) => void;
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
  /** SU-014: replying to a conversation nobody has takes it, unless they say otherwise. */
  const [takes, setTakes] = useState(true);
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => void (here.current = false);
  }, []);
  const proposal = conversation.proposal;
  /** The proposal this text began from, while it is still the one that waits. */
  const basis = box.reply.proposal !== null && box.reply.proposal === proposal?.createdAt ? proposal : null;
  const canReach = isReachable(requester) && !conversation.filteredReason;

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

  /** It is in the timeline at once, and what the server held of the draft is gone (SU-085). */
  const written = async (entry: SupportEntry, tookProposal: boolean) => {
    let unseen: string | undefined;
    await editConversation(queryClient, database.id, asked, (held) => {
      // A note is taken whatever was written meanwhile, which is then still to be read.
      unseen = held.entries.find((one) => one.position > lastSeen.current && one.position < entry.position && isNewTo(userId, one))?.id;
      return { ...held, entries: [...held.entries.filter(({ id }) => id !== entry.id), entry], draft: null, proposal: tookProposal ? null : held.proposal };
    });
    if (!unseen) onSeen(entry.position);
    onTyping(false);
    if (here.current) onShow(unseen ?? entry.id, true);
    void refresh();
  };
  /** SU-082: the text stays, and everything since is on the page before one can send again. */
  const refused = async (error: unknown) => {
    if (!here.current) {
      toast.error(`Your ${kind} to ${name} was not sent. Its text is kept in the conversation.`);
      return;
    }
    if (!(error instanceof ApiError) || error.code !== 'conversation_changed') {
      setProblem(errorText(error, 'It was not sent. Check your connection and try again. Your text is kept.'));
      return;
    }
    const from = lastSeen.current;
    setProblem(`Not sent, and your text is kept. ${error.message}`);
    const held = await catchUp(queryClient, database.id, asked, from).catch(() => undefined);
    const since = held?.id === conversation.id ? held.entries.filter((entry) => entry.position > from && entry.kind !== 'activity') : [];
    if (since.length > 0) setProblem(`Not sent: ${since.length === 1 ? 'something was' : `${since.length} entries were`} written since you last looked. Your text is kept. Read ${since.length === 1 ? 'it' : 'them'} above, then send again or change it.`);
    onShow(since[0]?.id ?? null, false);
  };

  const send = useAct({
    mutationFn: async ({ then, whole }: { then: SupportThen; whole?: string }) => {
      setProblem(null);
      await settle(place);
      const reply = boxOf(place).reply;
      const body = { then, lastSeen: lastSeen.current, assign: takes };
      try {
        const from = whole ?? basis?.createdAt;
        const entry = from
          ? await inboxApi.sendProposal(database.id, conversation.id, { ...body, createdAt: from, ...(whole ? {} : { markdown: reply.text }) })
          : await inboxApi.reply(database.id, conversation.id, { ...body, markdown: reply.text, attachmentIds: reply.images.map(({ id }) => id) });
        // One that was used as it is leaves alone what was being written.
        if (!whole) sent(place, 'reply');
        resume(place);
        onLeft({ entry, conversationId: conversation.id, name });
        await written(entry, Boolean(from));
      } catch (error) {
        resume(place);
        await refused(error);
      }
    },
  });
  const note = useAct({
    mutationFn: async () => {
      setProblem(null);
      await settle(place);
      const { text: markdown, images: attached } = boxOf(place).note;
      try {
        const entry = await inboxApi.note(database.id, conversation.id, { markdown, attachmentIds: attached.map(({ id }) => id), mentions: mentioned(markdown, members).map((member) => member.userId) });
        sent(place, 'note');
        resume(place);
        await written(entry, false);
      } catch (error) {
        resume(place);
        await refused(error);
      }
    },
  });
  const discard = useAct({
    mutationFn: () => inboxApi.discardProposal(database.id, conversation.id),
    onSuccess: async () => {
      onShow(null, true);
      await refresh();
    },
    onError: (error) => (toast.error(errorText(error)), void refresh()),
  });

  const { uploading, add } = useUploads(place, kind, setProblem);
  const gaps = savedReplyGaps(box.reply.text);
  const busy = send.isPending || note.isPending;
  const mayReply = canReach && !busy && uploading === 0 && box.reply.text.trim() !== '' && gaps.length === 0;
  const mayNote = !busy && uploading === 0 && box.note.text.trim() !== '';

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

  useShortcuts({ r: () => begin('reply'), n: () => begin('note'), ';': canReach ? () => setPicking(true) : undefined });

  const naming = useNaming({
    members,
    userId,
    before: kind === 'note' ? text.slice(0, caret ?? 0) : null,
    onName: (name, from) => {
      const at = from + name.length + 1;
      type(`${text.slice(0, from)}${name} ${text.slice(caret ?? text.length)}`);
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
      if (kind === 'note') mayNote && note.mutate();
      else if (mayReply) send.mutate({ then: event.shiftKey ? 'solve' : 'wait' });
      else if (gaps.length > 0) toGap();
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
  const proposed = proposal ? (
    <Proposal
      proposal={proposal}
      name={name}
      acts={{ busy: busy || discard.isPending, canUse: canReach, onUse: () => send.mutate({ then: 'wait', whole: proposal.createdAt }), onEdit: () => edit(proposal), onDiscard: () => discard.mutate() }}
    />
  ) : null;

  const switchTo = (to: DraftKind, words: string) => (
    <button type="button" aria-pressed={kind === to} onClick={() => begin(to)} className={cn('h-7 rounded-md px-2.5 text-[13px] font-medium text-muted-foreground hover:text-foreground', kind === to && 'bg-card text-foreground shadow-xs')}>
      {words}
      {kind !== to && holds(box[to]) ? <span className="font-normal"> (begun)</span> : null}
    </button>
  );

  return (
    <div
      data-testid="reply-box"
      data-kind={kind}
      className={cn('shrink-0 space-y-2 border-t px-4 pb-3 pt-2.5', kind === 'note' && 'border-t-2 border-dashed border-warning bg-warning/8')}
      onDragOver={(event) => event.dataTransfer.types.includes('Files') && event.preventDefault()}
      onDrop={(event) => {
        if (event.dataTransfer.files.length === 0) return;
        event.preventDefault();
        if (!noImages) add([...event.dataTransfer.files]);
      }}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <div role="group" aria-label="What to write" className="inline-flex h-8 items-center gap-0.5 rounded-lg bg-secondary p-0.5">
          {switchTo('reply', 'Write a reply')}
          {switchTo('note', 'Write a note')}
        </div>
        <p id={`${ids}-to`} className="min-w-0 flex-1 basis-56 break-words text-[13px] text-muted-foreground" dir="auto">
          {kind === 'note' ? (
            <span className="flex items-start gap-1.5">
              <StickyNoteIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-foreground" />
              <span>
                <strong className="font-semibold text-foreground">For the team only.</strong> {name} never sees it.
              </span>
            </span>
          ) : conversation.filteredReason ? (
            'This conversation is in Filtered. Bring it back to the inbox to reply.'
          ) : canReach ? (
            <>
              To <strong className="font-semibold text-foreground">{name}</strong>, in the app. They will see this when they next open the app.
            </>
          ) : (
            <>
              <strong className="font-semibold text-foreground">Nobody would receive a reply.</strong> {name} has neither a verified user ID nor a device that can read the answer.
            </>
          )}
        </p>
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
          rows={2}
          value={text}
          maxLength={SUPPORT_LIMITS.replyMax}
          // What is typed after the press would be neither in what leaves nor in what stays.
          readOnly={busy}
          disabled={kind === 'reply' && !canReach && text === ''}
          aria-label={kind === 'note' ? 'Note for the team' : `Reply to ${name}`}
          aria-describedby={`${ids}-to`}
          {...naming.field}
          placeholder={kind === 'note' ? 'Type @ to name a colleague' : 'Markdown works: **bold**, lists, links, `code`'}
          className={cn(
            'field-sizing-content block max-h-[34dvh] min-h-16 w-full resize-none rounded-md border border-input bg-card px-3 py-2 text-sm leading-relaxed shadow-xs transition-colors',
            'placeholder:text-muted-foreground hover:border-muted-foreground/50 focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-60',
            kind === 'note' && 'border-dashed border-warning',
          )}
          onChange={(event) => {
            type(event.target.value);
            setCaret(event.target.selectionStart);
            naming.onType();
          }}
          onFocus={(event) => {
            // The first time, one goes on from the end of what was written before.
            if (caret === null && event.target.selectionEnd === 0) event.target.setSelectionRange(text.length, text.length);
          }}
          onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
          onKeyDown={onKeyDown}
          onPaste={(event) => {
            const files = [...event.clipboardData.files].filter(({ type: media }) => media.startsWith('image/'));
            // A copied table or page brings its picture along: the text is what was meant.
            if (files.length === 0 || noImages || event.clipboardData.getData('text/plain') !== '') return;
            event.preventDefault();
            add(files);
          }}
        />
      </div>

      <AttachedImages images={images} uploading={uploading} onRemove={(image) => (write(place, kind, { images: images.filter(({ id }) => id !== image.id) }), area.current?.focus())} />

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
      {box.unsaved ? <p className="text-[13px] text-muted-foreground">Inlet could not be reached, so this text is kept in this tab only for now.</p> : null}

      <div className="flex flex-wrap items-center gap-2">
        <input ref={file} type="file" accept={IMAGE_TYPES.join()} multiple hidden onChange={(event) => (add([...(event.target.files ?? [])]), (event.target.value = ''))} />
        <Button variant="ghost" size="icon-sm" aria-label="Attach images" title={noImages ? 'Images cannot go with a proposed reply' : 'Attach images, or paste one'} disabled={noImages || (kind === 'reply' && !canReach) || images.length >= SUPPORT_LIMITS.imagesPerReply} onClick={() => file.current?.click()}>
          <ImagePlusIcon />
        </Button>
        {kind === 'reply' ? (
          <Button variant="ghost" size="sm" className="px-2" title="Find a saved reply (;)" disabled={!canReach} onClick={() => setPicking(true)}>
            <MessageSquareTextIcon />
            Saved replies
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
            <Button size="sm" disabled={!mayNote} title={`${MOD} Enter`} onClick={() => note.mutate()}>
              <StickyNoteIcon />
              Note
            </Button>
          ) : (
            <>
              <Button size="sm" variant="outline" disabled={!mayReply} title={`${MOD} Shift Enter`} onClick={() => send.mutate({ then: 'solve' })}>
                Send and solve
              </Button>
              <Button size="sm" disabled={!mayReply} title={`${MOD} Enter`} onClick={() => send.mutate({ then: 'wait' })}>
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
