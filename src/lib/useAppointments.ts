import { useEffect, useState } from 'react';
import { JOIN_EARLY_SECONDS, joinWindowOpen, type AppointmentWindow } from './appointmentTime';

type Schedule<T> = { appointments: T[]; now?: number; configured?: boolean };

/** Use the server's clock to refresh at opening and closing, even on a skewed device.
 * Poll for waiting clients more frequently only while the coach has an open slot. */
function refreshDelay({ appointments, now }: Schedule<AppointmentWindow>) {
  let delay = 60;
  if (now !== undefined) {
    for (const row of appointments) {
      if ('waiting' in row && joinWindowOpen(row, now)) delay = Math.min(delay, 4);
      for (const boundary of [row.startsAt - JOIN_EARLY_SECONDS, row.endsAt]) {
        if (boundary > now) delay = Math.min(delay, boundary - now);
      }
    }
  }
  return delay * 1000;
}

/** Keep an open tab current. Never show the last client's results under another URL. */
export function useAppointments<T extends AppointmentWindow>(url: string | null) {
  const [result, setResult] = useState<Partial<Schedule<T>> & { url: string; error?: string; readAt?: number }>();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!url) return;
    let controller: AbortController | undefined;
    let timer: number;
    async function load(endpoint: string) {
      window.clearTimeout(timer);
      controller?.abort();
      if (document.hidden) return;
      controller = new AbortController();
      const { signal } = controller;
      const readAt = Date.now();
      try {
        const response = await fetch(endpoint, { signal, redirect: 'error', cache: 'no-store' });
        if (response.status >= 500) throw new Error();
        if (!response.ok) {
          // Signed out or no longer a client: do not keep showing the old schedule.
          setResult({ url: endpoint, error: 'Schedule unavailable.' });
          timer = window.setTimeout(refresh, 60_000);
          return;
        }
        const data = await response.json() as Schedule<T>;
        if (signal.aborted) return;
        setResult({ url: endpoint, ...data, readAt });
        timer = window.setTimeout(refresh, refreshDelay(data));
      } catch {
        if (signal.aborted) return;
        setResult(last => ({ ...(last?.url === endpoint && last), url: endpoint, error: 'Schedule unavailable.' }));
        timer = window.setTimeout(refresh, 5_000);
      }
    }
    const refresh = () => void load(url);
    refresh();
    document.addEventListener('visibilitychange', refresh);
    return () => {
      controller?.abort();
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [url, attempt]);

  return { ...(result?.url === url && result), reload: () => setAttempt(a => a + 1) };
}
