import { useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router';
import { toast } from 'sonner';
import { api, type SupportDatabase } from '@/lib/api';
import { editsOf, errorText, Field, useAct, useDirty, useEdits, type Unsaved } from '@/components/email/parts';
import { Problem } from '@/components/page-parts';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { useChannel } from './channel-parts';
import { useSupportUpdate } from './parts';
import { ReplyMarkdown } from './reply-markdown';
import { languageWords, TextsByLanguage } from './texts-by-language';

/** What goes with a reply by email: signatures (SU-083), the delay (SU-065) and the acknowledgement (SU-061). Of Settings, Replies. */

const SIGNATURE_MAX = 1_000;
const ACKNOWLEDGEMENT_MAX = 2_000;
const DELAY_MAX = 1_440;

type Of = { database: SupportDatabase; isAdmin: boolean; unsaved: Unsaved };

/** Beside what is typed, what a person reads. */
function Preview({ markdown, label }: { markdown: string; label: string }) {
  return markdown.trim() === '' ? null : (
    <div className="space-y-1.5">
      <p className="text-[13px] text-muted-foreground">{label}</p>
      <div className="rounded-md border bg-background p-3">
        <ReplyMarkdown markdown={markdown} />
      </div>
    </div>
  );
}

function Unlinked({ database, children }: { database: SupportDatabase; children: string }) {
  const channel = useChannel(database.id);
  return channel.data && !channel.data.linked ? (
    <p className="text-sm">
      Nothing is linked to email yet, so {children}.{' '}
      <Link className="font-medium underline underline-offset-4" to="?tab=channels&panel=email">
        Open Channels, Email
      </Link>
    </p>
  ) : null;
}

export function OwnSignature({ database, stored, unsaved }: { database: SupportDatabase; stored: string; unsaved: Unsaved }) {
  const queryClient = useQueryClient();
  const { draft, edit, sending, reset } = useEdits({ signature: stored });
  const signature = draft.signature.trim();
  useDirty(unsaved, 'signature', signature !== stored);
  const save = useAct({
    mutationFn: () => api.setSupportSignature(database.id, signature || null),
    onMutate: sending,
    onSuccess: (saved) => {
      queryClient.setQueryData(['support-shown-name', database.id], saved);
      reset();
      toast.success(saved.signature === null ? 'Your signature is removed.' : 'Your signature is saved.');
    },
  });
  return (
    <Card data-testid="own-signature">
      <CardHeader>
        <CardTitle>Your signature</CardTitle>
        <CardDescription>Under the replies you send by email. People who read them in your app do not see it.</CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate();
          }}
        >
          <Unlinked database={database}>it is not used</Unlinked>
          {database.commonSignature ? <p className="text-sm">The common signature stands in its place.</p> : null}
          <Field label="Your signature" hint="Bold, italic and links are written as in Markdown. Replies you have sent keep the one they had.">
            {(id, hint) => <Textarea id={id} rows={3} value={draft.signature} maxLength={SIGNATURE_MAX} aria-describedby={hint} onChange={(event) => edit({ signature: event.target.value })} />}
          </Field>
          <Preview markdown={draft.signature} label="As people read it" />
          <Problem>{save.error ? errorText(save.error) : null}</Problem>
          <Button type="submit" aria-label="Save your signature" disabled={save.isPending || signature === stored}>
            Save
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

export function CommonSignature({ database, isAdmin, unsaved }: Of) {
  const stored = database.commonSignature ?? '';
  const { draft, edit, reset } = useEdits({ signature: stored });
  const save = useSupportUpdate(database, (patch) => (patch.commonSignature === null ? 'The common signature is removed, and each member’s own is used.' : 'The common signature is saved.'), reset);
  const signature = draft.signature.trim();
  useDirty(unsaved, 'common', signature !== stored);
  return (
    <Card data-testid="common-signature">
      <CardHeader>
        <CardTitle>Common signature</CardTitle>
        <CardDescription>One for the whole team, under every reply by email, in place of the members’ own. Leave it empty for each to use theirs.</CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate({ commonSignature: signature || null });
          }}
        >
          <Unlinked database={database}>it is not used</Unlinked>
          <Field label="Common signature">{(id) => <Textarea id={id} rows={3} value={draft.signature} maxLength={SIGNATURE_MAX} disabled={!isAdmin} onChange={(event) => edit({ signature: event.target.value })} />}</Field>
          <Preview markdown={draft.signature} label="As people read it" />
          <Problem>{save.problem}</Problem>
          <Button type="submit" aria-label="Save the common signature" disabled={!isAdmin || save.isPending || signature === stored}>
            Save
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

export function Delay({ database, isAdmin, unsaved }: Of) {
  const { draft, edit, reset } = useEdits({ text: String(database.emailDelayMinutes) });
  const save = useSupportUpdate(database, 'The delay is saved.', reset);
  const isChanged = draft.text.trim() !== '' && Number(draft.text) !== database.emailDelayMinutes;
  useDirty(unsaved, 'delay', isChanged);
  return (
    <Card data-testid="email-delay">
      <CardHeader>
        <CardTitle>When a reply is emailed</CardTitle>
        <CardDescription>To somebody who uses your app, a reply is emailed when they have not read it there after this time, if their address is known. To somebody who wrote by email, it leaves at once.</CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate({ emailDelayMinutes: Number(draft.text) });
          }}
        >
          <Unlinked database={database}>no reply is emailed</Unlinked>
          <Field label="Minutes before a reply is emailed" hint={`0 to ${DELAY_MAX.toLocaleString()}, a day. A reply that waits already keeps the time it had.`} className="max-w-md">
            {(id, hint) => <Input id={id} type="number" inputMode="numeric" min={0} max={DELAY_MAX} step={1} className="w-32" value={draft.text} disabled={!isAdmin} aria-describedby={hint} onChange={(event) => edit({ text: event.target.value })} />}
          </Field>
          <Problem>{save.problem}</Problem>
          <Button type="submit" aria-label="Save the delay" disabled={!isAdmin || save.isPending || !isChanged}>
            Save
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

export function Acknowledgement({ database, isAdmin, unsaved }: Of) {
  const queryClient = useQueryClient();
  const { defaultLanguage } = database;
  const on = useEdits({ acknowledges: database.acknowledges });
  /** Language by language, undefined for one that is removed. That of the default language is always there to write. */
  const stored: Record<string, string | undefined> = { [defaultLanguage]: '', ...database.acknowledgements };
  const written = useEdits(stored);
  const texts = Object.fromEntries(Object.entries(written.draft).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const changed = editsOf(written.draft, stored);
  const { acknowledges } = on.draft;
  const isChanged = acknowledges !== database.acknowledges || Object.keys(changed).length > 0;
  useDirty(unsaved, 'acknowledgement', isChanged);
  const save = useAct({
    // The API takes the texts whole: the languages left alone here are taken as they are by now.
    mutationFn: async () => {
      const now = await api.getSupportDatabase(database.id);
      const all = Object.entries({ ...now.acknowledgements, ...changed }).filter((entry): entry is [string, string] => (entry[1] ?? '').trim() !== '');
      return api.updateSupportDatabase(database.id, { ...(acknowledges === database.acknowledges ? {} : { acknowledges }), ...(Object.keys(changed).length > 0 ? { acknowledgements: Object.fromEntries(all) } : {}) });
    },
    onMutate: () => (on.sending(), written.sending()),
    onSuccess: async (saved) => {
      queryClient.setQueryData(['support-database', database.id], saved);
      on.reset();
      written.reset();
      toast.success(saved.acknowledges ? 'The acknowledgement is saved.' : 'Saved. No acknowledgement is sent.');
      await queryClient.invalidateQueries({ queryKey: ['support-databases', database.projectId] });
    },
  });
  const lacks = acknowledges && (texts[defaultLanguage] ?? '').trim() === '';
  // An empty text of another language is one that was begun: it is written, or removed.
  const begun = Object.keys(texts).filter((code) => code !== defaultLanguage && texts[code]!.trim() === '');
  return (
    <Card data-testid="acknowledgement">
      <CardHeader>
        <CardTitle>Acknowledgement</CardTitle>
        <CardDescription>
          A short message that Inlet sends by itself to whoever begins a conversation by email, once a day at most for an address. Only to a sender that is verified, and never to an automatic message or to one in Filtered, so that a forged sender receives nothing and two robots do not talk.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate();
          }}
        >
          <div className="flex items-center gap-3">
            <Switch id="acknowledges" checked={acknowledges} disabled={!isAdmin} onCheckedChange={(next) => on.edit({ acknowledges: next })} />
            <Label htmlFor="acknowledges">Send an acknowledgement</Label>
          </div>
          {acknowledges ? <Unlinked database={database}>none is sent</Unlinked> : null}
          {acknowledges || Object.keys(database.acknowledgements).length > 0 || Object.keys(changed).length > 0 ? (
            <>
              <TextsByLanguage texts={texts} max={ACKNOWLEDGEMENT_MAX} rows={3} editable={isAdmin} kept={defaultLanguage} onChange={(code, text) => written.edit({ [code]: text })} />
              <p className="text-[13px] text-muted-foreground">Written as in Markdown. Whoever writes in a language that has no text is sent the one in {languageWords(defaultLanguage)}.</p>
            </>
          ) : null}
          {lacks ? <p className="text-[13px]">Write it in {languageWords(defaultLanguage)}, the default language, to switch it on.</p> : null}
          {isAdmin && begun.length > 0 ? <p className="text-[13px]">Write the text in {new Intl.ListFormat('en').format(begun.map(languageWords))}, or remove it.</p> : null}
          <Problem>{save.error ? errorText(save.error, 'The change did not complete. Try again.') : null}</Problem>
          <Button type="submit" aria-label="Save the acknowledgement" disabled={!isAdmin || save.isPending || !isChanged || lacks || begun.length > 0}>
            Save
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}
