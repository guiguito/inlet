import { Navigate, Route, Routes, useLocation } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { api, ApiError, type CurrentUser } from '@/lib/api';
import { isSameMember, returnPath } from '@/lib/session';
import { Logo } from '@/components/logo';
import { SignInPage } from '@/pages/sign-in';
import { ProjectsPage } from '@/pages/projects';
import { ProjectPage } from '@/pages/project';
import { DatabasePage } from '@/pages/database';
import { CrashDatabasePage } from '@/pages/crash-database';
import { CrashGroupPage } from '@/pages/crash-group';
import { AnalyticsDatabasePage } from '@/pages/analytics-database';
import { ConfigDatabasePage } from '@/pages/config-database';
import { EmailDatabasePage } from '@/pages/email-database';
import { SupportDatabasePage } from '@/pages/support-database';
import { SubmissionPage } from '@/pages/submission';
import { BuilderPage } from '@/pages/builder';
import { InvitationPage } from '@/pages/invitation';
import { NotFoundPage } from '@/pages/not-found';
import { RendererPage } from '@/renderer/renderer-page';
import { HostedFormPage } from '@/hosted/hosted-page';

/**
 * FR-004: nothing in the management interface renders before the session is known.
 *
 * The reference renderer is the one route outside the session, because it stands in
 * for a client application and authenticates with a project key instead.
 */
export function App() {
  return (
    <Routes>
      <Route path="/sign-in" element={<SignInGate />} />
      <Route path="/render/:databaseId" element={<RendererPage />} />
      {/* FR-130: the shared address. Outside the session, like the renderer, and
          outside the management shell, because it belongs to the operator's brand. */}
      <Route path="/f/:slug" element={<HostedFormPage />} />
      {/* Journey 7.4: reachable without an account, since for most invitees this is
          the first Inlet page they see. */}
      <Route path="/invitations/:token" element={<InvitationPage />} />
      <Route path="/*" element={<AuthenticatedRoutes />} />
    </Routes>
  );
}

function useSession() {
  return useQuery<CurrentUser | null>({
    queryKey: ['session'],
    queryFn: async ({ signal }) => {
      try {
        const user = await api.me(signal);
        // Somebody else, from another tab: the page is being replaced, and is not drawn for them meanwhile.
        return isSameMember(user) ? user : await new Promise<never>(() => {});
      } catch (error) {
        if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
          return null;
        }
        throw error;
      }
    },
    staleTime: 60_000,
    // A computer that wakes up with an ended session keeps what is on screen: a form would go with what was typed in it.
    refetchOnReconnect: false,
  });
}

function SignInGate() {
  const session = useSession();
  const location = useLocation();
  if (session.isLoading) return <Splash />;
  if (session.data) return <Navigate to={returnPath((location.state as { from?: unknown } | null)?.from)} replace />;
  return <SignInPage />;
}

function AuthenticatedRoutes() {
  const session = useSession();
  const location = useLocation();

  if (session.isLoading) return <Splash />;
  if (!session.data) {
    return <Navigate to="/sign-in" replace state={{ from: location.pathname + location.search }} />;
  }

  const user = session.data;

  return (
    <Routes>
      <Route path="/" element={<ProjectsPage user={user} />} />
      <Route path="/projects/:projectId" element={<ProjectPage user={user} />} />
      <Route path="/databases/:databaseId" element={<DatabasePage user={user} />} />
      <Route path="/databases/:databaseId/builder" element={<BuilderPage user={user} />} />
      {/* Release 6: crash databases live beside feedback databases (FD-001, FD-003). */}
      <Route path="/crash-databases/:databaseId" element={<CrashDatabasePage user={user} />} />
      <Route path="/crash-databases/:databaseId/groups/:groupId" element={<CrashGroupPage user={user} />} />
      {/* Release 8: analytics databases, the third type (FD-001, FD-003). */}
      <Route path="/analytics-databases/:databaseId" element={<AnalyticsDatabasePage user={user} />} />
      {/* Release 9: config databases, the fourth type (FD-001, FD-003). */}
      <Route path="/config-databases/:databaseId" element={<ConfigDatabasePage user={user} />} />
      {/* Release 10: email databases, the fifth type (FD-001, FD-003). */}
      <Route path="/email-databases/:databaseId" element={<EmailDatabasePage user={user} />} />
      {/* Release 13: support databases, the sixth type (FD-001, FD-003). */}
      <Route path="/support-databases/:databaseId" element={<SupportDatabasePage user={user} />} />
      <Route
        path="/databases/:databaseId/submissions/:submissionId"
        element={<SubmissionPage user={user} />}
      />
      <Route path="*" element={<NotFoundPage user={user} />} />
    </Routes>
  );
}

function Splash() {
  return (
    <div className="grid min-h-dvh place-items-center">
      <Logo className="size-7 animate-pulse text-primary" />
      <span className="sr-only">Loading</span>
    </div>
  );
}
