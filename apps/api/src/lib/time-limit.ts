/**
 * Aborts after `ms`, or when `stopping` does.
 *
 * In place of `AbortSignal.any([AbortSignal.timeout(ms), stopping])`, wherever `stopping` lives as long as the process. Node keeps every signal so
 * made in the set of `stopping` until it is collected, those with a listener for longer, and for each one collected walks over all of them: some tens
 * of thousands, which a connection that is read every second makes in hours, hold the whole server for seconds. This one lets go of `stopping` when its time is over.
 */
export function timeLimit(ms: number, stopping?: AbortSignal): AbortSignal {
  if (!stopping) return AbortSignal.timeout(ms);
  if (stopping.aborted) return AbortSignal.abort(stopping.reason);
  const limit = new AbortController();
  const stop = () => {
    clearTimeout(timer);
    limit.abort(stopping.reason);
  };
  const timer = setTimeout(() => {
    stopping.removeEventListener('abort', stop);
    limit.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
  }, ms);
  timer.unref();
  stopping.addEventListener('abort', stop, { once: true });
  return limit.signal;
}
