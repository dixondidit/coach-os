import { useEffect, useState } from 'react';
import type { CoachBranding } from '../../lib/coachBranding';
import { useDashboardRuntime } from '../../lib/dashboardRuntime';
import type { LiveSessionActiveResponse } from '../../lib/realtimeProtocol';

const POLL_MS = 30_000;

/** Links a signed-in client to the live call while their coach has one running; renders nothing otherwise. */
export default function LiveSessionBanner({ branding }: { branding?: CoachBranding }) {
  const [id, setId] = useState<string | null>(null);
  const runtime = useDashboardRuntime();
  const coachName = (branding ?? runtime.branding).coachName;

  useEffect(() => {
    let cancelled = false;
    const check = async () => {
      if (document.visibilityState !== 'visible') return;
      try {
        const response = await fetch('/api/communication/live-sessions/active');
        const data: LiveSessionActiveResponse | null = response.ok ? await response.json() : null;
        if (!cancelled) setId(data?.configured && data.session ? data.session.id : null);
      } catch {
        if (!cancelled) setId(null);
      }
    };
    void check();
    const timer = window.setInterval(check, POLL_MS);
    document.addEventListener('visibilitychange', check);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', check);
    };
  }, []);

  if (!id) return null;
  return (
    <a
      href="/dashboard/session"
      className="mx-4 mt-4 flex min-h-14 items-center justify-between rounded-xl bg-black px-5 text-base font-semibold text-white"
    >
      <span>{coachName} is live. Join live session</span>
      <span aria-hidden="true">&rarr;</span>
    </a>
  );
}
