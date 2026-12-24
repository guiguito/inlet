import { StrictMode, type CSSProperties } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createBrowserRouter, RouterProvider } from 'react-router';
import { Toaster } from 'sonner';
import { App } from './App';
import { EmptyState } from './components/empty-state';
import { Button } from './components/ui/button';
import { initTheme } from './components/theme-toggle';
import './index.css';

/**
 * FR-136 and FR-144: a hosted form reads no browser storage, so the management
 * interface's stored theme is not consulted there, and the class that carries it is
 * removed. A hosted form's colours are the operator's branding and nothing else.
 */
if (window.location.pathname.startsWith('/f/')) {
  document.documentElement.classList.remove('dark');
  document.documentElement.classList.add('inlet-hosted');
} else {
  initTheme();
}

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      refetchOnWindowFocus: false,
      staleTime: 5_000,
    },
  },
});

const root = document.getElementById('root');
if (!root) throw new Error('The #root element is missing from index.html');

// One route: `App` holds the others. A data router is what lets an editor ask before its changes are lost (EM-405).
const router = createBrowserRouter([
  {
    path: '*',
    element: <App />,
    errorElement: (
      <main className="mx-auto max-w-xl px-4 py-24">
        <EmptyState
          title="This page stopped working"
          description="What was saved is safe. Load it again, and tell whoever runs this Inlet if it happens twice."
          action={
            <Button variant="outline" onClick={() => window.location.reload()}>
              Load the page again
            </Button>
          }
        />
      </main>
    ),
  },
]);

createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
      {/* Motion stays limited to component transitions (PRD section 20.5). */}
      <Toaster
        position="bottom-right"
        closeButton
        richColors={false}
        style={
          {
            '--normal-bg': 'var(--popover)',
            '--normal-text': 'var(--popover-foreground)',
            '--normal-border': 'var(--border)',
            '--border-radius': 'var(--radius)',
            fontFamily: 'inherit',
          } as CSSProperties
        }
      />
    </QueryClientProvider>
  </StrictMode>,
);
