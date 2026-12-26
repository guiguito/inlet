import { useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { languageDirection, normalizeAddress } from '@inlet/shared/email';
import { ApiError } from '@/lib/api';
import { emailApi } from '@/lib/email';
import { emailSamples } from '@/lib/email-snippets';
import { messagesApi, type SendAsk } from '@/lib/email-messages';
import { toLocalInput } from '@/lib/format';
import { CodeBlock, RuntimeSnippets } from '@/components/code-block';
import { EmptyState } from '@/components/empty-state';
import { AskBeforeLeaving } from '@/components/unsaved';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { ActProblem, Note, useConnections } from './delivery-parts';
import { examplesOf, Preview, useSettled, ValueFields, valuesOf, type TypedValues } from './preview';
import { Failed, Field, peopleKey, useAct, useLists, usePeople, usePlace, useRefresh, ViewHeader } from './parts';
import { Tick } from './insert';
import { calledLanguage, useTemplates } from './message-words';

/** Sending one message by hand, and the code that sends one (EM-080). */

/** The published version of a template: its values and its languages, which are what a request is checked against. */
function usePublished(templateId: string | undefined, version: number | null | undefined) {
  const { database } = usePeople();
  return useQuery({ queryKey: peopleKey(database.id, 'version', templateId, version), queryFn: () => messagesApi.version(database.id, templateId!, version!), enabled: Boolean(templateId && version) });
}

export function SendMessage() {
  const { database, canEdit } = usePeople();
  const { to: place, go, params } = usePlace();
  const refresh = useRefresh();
  const templates = useTemplates();
  const connections = useConnections();
  const labels = useQuery({ queryKey: peopleKey(database.id, 'labels'), queryFn: () => messagesApi.labels(database.id) });
  const usable = (templates.data?.templates ?? []).filter((one) => one.purpose === 'transactional' && one.publishedVersion !== null);
  const [chosen, setChosen] = useState(params.get('template') ?? '');
  const template = usable.find((one) => one.id === chosen) ?? (usable.length === 1 ? usable[0] : undefined);
  const version = usePublished(template?.id, template?.publishedVersion);
  const [to, setTo] = useState('');
  const [name, setName] = useState('');
  const [typed, setTyped] = useState<Record<string, TypedValues>>({});
  const [language, setLanguage] = useState('');
  const [label, setLabel] = useState('');
  const [later, setLater] = useState('');
  const [critical, setCritical] = useState(false);
  const [tried, setTried] = useState(false);

  const expected = version.data?.values ?? [];
  const mine = (template && typed[template.id]) ?? {};
  const { values, problems } = valuesOf(expected, mine);
  // The preview begins with the examples; what is sent never does.
  const shown = valuesOf(expected.map((one) => ({ ...one, required: false })), { ...examplesOf(expected), ...Object.fromEntries(Object.entries(mine).filter(([, text]) => text !== '')) }).values;
  // Whom it is for decides its words and its language: a contact has a name and attributes, and somebody else has neither.
  const address = useSettled(normalizeAddress(to)?.address ?? null);
  const known = useQuery({
    queryKey: peopleKey(database.id, 'contact-at', address),
    queryFn: () => emailApi.findContact(database.id, address!).catch((error: unknown) => (error instanceof ApiError && error.code === 'not_found' ? null : Promise.reject(error as Error))),
    enabled: address !== null,
  });
  const reader = address === null || known.data === undefined ? 'sample' : known.data === null ? 'nobody' : 'contact';
  const ask = useMemo(
    () => (template ? { templateId: template.id, version: template.publishedVersion!, values: shown, ...(language ? { language } : {}), ...(reader === 'contact' ? { contactId: known.data!.id } : reader === 'nobody' ? { contact: { email: address! } } : {}) } : null),
    [template?.id, template?.publishedVersion, JSON.stringify(shown), language, reader, known.data?.id, address],
  );
  const labelled = [...new Set(label.split(',').map((one) => one.trim()).filter(Boolean))];
  const body: SendAsk | null = template
    ? { to: to.trim(), template: template.id, values, ...(name.trim() ? { name: name.trim() } : {}), ...(language ? { language } : {}), ...(labelled.length > 0 ? { labels: labelled } : {}), ...(later ? { sendAt: new Date(later).toISOString() } : {}), ...(critical ? { critical } : {}) }
    : null;
  // The same message has the same key: pressed again after an answer that was lost, it is not sent twice.
  const key = useRef({ body: '', key: '' });
  const send = useAct({
    mutationFn: () => {
      const text = JSON.stringify(body);
      if (key.current.body !== text) key.current = { body: text, key: crypto.randomUUID() };
      return messagesApi.send(database.id, body!, key.current.key);
    },
    onSuccess: ({ id }) => {
      go({ panel: 'log', open: id, template: null, range: null, from: null, until: null, test: null }, { settled: true });
      void refresh();
    },
  });
  if (!canEdit) return <EmptyState title="A Creator or Admin sends messages" />;
  if (templates.isLoading) return <Skeleton className="h-96" />;
  if (!templates.data) return <Failed error={templates.error} retry={templates.refetch} />;
  const testing = connections.data?.find((one) => one.streams.includes('transactional'))?.test === true;
  const wrong = to.trim() === '' || Object.keys(problems).length > 0;
  const started = to.trim() !== '' || Object.values(mine).some(Boolean);

  return (
    <div className="space-y-5" data-testid="send-page">
      <ViewHeader back="Transactional" title="Send a message" meta={<span>To one person, from a template your team published.</span>} />
      {usable.length === 0 ? (
        <EmptyState
          title="No transactional template is published"
          description="Write one, such as a receipt, publish it, then send it from here or from your code."
          action={
            <Button asChild>
              <Link to={place({ panel: 'templates', open: 'new-template' })}>New template</Link>
            </Button>
          }
        />
      ) : (
        <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-2">
          <form
            className="min-w-0 space-y-5"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              setTried(true);
              if (template && !wrong) send.mutate();
            }}
          >
            {testing ? (
              <Note tone="plain">
                <p>Transactional messages go to the test connection: this one will be accepted and reach nobody. Write to bounced@test.inlet or complained@test.inlet to see what those look like.</p>
              </Note>
            ) : null}
            <Card>
              <CardContent className="space-y-4 pt-5">
                <Field label="Template">
                  {(id) => (
                    <select id={id} className="select-native w-full" value={template?.id ?? ''} onChange={(event) => (setChosen(event.target.value), setLanguage(''))}>
                      <option value="">Choose one</option>
                      {usable.map((one) => (
                        <option key={one.id} value={one.id}>
                          {one.name} ({one.key}), version {one.publishedVersion}
                        </option>
                      ))}
                    </select>
                  )}
                </Field>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field label="To" hint={tried && to.trim() === '' ? <span className="text-destructive">Give an address.</span> : 'It need not be a contact.'}>
                    {(id, hint) => <Input id={id} type="email" autoComplete="off" aria-describedby={hint} aria-invalid={tried && to.trim() === ''} value={to} onChange={(event) => setTo(event.target.value)} />}
                  </Field>
                  <Field label="Their name (optional)" hint="Shown beside the address.">
                    {(id, hint) => <Input id={id} autoComplete="off" maxLength={200} aria-describedby={hint} value={name} onChange={(event) => setName(event.target.value)} />}
                  </Field>
                </div>
              </CardContent>
            </Card>
            {template ? (
              <Card>
                <CardHeader>
                  <CardTitle>Values</CardTitle>
                  <CardDescription>{version.data && expected.length === 0 ? 'This template expects none.' : 'The examples in grey are not sent: write the real ones.'}</CardDescription>
                </CardHeader>
                <CardContent>
                  {version.isLoading ? <Skeleton className="h-20" /> : version.error ? <Failed error={version.error} retry={version.refetch} /> : <ValueFields expected={expected} typed={mine} problems={tried ? problems : {}} onChange={(next) => setTyped({ ...typed, [template.id]: next })} />}
                </CardContent>
              </Card>
            ) : null}
            {template ? (
              <details className="rounded-lg border bg-card px-5 py-3 text-sm">
                <summary className="font-medium">Language, labels and time</summary>
                <div className="mt-4 space-y-4">
                  <Field label="Language" hint="Left alone: the contact’s, else the default one.">
                    {(id, hint) => (
                      <select id={id} className="select-native w-full" aria-describedby={hint} value={language} onChange={(event) => setLanguage(event.target.value)}>
                        <option value="">Theirs</option>
                        {Object.keys(version.data?.content ?? {}).map((code) => (
                          <option key={code} value={code} dir={languageDirection(code)}>
                            {calledLanguage(code)}
                          </option>
                        ))}
                      </select>
                    )}
                  </Field>
                  <Field label="Labels" hint="To find and count it by, separated by commas. Ten at most.">
                    {(id, hint) => (
                      <>
                        <Input id={id} list="known-labels" autoComplete="off" aria-describedby={hint} value={label} onChange={(event) => setLabel(event.target.value)} />
                        <datalist id="known-labels">
                          {(labels.data ?? []).map((one) => (
                            <option key={one.label} value={one.label} />
                          ))}
                        </datalist>
                      </>
                    )}
                  </Field>
                  <Field label="Leaves on (optional)" hint={`At most 30 days ahead, in your own time: ${Intl.DateTimeFormat().resolvedOptions().timeZone.replaceAll('_', ' ')}. Left empty, it leaves now.`}>
                    {(id, hint) => <Input id={id} type="datetime-local" className="w-auto" aria-describedby={hint} min={toLocalInput(new Date().toISOString())} value={later} onChange={(event) => setLater(event.target.value)} />}
                  </Field>
                  <Tick label="It is critical, such as a security alert" checked={critical} onChange={setCritical} explains="It reaches somebody who complained or whom your team suppressed, and may arrive twice after an outage. Marketing sent this way breaks the law in many countries." />
                </div>
              </details>
            ) : null}
            {tried && Object.keys(problems).length > 0 ? (
              <p role="alert" className="text-[13px] text-destructive">
                {Object.values(problems).join(' ')}
              </p>
            ) : null}
            <ActProblem error={send.error} />
            <Button type="submit" disabled={!template || send.isPending || version.isLoading}>
              {send.isPending ? 'Sending' : later ? 'Schedule the message' : to.trim() ? `Send to ${to.trim()}` : 'Send the message'}
            </Button>
            <AskBeforeLeaving when={started && !send.isPending} lost="The message is not sent, and what you typed is lost." />
          </form>
          {ask ? (
            <Card className="xl:sticky xl:top-[4.25rem]">
              <CardHeader>
                <CardTitle>What they receive</CardTitle>
                <CardDescription data-testid="shown-for">
                  {reader === 'sample' ? 'Filled in for Ada Lovelace, a sample contact, until you give an address.' : reader === 'nobody' ? 'The address is of no contact, so a name or an attribute is empty.' : 'Filled in with the fields of this contact.'} The examples stand where you have typed no value yet.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <Preview ask={ask} start="phone" />
              </CardContent>
            </Card>
          ) : null}
        </div>
      )}
    </div>
  );
}

// --- Code -----------------------------------------------------------------------------

export function Samples() {
  const { database } = usePeople();
  const { to } = usePlace();
  const templates = useTemplates();
  const lists = useLists();
  const usable = (templates.data?.templates ?? []).filter((one) => one.purpose === 'transactional' && one.publishedVersion !== null);
  const [chosen, setChosen] = useState('');
  const template = usable.find((one) => one.id === chosen) ?? usable[0];
  const version = usePublished(template?.id, template?.publishedVersion);
  if (templates.isLoading || lists.isLoading || version.isLoading) return <Skeleton className="h-96" />;
  const samples = emailSamples({
    origin: window.location.origin,
    databaseId: database.id,
    // A template made from a message has no example: the name of the value stands for it.
    template: template ? { key: template.key, values: valuesOf(version.data?.values ?? [], Object.fromEntries(Object.entries(examplesOf(version.data?.values ?? [])).map(([key, example]) => [key, example || key]))).values } : null,
    list: lists.data?.[0]?.key ?? null,
  });
  const link = 'font-medium underline underline-offset-4';
  return (
    <div className="space-y-5" data-testid="samples-page">
      <ViewHeader back="Transactional" title="Code samples" meta={<span>Ready to run: the addresses and the IDs are those of this email database.</span>} />
      <Note tone="plain">
        <p>
          Each needs a <strong>secret key</strong> of the project, in <code className="font-mono text-[12.5px]">INLET_SECRET_KEY</code>:{' '}
          <Link className={link} to={`/projects/${database.projectId}?tab=keys`}>
            create one here
          </Link>
          . Keep it on your server, never in an app or a page. Give it to your terminal once, in place of the dots:
        </p>
        <CodeBlock code="export INLET_SECRET_KEY='…'" label="the line for your key" />
        <p data-testid="key-sending">
          {database.keySending ? (
            <>
              <strong>Key sending is on</strong>, so this key can also write to many people at once, when it repeats their exact number.
            </>
          ) : (
            <>
              <strong>Key sending is off, and everything on this page works.</strong> The key writes to one person at a time. What it cannot do is cause mail to many: send a campaign, ask a whole batch to confirm, or publish the message that asks. It is answered{' '}
              <code className="font-mono text-[12.5px]">key_sending_disabled</code> with the page where a person can do it.
            </>
          )}{' '}
          <Link className={link} to={to({ tab: 'settings', panel: 'keys', open: null })}>
            What a key can do
          </Link>
        </p>
      </Note>
      {usable.length > 1 ? (
        <Field label="Template" className="max-w-md">
          {(id) => (
            <select id={id} className="select-native w-full" value={template?.id} onChange={(event) => setChosen(event.target.value)}>
              {usable.map((one) => (
                <option key={one.id} value={one.id}>
                  {one.name}
                </option>
              ))}
            </select>
          )}
        </Field>
      ) : null}
      {samples.map((sample, index) => (
        <Card key={sample.what}>
          <CardHeader>
            <CardTitle>{sample.what}</CardTitle>
            <CardDescription>{sample.note}</CardDescription>
          </CardHeader>
          <CardContent>
            <RuntimeSnippets key={template?.id} snippets={sample.snippets} testIdPrefix={['message-', 'contact-', 'event-'][index]!} />
          </CardContent>
        </Card>
      ))}
      <LabelsInUse />
    </div>
  );
}

/** EM-080. */
function LabelsInUse() {
  const { database } = usePeople();
  const { to } = usePlace();
  const labels = useQuery({ queryKey: peopleKey(database.id, 'labels'), queryFn: () => messagesApi.labels(database.id) });
  return (
    <Card data-testid="labels">
      <CardHeader>
        <CardTitle>Labels in use</CardTitle>
        <CardDescription>Give the same word to the same kind of message, and it has a report of its own. Up to ten a message.</CardDescription>
      </CardHeader>
      <CardContent>
        {!labels.data ? (
          labels.error ? <Failed error={labels.error} retry={labels.refetch} /> : <Skeleton className="h-8" />
        ) : labels.data.length === 0 ? (
          <p className="text-sm text-muted-foreground">None yet.</p>
        ) : (
          <ul className="flex flex-wrap gap-x-5 gap-y-1.5 text-sm">
            {labels.data.map(({ label, messages }) => (
              <li key={label} className="min-w-0 break-words">
                <Link className="font-medium underline-offset-4 hover:underline" to={to({ open: `label:${label}` })}>
                  {label}
                </Link>{' '}
                <span className="numeric text-muted-foreground">{messages.toLocaleString()}</span>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
