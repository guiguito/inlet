import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useLocation, useNavigate } from 'react-router';
import { api, ApiError } from '@/lib/api';
import { EntryFrame } from '@/components/entry-frame';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

/**
 * FR-001, FR-001A: email and password only, and no registration link, because an
 * account exists only through the deployment bootstrap or an invitation.
 */
export function SignInPage() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();

  const signIn = useMutation({
    mutationFn: () => api.signIn(email.trim(), password),
    onSuccess: async (user) => {
      queryClient.setQueryData(['session'], user);
      const from = (location.state as { from?: string } | null)?.from;
      await navigate(from && from !== '/sign-in' ? from : '/', { replace: true });
    },
  });

  const message =
    signIn.error instanceof ApiError
      ? signIn.error.message
      : signIn.error
        ? 'Sign-in could not be completed. Try again.'
        : null;

  return (
    <EntryFrame>
      <h1 className="text-2xl font-semibold tracking-[-0.015em]">Sign in</h1>
      <p className="mb-7 mt-1.5 text-sm text-muted-foreground">Use the account this deployment was configured with.</p>
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          signIn.mutate();
        }}
      >
        <div className="space-y-2">
          <Label htmlFor="email">Email</Label>
          <Input
            id="email"
            name="email"
            type="email"
            autoComplete="username"
            required
            autoFocus
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
        </div>

        <div className="space-y-2">
          <Label htmlFor="password">Password</Label>
          <Input
            id="password"
            name="password"
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
        </div>

        {message ? (
          <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/8 px-3 py-2 text-sm text-destructive">
            {message}
          </p>
        ) : null}

        <Button type="submit" className="w-full" disabled={signIn.isPending}>
          {signIn.isPending ? 'Signing in' : 'Sign in'}
        </Button>
      </form>
      <p className="mt-6 text-[13px] text-muted-foreground">Accounts are created by the deployment, not by signing up.</p>
    </EntryFrame>
  );
}
