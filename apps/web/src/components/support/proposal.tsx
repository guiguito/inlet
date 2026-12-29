import type { ReactNode } from 'react';
import { BotIcon } from 'lucide-react';
import type { SupportProposal } from '@/lib/support-inbox';
import { Button } from '@/components/ui/button';
import { formatDateTime } from '@/lib/format';
import { ReplyMarkdown } from './reply-markdown';

/** SU-152: a reply somebody else prepared, a key most often. Nothing has left: a member sends it, changes it first, or throws it away. */
export function Proposal({ proposal, name, recipients = null, acts }: { proposal: SupportProposal; name: string; /** Who receives it, where the box does not say so. */ recipients?: ReactNode; /** Left out for whoever may only read. */ acts?: { busy: boolean; canUse: boolean; onUse: () => void; onEdit: () => void; onDiscard: () => void } }) {
  const { author, createdAt, reason, stale, markdown } = proposal;
  return (
    <section aria-label="Proposed reply" data-still="proposal" className="mt-4 space-y-3 rounded-lg border border-foreground/40 bg-card p-3.5">
      <div className="space-y-1 text-[13px]">
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <BotIcon aria-hidden="true" className="size-4 shrink-0" />
          <strong className="font-semibold">Proposed reply, not sent</strong>
          <span className="text-muted-foreground">
            by {author.kind === 'key' ? 'the key ' : ''}
            {author.name ?? 'somebody who left'}, <span className="numeric">{formatDateTime(createdAt)}</span>
          </span>
        </p>
        {reason ? (
          <p className="break-words text-muted-foreground" dir="auto">
            For the team: {reason}
          </p>
        ) : null}
        {stale ? (
          <p className="rounded-md border border-warning/60 bg-warning/10 px-2.5 py-1.5">
            <strong className="font-medium">{name} has written since this was prepared.</strong> Read their last message before you use it.
          </p>
        ) : null}
      </div>
      <div className="border-s-2 border-foreground/25 ps-3">
        <ReplyMarkdown markdown={markdown} />
      </div>
      {acts && recipients ? <div className="break-words text-[13px] text-muted-foreground">{recipients}</div> : null}
      {acts ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" disabled={acts.busy || !acts.canUse} onClick={acts.onUse}>
            Use
          </Button>
          <Button size="sm" variant="outline" disabled={acts.busy} onClick={acts.onEdit}>
            Edit
          </Button>
          <Button size="sm" variant="outline" disabled={acts.busy} onClick={acts.onDiscard}>
            Discard
          </Button>
          <span className="text-xs text-muted-foreground">Use sends it as it is, under your name.</span>
        </div>
      ) : null}
    </section>
  );
}
