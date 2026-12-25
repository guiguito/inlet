import { useEffect, useId, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { PlusIcon, TrashIcon } from 'lucide-react';
import { toast } from 'sonner';
import type { Role } from '@inlet/shared';
import { SUPPORT_LIMITS, fillSavedReply, savedReplyGaps } from '@inlet/shared/support-core';
import { api, type SupportDatabase, type SupportSavedReply, type SupportSavedReplyInput, type SupportTag } from '@/lib/api';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Choice, Field, ViewHeader, editsOf, errorText, useAct, useEdits, usePlace } from '@/components/email/parts';
import { Problem } from '@/components/page-parts';
import { AskBeforeLeaving } from '@/components/unsaved';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroup } from '@/components/ui/radio-group';
import { Textarea } from '@/components/ui/textarea';
import { languageName } from '@/lib/format';
import { ReplyMarkdown } from './reply-markdown';
import { TagDot, canEdit } from './parts';

/** SU-086: the four values, and what each is. */
const VALUES = [
  { value: '{{name}}', is: 'the person’s name' },
  { value: '{{agent}}', is: 'the name you answer under' },
  { value: '{{number}}', is: 'the number of the conversation' },
  { value: '{{appVersion}}', is: 'the version of the app they use' },
];
const wording = (code: string) => languageName(code) ?? code;

/** One saved reply: its text in each language, beside what a person would read (SU-086). A Viewer reads it. */
export function SavedReplyEditor({ database, role, reply, tags, agent }: { database: SupportDatabase; role: Role | undefined; reply: SupportSavedReply | null; tags: SupportTag[]; agent: string }) {
  const { go } = usePlace();
  const queryClient = useQueryClient();
  const stored: SupportSavedReplyInput = reply ?? { name: '', shortcut: '', tagIds: [], texts: { [database.defaultLanguage]: '' } };
  // The list may be minutes old: what a colleague wrote since is shown wherever nothing was typed here.
  useEffect(() => void queryClient.invalidateQueries({ queryKey: ['support-saved-replies', database.id] }), []);
  const fields = useEdits<Omit<SupportSavedReplyInput, 'texts'>>({ name: stored.name, shortcut: stored.shortcut, tagIds: stored.tagIds });
  /** Language by language, undefined for one that is removed. */
  const written = useEdits<Record<string, string | undefined>>(stored.texts);
  const texts = Object.fromEntries(Object.entries(written.draft).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const draft = { ...fields.draft, texts };
  const [language, setLanguage] = useState('');
  const [shown, setShown] = useState(() => Object.keys(stored.texts)[0]!);
  const [known, setKnown] = useState(true);
  const [deleting, setDeleting] = useState(false);
  const ids = useId();
  const editable = canEdit(role);
  const { edit } = fields;
  /** Only what changed is sent, so that a colleague's change to the rest stays. */
  const changedTexts = editsOf(written.draft, stored.texts);
  // Tags have no order: one that was ticked and unticked again is no change.
  const inOrder = (tagIds: string[]) => tagIds.toSorted().join();
  const tagIds = inOrder(fields.draft.tagIds) === inOrder(stored.tagIds) ? stored.tagIds : fields.draft.tagIds;
  const change = { ...editsOf<Omit<SupportSavedReplyInput, 'texts'>>({ ...fields.draft, tagIds }, stored), ...(Object.keys(changedTexts).length > 0 ? { texts } : {}) };
  /** The API replaces `texts` whole, so the languages left alone here are taken as they are by now. */
  const update = async (id: string) => {
    const now = change.texts && (await api.listSupportSavedReplies(database.id)).find((one) => one.id === id);
    return api.updateSupportSavedReply(database.id, id, now ? { ...change, texts: JSON.parse(JSON.stringify({ ...now.texts, ...changedTexts })) } : change);
  };
  const dirty = Object.keys(change).length > 0;

  const leave = async () => {
    await queryClient.invalidateQueries({ queryKey: ['support-saved-replies', database.id] });
    go({ open: null }, { settled: true });
  };
  const save = useAct({
    mutationFn: () => (reply ? update(reply.id) : api.createSupportSavedReply(database.id, draft)),
    onSuccess: async () => {
      toast.success(`${draft.name.trim()} is saved.`);
      await leave();
    },
  });
  const remove = useAct({
    mutationFn: () => api.deleteSupportSavedReply(database.id, reply!.id),
    onSuccess: async () => {
      toast.success(`${reply!.name} is deleted.`);
      await leave();
    },
  });

  const codes = Object.keys(draft.texts);
  const adds = languageName(language) !== null && !codes.some((code) => code.toLowerCase() === language.trim().toLowerCase());
  const text = draft.texts[shown] ?? '';
  const filled = fillSavedReply(text, known ? { name: 'Ana', agent, number: 1042, appVersion: '1.4.2' } : { name: null, agent, number: 1042, appVersion: null });
  const done = savedReplyGaps(text).filter((value) => !filled.gaps.includes(value));
  const list = (values: string[]) => new Intl.ListFormat('en').format(values);

  return (
    <div className="space-y-5">
      <AskBeforeLeaving when={dirty && editable} lost="What you wrote in this saved reply is not saved." />
      <ViewHeader
        back="Replies"
        title={reply?.name ?? 'New saved reply'}
        actions={
          reply && editable ? (
            <Button variant="destructive-outline" size="sm" onClick={() => setDeleting(true)}>
              <TrashIcon />
              Delete
            </Button>
          ) : null
        }
      />
      <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_19rem] 2xl:grid-cols-[minmax(0,1fr)_26rem]">
        <form
          className="min-w-0 space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate();
          }}
        >
          <Card>
            <CardContent className="space-y-4 pt-5">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <Field label="Name">{(id) => <Input id={id} value={draft.name} required maxLength={SUPPORT_LIMITS.savedReplyNameMax} disabled={!editable} onChange={(event) => edit({ name: event.target.value })} />}</Field>
                <Field label="Shortcut" hint="One word that finds it, such as refund.">
                  {(id, hint) => (
                    <Input id={id} value={draft.shortcut} required maxLength={SUPPORT_LIMITS.shortcutMax} spellCheck={false} autoCapitalize="none" className="font-mono text-[13px]" disabled={!editable} aria-describedby={hint} onChange={(event) => edit({ shortcut: event.target.value.replace(/\s/g, '') })} />
                  )}
                </Field>
              </div>
              {tags.length > 0 ? (
                <fieldset className="space-y-2">
                  <legend className="text-sm font-medium">Tags it puts on the conversation</legend>
                  <div className="flex flex-wrap gap-x-5 gap-y-2.5">
                    {tags.map((tag) => (
                      <div key={tag.id} className="flex items-center gap-2">
                        <Checkbox
                          id={`${ids}-${tag.id}`}
                          checked={draft.tagIds.includes(tag.id)}
                          disabled={!editable}
                          onCheckedChange={(on) => edit({ tagIds: on ? [...draft.tagIds, tag.id] : draft.tagIds.filter((id) => id !== tag.id) })}
                        />
                        <Label htmlFor={`${ids}-${tag.id}`} className="flex items-center gap-1.5 font-normal">
                          <TagDot color={tag.color} />
                          {tag.name}
                        </Label>
                      </div>
                    ))}
                  </div>
                </fieldset>
              ) : null}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Text</CardTitle>
              <CardDescription>Bold, italic, lists, quotes, links and code are written as in Markdown.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {codes.map((code) => (
                <div key={code} className="space-y-1.5">
                  <Field label={`Text in ${wording(code)}`}>
                    {(id) => (
                      <Textarea id={id} rows={6} value={draft.texts[code]} maxLength={SUPPORT_LIMITS.replyMax} lang={code} disabled={!editable} onFocus={() => setShown(code)} onChange={(event) => (setShown(code), written.edit({ [code]: event.target.value }))} />
                    )}
                  </Field>
                  {editable && codes.length > 1 ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="-ml-2 text-muted-foreground"
                      onClick={() => {
                        written.edit({ [code]: undefined });
                        setShown(codes.find((one) => one !== code)!);
                      }}
                      type="button"
                    >
                      <TrashIcon />
                      Remove {wording(code)}
                    </Button>
                  ) : null}
                </div>
              ))}
              {editable ? (
                <Field label="Another language" hint={languageName(language) ?? 'A language code, such as fr or pt-BR.'}>
                  {(id, hint) => (
                    <div className="flex max-w-sm gap-2">
                      <Input id={id} value={language} maxLength={35} spellCheck={false} autoCapitalize="none" aria-describedby={hint} onChange={(event) => setLanguage(event.target.value)} />
                      <Button
                        type="button"
                        variant="outline"
                        disabled={!adds}
                        onClick={() => {
                          const code = Intl.getCanonicalLocales(language.trim())[0]!;
                          written.edit({ [code]: '' });
                          setShown(code);
                          setLanguage('');
                        }}
                      >
                        <PlusIcon />
                        Add the language
                      </Button>
                    </div>
                  )}
                </Field>
              ) : null}
            </CardContent>
          </Card>
          {editable ? (
            <>
              <Problem>{save.error ? errorText(save.error) : null}</Problem>
              <Button type="submit" disabled={save.isPending || !dirty || draft.name.trim() === '' || draft.shortcut === '' || Object.values(draft.texts).some((one) => one.trim() === '')}>
                {reply ? 'Save' : 'Create the saved reply'}
              </Button>
            </>
          ) : null}
        </form>

        <div className="space-y-4 xl:sticky xl:top-19">
          <Card>
            <CardHeader>
              <CardTitle>Preview in {wording(shown)}</CardTitle>
              <CardDescription>What stands in the reply once it is inserted, before you read it and send it.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <RadioGroup aria-label="For a person" className="gap-2.5" value={known ? 'known' : 'unknown'} onValueChange={(value) => setKnown(value === 'known')}>
                <Choice value="known" label="Who gave their name" explains="Ana, who uses version 1.4.2." />
                <Choice value="unknown" label="Who gave nothing" explains="Neither a name nor a version is known." />
              </RadioGroup>
              <div data-testid="saved-reply-preview" className="min-h-20 rounded-md border bg-background p-4">
                {text.trim() === '' ? <p className="text-sm text-muted-foreground">Nothing is written yet.</p> : <ReplyMarkdown markdown={filled.text} />}
              </div>
              {done.length > 0 ? <p className="text-[13px] text-muted-foreground">Filled in: {list(done)}.</p> : null}
              {filled.gaps.length > 0 ? (
                <p className="text-[13px]" data-testid="saved-reply-gaps">
                  <strong className="font-medium">Left to fill: {list(filled.gaps)}.</strong> The reply cannot be sent until its author has written something there. A fallback avoids it.
                </p>
              ) : null}
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>Values</CardTitle>
              <CardDescription>
                Inlet fills these in. For what may be missing, write what to say instead: <code className="font-mono text-foreground">{'{{name | "there"}}'}</code>
              </CardDescription>
            </CardHeader>
            <CardContent>
              <dl className="space-y-1.5 text-[13px]">
                {VALUES.map(({ value, is }) => (
                  <div key={value} className="flex flex-wrap gap-x-2">
                    <dt className="font-mono">{value}</dt>
                    <dd className="text-muted-foreground">{is}</dd>
                  </div>
                ))}
              </dl>
            </CardContent>
          </Card>
        </div>
      </div>
      <ConfirmDialog
        open={deleting}
        onOpenChange={(open) => (remove.reset(), setDeleting(open))}
        title={`Delete ${reply?.name ?? ''}?`}
        pending={remove.isPending}
        onConfirm={() => remove.mutate()}
        description={<p>This deletes its text in every language, for the whole team. Replies already sent stay as they are.</p>}
      >
        <Problem>{remove.error ? errorText(remove.error) : null}</Problem>
      </ConfirmDialog>
    </div>
  );
}
