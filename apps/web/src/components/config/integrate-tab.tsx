import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { api, ApiError, configExportPath, type ConfigDatabase } from '@/lib/api';
import { CONFIG_CONSENT_NOTE, configSnippets } from '@/lib/config-snippets';
import { CodeBlock, RuntimeSnippets } from '@/components/code-block';
import { CopyField } from '@/components/copy-field';
import { dartDefaults, flutterConfigSnippet } from '@/lib/flutter-snippets';
import { godotConfigSnippet } from '@/lib/godot-snippets';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { pluralize } from '@/lib/format';
import { reachKey, sharePercent } from './history-tab';

/**
 * The Integrate group of a config database (Remote Config PRD 8.1, 5.1): what an application
 * needs, a snippet per runtime with the base URL, key and ID filled in (`lib/config-snippets.ts`,
 * written against `packages/sdk/README.md`), the active version's defaults as TypeScript
 * (RC-063), how values reach an app, the last 24 hours' fetches (RC-072) and the statement that
 * targeting is not access control.
 */
export function IntegrateTab({ database }: { database: ConfigDatabase }) {
  const credentials = useQuery({ queryKey: ['credentials', database.projectId], queryFn: () => api.listCredentials(database.projectId) });
  const publishable = (credentials.data ?? []).filter((credential) => credential.type === 'publishable' && !credential.revokedAt && credential.key);
  const target = {
    baseUrl: window.location.origin,
    publishableKey: publishable[0]?.key ?? 'ipk_your_publishable_client_key',
    databaseId: database.id,
  };
  const snippets = [...configSnippets(target), godotConfigSnippet(target), flutterConfigSnippet(target)];
  const defaults = useQuery({
    queryKey: ['config-export', database.id, database.activeVersion, 'ts'],
    queryFn: () => api.exportConfig(database.id, 'active', 'ts'),
    enabled: database.activeVersion !== null,
  });
  // FL-071: the same values as a Dart map, made here of the JSON the Godot download gives.
  const dart = useQuery({
    queryKey: ['config-export', database.id, database.activeVersion, 'dart'],
    queryFn: async () => dartDefaults(JSON.parse(await api.exportConfig(database.id, 'active', 'defaults')) as Record<string, unknown>),
    enabled: database.activeVersion !== null,
  });
  const reach = useQuery({ queryKey: reachKey(database.id), queryFn: () => api.getConfigReach(database.id), retry: false, staleTime: 60_000 });
  const last24 = reach.data?.summary.last24Hours;

  return (
    <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(20rem,26rem)_minmax(0,1fr)]">
      <div className="space-y-5 xl:sticky xl:top-19">
      <Card>
        <CardHeader>
          <CardTitle>What your app needs</CardTitle>
          <CardDescription>This config database ID and a publishable client key of the project. Both are safe to ship in an application.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <CopyField label="Config database ID" value={database.id} />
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
            <p className="text-sm text-muted-foreground" data-testid="integrate-keys-admin-only">
              Publishable keys are managed by a project Admin. Ask one for the key to put in your app.
            </p>
          ) : null}
          <p className="text-[13px] font-medium">Targeting is not access control. Anyone with your publishable key can ask for the values of any user.</p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>How values reach your app</CardTitle>
          <CardDescription>
            A running app fetches at each launch and every {pluralize(database.refreshIntervalMinutes, 'minute')} (the refresh interval), and applies what it
            fetched at its next launch, so a screen never changes under a user’s finger. A parameter marked live applies as soon as it is fetched, for a kill
            switch.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <p className="text-sm" data-testid="integrate-reach">
            {last24
              ? `${pluralize(last24.fetches, 'fetch', 'fetches')} in the last 24 hours${
                  last24.activeVersion === null
                    ? '; nothing is published.'
                    : last24.activeVersionShare === null
                      ? `; none on version ${last24.activeVersion}, the active version.`
                      : `, ${sharePercent(last24.activeVersionShare)} of them on version ${last24.activeVersion}, the active version.`
                }`
              : reach.error
                ? 'The fetches could not be read.'
                : 'Reading the fetches of the last 24 hours.'}
          </p>
          <p className="mt-1 text-[13px] text-muted-foreground">{reach.data?.notice ?? 'These are fetches, not devices.'}</p>
        </CardContent>
      </Card>
      </div>

      <div className="min-w-0 space-y-5">
      <Card>
        <CardHeader>
          <CardTitle>Read values with inlet-sdk</CardTitle>
          <CardDescription>
            {CONFIG_CONSENT_NOTE} The <code className="font-mono">inlet-sdk</code> README’s “Remote config” section has every option.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <RuntimeSnippets snippets={snippets} testIdPrefix="config-snippet-" />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Defaults for your code</CardTitle>
          <CardDescription>
            The active version’s defaults as a TypeScript object: save it as <code className="font-mono">inlet-config-defaults.ts</code> and pass it as{' '}
            <code className="font-mono">defaults</code>, so your app reads sensible values before its first fetch and offline. A Godot game takes the same
            values as a JSON file: save it in the project, and name it in the setting <code className="font-mono">config/defaults_file</code>. A Flutter
            application takes them as a Dart map: save it as <code className="font-mono">lib/inlet_config_defaults.dart</code>.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {database.activeVersion === null ? (
            <p className="text-sm text-muted-foreground">Nothing is published. Publish a version to get its defaults here.</p>
          ) : defaults.isLoading ? (
            <Skeleton className="h-32" />
          ) : defaults.error || defaults.data === undefined ? (
            <p className="text-sm text-destructive">{defaults.error instanceof ApiError ? defaults.error.message : 'The defaults could not be read.'}</p>
          ) : (
            <>
              <CodeBlock code={defaults.data} label="the defaults" testId="config-defaults-ts" />
              {dart.data !== undefined ? (
                <CodeBlock code={dart.data} label="the defaults in Dart" testId="config-defaults-dart" className="mt-3" />
              ) : dart.error ? (
                <p className="mt-3 text-sm text-destructive">{dart.error instanceof ApiError ? dart.error.message : 'The Dart defaults could not be read.'}</p>
              ) : null}
              <Button variant="outline" size="sm" className="mt-3" asChild>
                <a href={configExportPath(database.id, 'active', 'defaults')} download>
                  Download as JSON for Godot
                </a>
              </Button>
            </>
          )}
        </CardContent>
      </Card>
      </div>
    </div>
  );
}
