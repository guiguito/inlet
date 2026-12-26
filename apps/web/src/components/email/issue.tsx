import { useState } from 'react';
import { toast } from 'sonner';
import { newslettersApi, type Newsletter } from '@/lib/email-newsletters';
import { EmptyState } from '@/components/empty-state';
import { AskBeforeLeaving } from '@/components/unsaved';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { CampaignPage } from './campaign';
import { ActProblem } from './delivery-parts';
import { useTemplates } from './message-words';
import { Failed, Field, useAct, usePeople, usePlace, useRefresh, ViewHeader } from './parts';
import { people, useNewsletter, useSending } from './sending-parts';
import { CorrectionPage } from './web-page';

/** One issue (EM-470): written, sent and watched as a campaign is, for the readers of its newsletter, with a page on the web that can be corrected afterwards. */
export function IssuePage({ issueId }: { issueId: string }) {
  const { params } = usePlace();
  return params.get('on') === 'page' ? <Correcting issueId={issueId} /> : <CampaignPage campaignId={issueId} />;
}
function Correcting({ issueId }: { issueId: string }) {
  const sending = useSending(issueId);
  const newsletter = useNewsletter(sending.data?.issue?.newsletterId ?? null);
  // What cannot be read is said by the page of the issue. A later read that fails takes nothing off the page: somebody may be writing.
  if ((sending.error && !sending.data) || (newsletter.error && !newsletter.data)) return <CampaignPage campaignId={issueId} />;
  return newsletter.data ? <CorrectionPage issueId={issueId} newsletter={newsletter.data} /> : <Skeleton className="h-96" />;
}

/** Nothing is made until it is asked for (EM-405), and nothing is sent by making it. */
export function NewIssue() {
  const { params } = usePlace();
  const newsletter = useNewsletter(params.get('newsletter'));
  if (newsletter.isLoading) return <Skeleton className="h-96" />;
  if (newsletter.data) return <NewIssueForm newsletter={newsletter.data} />;
  return (
    <div className="space-y-5">
      <ViewHeader back="Newsletters" backTo={{ open: null, newsletter: null }} title="New issue" />
      {newsletter.error ? <Failed error={newsletter.error} retry={newsletter.refetch} /> : <EmptyState title="Open a newsletter to write an issue of it" />}
    </div>
  );
}

function NewIssueForm({ newsletter }: { newsletter: Newsletter }) {
  const { database, canEdit } = usePeople();
  const { go } = usePlace();
  const refresh = useRefresh();
  const templates = useTemplates();
  const [name, setName] = useState('');
  const [templateId, setTemplateId] = useState('');
  const create = useAct({
    mutationFn: () => newslettersApi.write(database.id, newsletter.id, { name: name.trim(), ...(templateId ? { templateId } : {}) }),
    onSuccess: (made) => {
      go({ open: made.id, newsletter: null }, { replace: true, settled: true });
      toast.success('A draft. Nothing is sent before you press Send.');
      void refresh();
    },
  });
  if (!canEdit) return <EmptyState title="A Creator or Admin writes issues" />;
  // Those made for newsletters first.
  const usable = (templates.data?.templates ?? []).filter(({ purpose }) => purpose !== 'transactional').toSorted((a, b) => Number(b.purpose === 'newsletter') - Number(a.purpose === 'newsletter'));
  return (
    <div className="space-y-5">
      <ViewHeader back={newsletter.name} backTo={{ open: newsletter.id, newsletter: null }} title="New issue" meta={<span className="numeric">For {people(newsletter.readers.subscribed)} now. You can narrow that on the next page.</span>} />
      <Card>
        <CardContent className="pt-5">
          <form
            className="max-w-3xl space-y-5"
            onSubmit={(event) => {
              event.preventDefault();
              if (name.trim()) create.mutate();
            }}
          >
            <Field label="Title" hint="On its page on the web, whose address is made of it. You write the subject of the message on the next page.">
              {(id, hint) => <Input id={id} required dir="auto" maxLength={200} autoComplete="off" aria-describedby={hint} value={name} onChange={(event) => setName(event.target.value)} />}
            </Field>
            <Field label="Begin with" className="max-w-md">
              {(id) => (
                <select id={id} className="select-native w-full" value={templateId} onChange={(event) => setTemplateId(event.target.value)}>
                  <option value="">A blank page</option>
                  {usable.map((one) => (
                    <option key={one.id} value={one.id}>
                      The words of {one.name}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            <ActProblem error={create.error} lost="No answer came. Look at the issues before you try again: the draft may be there." />
            <Button type="submit" disabled={create.isPending || name.trim() === ''}>
              Create the issue
            </Button>
            <AskBeforeLeaving when={name.trim() !== '' && !create.isPending && !create.isSuccess} lost="The issue is not created yet." />
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
