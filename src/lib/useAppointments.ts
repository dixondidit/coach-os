import { useEffect, useState } from 'react';
import type { AppointmentWindow } from './appointmentTime';

/** Keep an open tab current. Never show the last client's results under another URL. */
export function useAppointments<T extends AppointmentWindow>(url: string | null) {
  const [result, setResult] = useState<{ url: string; appointments?: T[]; error?: string }>();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!url) return;
    let controller: AbortController | undefined;
    async function load(endpoint: string) {
      if (document.hidden) return;
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      try {
        const response = await fetch(endpoint, { signal, redirect: 'error', cache: 'no-store' });
        if (!response.ok) throw new Error();
        const { appointments } = await response.json() as { appointments: T[] };
        if (!signal.aborted) setResult({ url: endpoint, appointments });
      } catch {
        if (!signal.aborted) setResult({ url: endpoint, error: 'Schedule unavailable.' });
      }
    }
    const refresh = () => void load(url);
    refresh();
    const timer = window.setInterval(refresh, 60_000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      controller?.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [url, attempt]);

  return { ...(result?.url === url && result), reload: () => setAttempt(a => a + 1) };
}
