import type { ReactNode } from 'react';
import { Wordmark, Logo } from '@/components/logo';
import { ThemeToggle } from '@/components/theme-toggle';

/**
 * The two pages seen before the interface: signing in and accepting an invitation. The form
 * has the light half; the mark, cropped until it is a coastline, has the other.
 */
export function EntryFrame({ children }: { children: ReactNode }) {
  return (
    <div className="grid min-h-dvh bg-background lg:grid-cols-[minmax(28rem,2fr)_3fr]">
      <div className="flex min-h-dvh flex-col px-6 py-6 sm:px-10">
        <div className="flex items-center justify-between">
          <Wordmark />
          <ThemeToggle />
        </div>
        <main className="mx-auto flex w-full max-w-sm flex-1 flex-col justify-center py-10">{children}</main>
      </div>
      <div className="relative hidden overflow-hidden bg-[oklch(0.235_0.022_225)] text-[oklch(0.965_0.006_215)] lg:block">
        <Logo className="absolute -right-[12%] -top-[14%] size-[118%] text-[oklch(0.3_0.032_215)] [--logo-dot:oklch(0.79_0.1_190)]" />
        <div className="absolute inset-x-12 bottom-12 space-y-3 xl:inset-x-16 xl:bottom-16">
          <p className="text-4xl font-semibold leading-[1.12] tracking-[-0.025em] xl:text-5xl">
            Hear it. Catch it.
            <br />
            Count it. Change it.
          </p>
          <p className="max-w-md text-[15px] leading-relaxed text-[oklch(0.84_0.018_215)]">
            The self-hosted place your apps report to: feedback, crash reports, analytics, remote config and email.
          </p>
        </div>
      </div>
    </div>
  );
}
