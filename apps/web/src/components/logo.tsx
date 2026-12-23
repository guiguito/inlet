import { cn } from '@/lib/utils';

/**
 * The Inlet mark (PRD section 20.4): a block of coast with a channel cut into it from the
 * open edge, and what came in through it, held at the head. Read as a letter it is an "i".
 *
 * One solid shape and one dot, so it survives at 16 pixels without a second drawing;
 * `public/favicon.svg` carries the same paths. The dot takes the accent, which in the
 * interface is the hue of the database type being read.
 */
export function Logo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={cn('size-6', className)} aria-hidden="true">
      <path
        fill="currentColor"
        d="M8 1h16a7 7 0 0 1 7 7v16a7 7 0 0 1-7 7h-.6C20.6 29.6 19 27.4 19 24.4V17a3 3 0 0 0-6 0v7.4c0 3-1.6 5.2-4.4 6.6H8a7 7 0 0 1-7-7V8a7 7 0 0 1 7-7Z"
      />
      <circle cx="16" cy="8.4" r="3.4" className="fill-[var(--logo-dot,var(--primary))]" />
    </svg>
  );
}

/** Mark plus lowercase wordmark. */
export function Wordmark({ className }: { className?: string }) {
  return (
    <span className={cn('inline-flex items-center gap-2', className)}>
      <Logo />
      <span className="text-[19px] font-bold lowercase leading-none tracking-[-0.03em]">inlet</span>
    </span>
  );
}
