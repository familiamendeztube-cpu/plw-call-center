import { useState } from 'react';
import { APP_TIME_ZONE } from '@/app/dates';

const DATE_TIME = new Intl.DateTimeFormat('en-US', {
  timeZone: APP_TIME_ZONE,
  dateStyle: 'medium',
  timeStyle: 'short',
});
export const fmt = (iso: string | null | undefined) =>
  iso ? DATE_TIME.format(new Date(iso)) : '—';

/** Status codes read as words: pending_review → pending review. Never for emails or names. */
export const words = (code: string) => code.replace(/_/g, ' ');

export const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;

/**
 * One write at a time: the button stays disabled while it runs, the server's message is shown on
 * refusal, and the screen is reloaded either way so it never shows a stale state.
 */
export function useWrite(onSettled: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (write: () => Promise<unknown>) => {
    if (busy) return false;
    setBusy(true);
    setError(null);
    try {
      await write();
      return true;
    } catch (failure) {
      setError(
        failure instanceof Error ? failure.message : 'Could not complete the request. Try again.'
      );
      return false;
    } finally {
      setBusy(false);
      onSettled();
    }
  };
  return { busy, error, run, clearError: () => setError(null) };
}
