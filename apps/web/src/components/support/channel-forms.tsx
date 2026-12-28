import { useId, useRef, useState } from 'react';
import { Link } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ClipboardListIcon, PlusIcon, TrashIcon } from 'lucide-react';
import { toast } from 'sonner';
import { listQuestions, type ChoiceQuestion } from '@inlet/shared';
import { api, ApiError, type SupportDatabase } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { channelApi, type SupportRule } from '@/lib/support-channel';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { EmptyState } from '@/components/empty-state';
import { ActProblem, Note, State } from '@/components/email/delivery-parts';
import { Choice, Failed, Field, focusNext, useAct } from '@/components/email/parts';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { RadioGroup } from '@/components/ui/radio-group';
import { Skeleton } from '@/components/ui/skeleton';
import { names, useChannel } from './channel-parts';
import type { SupportPanelProps } from './parts';

/** Channels, Forms (SU-071): the submissions that open a conversation by themselves. */

const rulesKey = (databaseId: string) => ['support-rules', databaseId];
const said = (label: string) => `“${label}”`;
const either = (labels: string[]) => new Intl.ListFormat('en', { type: 'disjunction' }).format(labels);

export default function ChannelForms({ database, role, userId }: SupportPanelProps) {
  const queryClient = useQueryClient();
  const rules = useQuery({ queryKey: rulesKey(database.id), queryFn: () => channelApi.rules(database.id), refetchInterval: 60_000 });
  const channel = useChannel(database.id);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<SupportRule | null>(null);
  const add = useRef<HTMLButtonElement>(null);
  const isAdmin = role === 'admin';
  const look = () => queryClient.invalidateQueries({ queryKey: rulesKey(database.id) });
  const remove = useAct({
    mutationFn: (rule: SupportRule) => channelApi.deleteRule(database.id, rule.id),
    onSuccess: async () => {
      setRemoving(null);
      toast.success('The rule is removed.');
      // As it closes, the dialog gives the focus back to the button of this rule: the list is read first, and that button is gone.
      await look();
      focusNext(add);
    },
    // Removed elsewhere, or without an answer: the list says what is there.
    onError: look,
  });
  if (!rules.data) return rules.error ? <Failed error={rules.error} retry={rules.refetch} /> : <Skeleton className="h-64" />;
  return (
    <div className="space-y-5">
      {channel.data && (!channel.data.linked || channel.data.linked.testConnection) ? (
        <Note
          tone="plain"
          action={
            <Button variant="outline" size="sm" asChild>
              <Link to="?tab=channels&panel=email">Open Email</Link>
            </Button>
          }
        >
          <p data-testid="forms-reach">Whoever fills in a form is answered by email alone. {channel.data.linked ? 'Replies leave through the test connection, which delivers nothing' : 'No email database is linked'}, so your team can read these conversations and nobody can receive an answer.</p>
        </Note>
      ) : null}
      <Card>
        <CardHeader className="flex-row flex-wrap items-start justify-between gap-3">
          <div className="space-y-1.5">
            <CardTitle>Submissions that open a conversation</CardTitle>
            <CardDescription>
              For a contact form, or for an answer that needs one: a conversation then begins with what the person wrote, and with the address they gave. It concerns the submissions that come after the rule. A submission opens one at most, whatever the rules. The others can be opened by hand, from their page.
            </CardDescription>
          </div>
          {isAdmin ? (
            <Button ref={add} size="sm" variant={rules.data.length === 0 ? 'default' : 'outline'} onClick={() => setAdding(true)}>
              <PlusIcon />
              Add a rule
            </Button>
          ) : null}
        </CardHeader>
        {rules.data.length === 0 ? (
          <CardContent>
            <EmptyState icon={<ClipboardListIcon />} title="No submission opens a conversation by itself" className="py-10" {...(isAdmin ? {} : { description: 'An Admin of this support database and of the feedback database makes them.' })} />
          </CardContent>
        ) : (
          <>
            <ul className="divide-y border-t text-sm">
              {rules.data.map((rule) => (
                <li key={rule.id} data-testid="rule-row" className="flex items-start justify-between gap-4 px-5 py-3.5">
                  <div className="min-w-0 space-y-1">
                    <p className="break-words font-medium">{rule.feedbackDatabase.name === null ? 'A feedback database you cannot open' : <Link className="underline-offset-4 hover:underline" to={`/databases/${rule.feedbackDatabase.id}`}>{rule.feedbackDatabase.name}</Link>}</p>
                    <p className="max-w-[84ch] break-words">{conditionOf(rule)}</p>
                    <Fault rule={rule} />
                    <p className="text-[13px] text-muted-foreground">Submissions since {formatDateTime(rule.createdAt)}</p>
                  </div>
                  {isAdmin ? (
                    <Button variant="ghost" size="icon-sm" aria-label={`Remove the rule on ${rule.feedbackDatabase.name ?? 'a feedback database you cannot open'}: ${conditionOf(rule)}`} onClick={() => setRemoving(rule)}>
                      <TrashIcon />
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
            {isAdmin ? null : <p className="border-t px-5 py-3.5 text-[13px] text-muted-foreground">An Admin of this support database and of the feedback database makes them.</p>}
          </>
        )}
      </Card>
      {adding ? <RuleDialog database={database} userId={userId} onClose={() => setAdding(false)} onAdded={() => focusNext(add)} look={look} /> : null}
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={() => remove.isBusy() || (remove.reset(), setRemoving(null))}
        title="Remove this rule?"
        confirmLabel="Remove"
        pendingLabel="Removing"
        pending={remove.isPending}
        onConfirm={() => removing && remove.mutate(removing)}
        description={
          <>
            <p className="break-words">
              {removing?.feedbackDatabase.name ? `${removing.feedbackDatabase.name}. ` : ''}
              {removing ? conditionOf(removing) : ''}
            </p>
            <p>New submissions no longer open a conversation by it. The conversations it opened stay.</p>
          </>
        }
      >
        <ActProblem error={remove.error} lost="No answer came, so it may be removed already. The list behind shows what is." />
      </ConfirmDialog>
    </div>
  );
}

/** What the reader may not know, or what is gone, has no label. */
function conditionOf({ feedbackDatabase, question, options }: SupportRule): string {
  if (!question) return 'Every submission opens a conversation.';
  const known = (options ?? []).flatMap(({ label }) => (label === null ? [] : [said(label)]));
  if (question.label !== null) return `Submissions open one when ${said(question.label)} is answered ${known.length > 0 ? either(known) : 'in a way that the form no longer offers'}.`;
  return feedbackDatabase.name === null ? 'Submissions open one for some answers to a question.' : 'Submissions opened one for some answers to a question.';
}

function Fault({ rule: { problem, options } }: { rule: SupportRule }) {
  if (problem === null) return null;
  if (problem === 'some_options_gone') {
    const gone = (options ?? []).filter(({ label }) => label === null).length;
    // Who cannot read the form has no labels at all, and no count to be told.
    const all = gone === options?.length;
    return <State tone="warn">{all ? 'Some of its answers are' : `${gone} of its answers ${gone === 1 ? 'is' : 'are'}`} not in the published form any more, and no longer {all || gone > 1 ? 'count' : 'counts'}.</State>;
  }
  return <State tone="bad">It opens nothing: the published form {problem === 'question_gone' ? 'no longer has its question' : 'has none of its answers any more'}. Remove it, and add one for the form as it is.</State>;
}

// --- A new one -----------------------------------------------------------------------------------

function RuleDialog({ database, userId, onClose, onAdded, look }: { database: SupportDatabase; userId: string; onClose: () => void; onAdded: () => void; look: () => Promise<unknown> }) {
  const all = useQuery({ queryKey: ['databases', database.projectId], queryFn: () => api.listDatabases(database.projectId) });
  const [picked, setPicked] = useState<string | null>(null);
  const feedback = all.data?.find(({ id }) => id === picked) ?? all.data?.[0];
  const members = useQuery({ queryKey: ['members', 'database', feedback?.id], queryFn: () => api.listDatabaseMembers(feedback!.id), enabled: feedback !== undefined });
  const versions = useQuery({ queryKey: ['versions', feedback?.id], queryFn: () => api.listVersions(feedback!.id), enabled: feedback !== undefined });
  const [some, setSome] = useState(false);
  const [question, setQuestion] = useState<string | null>(null);
  const [chosen, setChosen] = useState<string[]>([]);
  const ids = useId();
  const form = versions.data?.find(({ active }) => active)?.definition;
  const asked = form ? listQuestions(form) : [];
  const choices = asked.filter((one): one is ChoiceQuestion => one.type === 'choice');
  const choice = choices.find(({ id }) => id === question) ?? choices[0];
  const only = some && choice !== undefined;
  const optionIds = (choice?.options ?? []).map(({ id }) => id).filter((id) => chosen.includes(id));
  const admins = (members.data ?? []).filter(({ effectiveRole }) => effectiveRole === 'admin');
  const isAdmin = admins.some((admin) => admin.userId === userId);
  const add = useAct({
    mutationFn: () => channelApi.addRule(database.id, { feedbackDatabaseId: feedback!.id, ...(only ? { questionId: choice.id, optionIds } : {}) }),
    onSuccess: async () => {
      await look();
      onClose();
      onAdded();
      toast.success('The rule is added. It concerns the submissions from now on.');
    },
    onError: (error) => (error instanceof ApiError ? undefined : look()),
  });
  const hidden = all.error instanceof ApiError && (all.error.status === 403 || all.error.status === 404);
  const failed = [all, members, versions].find(({ error, data }) => error && !data);
  const ready = feedback !== undefined && members.data !== undefined && versions.data !== undefined;
  return (
    <Dialog open onOpenChange={(open) => !open && !add.isBusy() && onClose()}>
      <DialogContent>
        <form
          className="space-y-5"
          onSubmit={(event) => {
            event.preventDefault();
            add.mutate();
          }}
        >
          <DialogHeader>
            <DialogTitle>Add a rule</DialogTitle>
            <DialogDescription>Submissions that come from now on open a conversation in {database.name}.</DialogDescription>
          </DialogHeader>
          {hidden ? (
            <p className="text-sm">You are not a member of the project, so you cannot see its feedback databases. Ask an Admin of the project to add the rule, on this page.</p>
          ) : failed ? (
            <Failed error={failed.error} retry={failed.refetch} />
          ) : all.data?.length === 0 ? (
            <p className="text-sm">
              This project has no feedback database yet.{' '}
              <Link className="font-medium underline underline-offset-4" to={`/projects/${database.projectId}`}>
                Open the project
              </Link>{' '}
              to make a form.
            </p>
          ) : !all.data ? (
            <Skeleton className="h-40" />
          ) : (
            <>
              <Field label="Feedback database">
                {(id) => (
                  <select id={id} className="select-native w-full" value={feedback!.id} disabled={add.isPending} onChange={(event) => (add.reset(), setPicked(event.target.value), setQuestion(null), setChosen([]), setSome(false))}>
                    {all.data.map((one) => (
                      <option key={one.id} value={one.id}>
                        {one.name}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
              {!ready ? (
                <Skeleton className="h-32" />
              ) : !isAdmin ? (
                <p className="text-sm">
                  It takes an Admin of both databases, and you are not one of {feedback.name}. Ask {names(admins.map(({ displayName }) => displayName))}.
                </p>
              ) : (
                <>
                  <RadioGroup aria-label="Which submissions" className="gap-3.5" value={only ? 'some' : 'all'} onValueChange={(value) => setSome(value === 'some')}>
                    <Choice value="all" label="Every submission" explains="For a contact form: each one asks for an answer." />
                    <Choice value="some" label="Only some answers" explains={!form ? `${feedback.name} has no published form, so there is no question to choose yet.` : choice ? 'Those that answer a question with one of the options you tick.' : 'Its published form has no choice question.'} disabled={choice === undefined} />
                  </RadioGroup>
                  {only ? (
                    <div className="space-y-4 rounded-md border p-4">
                      <Field label="Question">
                        {(id) => (
                          <select id={id} className="select-native w-full" value={choice.id} onChange={(event) => (add.reset(), setQuestion(event.target.value), setChosen([]))}>
                            {choices.map((one) => (
                              <option key={one.id} value={one.id}>
                                {one.label}
                              </option>
                            ))}
                          </select>
                        )}
                      </Field>
                      <fieldset className="space-y-2.5">
                        <legend className="mb-2 text-sm font-medium">Answers that open a conversation</legend>
                        {choice.options.map((option) => (
                          <div key={option.id} className="flex items-start gap-2">
                            <Checkbox id={`${ids}-${option.id}`} className="mt-0.5" checked={chosen.includes(option.id)} onCheckedChange={(on) => setChosen(on === true ? [...chosen, option.id] : chosen.filter((id) => id !== option.id))} />
                            <Label htmlFor={`${ids}-${option.id}`} className="min-w-0 break-words font-normal leading-snug">
                              {option.emoji ? `${option.emoji} ` : ''}
                              {option.label}
                            </Label>
                          </div>
                        ))}
                      </fieldset>
                    </div>
                  ) : null}
                  {form && !asked.some(({ type }) => type === 'email') ? <Note>{feedback.name} asks for no email address, so nobody who fills it in can receive an answer. Add an email question to its form.</Note> : null}
                </>
              )}
            </>
          )}
          <ActProblem error={add.error} lost="No answer came, so it may be there already. Look at the list behind before you add it again." />
          <DialogFooter>
            <Button type="button" variant="outline" disabled={add.isPending} onClick={onClose}>
              {isAdmin ? 'Cancel' : 'Close'}
            </Button>
            {ready && isAdmin ? (
              <Button type="submit" disabled={add.isPending || (only && optionIds.length === 0)}>
                {add.isPending ? 'Adding' : 'Add the rule'}
              </Button>
            ) : null}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
