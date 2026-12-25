import { useState } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { api, ApiError, type SupportDatabase } from '@/lib/api';
import { supportSnippets, userTokenRoute } from '@/lib/support-snippets';
import { CodeBlock, RuntimeSnippets } from '@/components/code-block';
import { CopyField } from '@/components/copy-field';
import { Choice } from '@/components/email/parts';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { RadioGroup } from '@/components/ui/radio-group';
import type { SupportPanelProps } from './parts';

/** Channels, In your app (journey 5.1, 8.1): one question, then what to paste for that answer. */
export default function ChannelsPanel({ database }: SupportPanelProps) {
  const credentials = useQuery({ queryKey: ['credentials', database.projectId], queryFn: () => api.listCredentials(database.projectId), retry: false });
  const publishable = (credentials.data ?? []).filter((credential) => credential.type === 'publishable' && !credential.revokedAt && credential.key);
  const [signIn, setSignIn] = useState(database.userTokensRequired);
  const baseUrl = window.location.origin;

  return (
    <div className="space-y-4">
      <h2 className="text-lg font-semibold leading-tight tracking-tight">In your app</h2>
      <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(20rem,26rem)_minmax(0,1fr)]">
        <div className="space-y-5 xl:sticky xl:top-19">
          <Card>
            <CardHeader>
              <CardTitle>Do your users sign in?</CardTitle>
              <CardDescription>It decides who can read an answer. The code to paste follows your choice.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <RadioGroup aria-label="Do your users sign in?" className="gap-3.5" value={signIn ? 'yes' : 'no'} onValueChange={(value) => setSignIn(value === 'yes')}>
                <Choice value="yes" label="Yes" explains="Your backend says who is signed in, with a user token. People find their conversations on every device, and your team knows who they are." />
                <Choice value="no" label="No" explains="A secret kept on the device stands for the person, who reads the answers on that device alone." />
              </RadioGroup>
              <TokenAdvice database={database} signIn={signIn} />
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>What your app needs</CardTitle>
              <CardDescription>This support database ID and a publishable client key of the project. Both are safe to ship in an application.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <CopyField label="Support database ID" value={database.id} />
              {publishable.length > 0 ? (
                publishable.map((credential) => <CopyField key={credential.id} label={`Publishable client key (${credential.label})`} value={credential.key!} />)
              ) : credentials.data ? (
                <div className="space-y-2 rounded-md border border-dashed p-4 text-sm text-muted-foreground">
                  <p>This project has no publishable client key yet.</p>
                  <Button variant="outline" size="sm" asChild>
                    <Link to={`/projects/${database.projectId}?tab=keys`}>Create one in API keys</Link>
                  </Button>
                </div>
              ) : credentials.error instanceof ApiError && (credentials.error.status === 403 || credentials.error.status === 404) ? (
                // Listing credentials is a project Admin's (Foundations FR-085); the snippets keep a placeholder key.
                <p className="text-sm text-muted-foreground">Publishable keys are managed by a project Admin. Ask one for the key to put in your app.</p>
              ) : credentials.error ? (
                <p className="text-sm text-destructive">The keys could not be read. Try reloading the page.</p>
              ) : null}
            </CardContent>
          </Card>
        </div>

        <div className="min-w-0 space-y-5">
          {signIn ? (
            <Card>
              <CardHeader>
                <CardTitle>1. Add a route to your backend</CardTitle>
                <CardDescription>
                  Your app asks it for a user token, and it asks Inlet, with a secret server key that never leaves it. Give a token only for the person who is signed in: whoever holds it can read their conversations. The secret key is created in{' '}
                  {credentials.data ? (
                    <Link className="font-medium text-foreground underline underline-offset-4" to={`/projects/${database.projectId}?tab=keys`}>
                      the project’s API keys
                    </Link>
                  ) : (
                    'the project’s API keys, by an Admin of the project'
                  )}
                  .
                </CardDescription>
              </CardHeader>
              <CardContent>
                <RuntimeSnippets snippets={userTokenRoute({ baseUrl, projectId: database.projectId })} testIdPrefix="user-token-route-" />
              </CardContent>
            </Card>
          ) : null}
          <Card>
            <CardHeader>
              <CardTitle>{signIn ? '2. Put support in your app' : 'Put support in your app'}</CardTitle>
              <CardDescription>
                With <code className="font-mono">inlet-sdk</code> 0.6.0 or later. It draws nothing: you show the conversations with your own components. The “Customer support” section of its README has every option, and
                examples with React and Vue.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <CodeBlock code="npm install inlet-sdk" label="the command" />
              <RuntimeSnippets snippets={supportSnippets({ baseUrl, publishableKey: publishable[0]?.key ?? 'ipk_your_publishable_client_key', databaseId: database.id, signIn })} testIdPrefix="support-snippet-" />
              <p className="max-w-[72ch] text-[13px] text-muted-foreground">Write a first message from your app: it shows in the Inbox within seconds.</p>
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}

/** SU-034: whom to require a token of, and what goes wrong otherwise. */
function TokenAdvice({ database, signIn }: { database: SupportDatabase; signIn: boolean }) {
  const settings = (
    <Link className="font-medium text-foreground underline underline-offset-4" to="?tab=settings&panel=general">
      Settings, General
    </Link>
  );
  if (signIn && database.userTokensRequired) return <p className="text-[13px] text-muted-foreground">User tokens are required here: whoever has none is refused.</p>;
  if (signIn)
    return (
      <p className="text-[13px] text-muted-foreground">
        Once every version of your app sends a user token, require one in {settings}. Otherwise somebody who writes from one device before signing in cannot read the answer on another.
      </p>
    );
  if (database.userTokensRequired)
    return (
      <p className="rounded-md border border-warning/50 bg-warning/8 p-3 text-[13px]">This support database refuses whoever has no user token, so this code would not work. Change it in {settings}.</p>
    );
  return null;
}
