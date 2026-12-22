import type { CoachBranding } from '../../lib/coachBranding';
import { DashboardIslandProvider, useDashboardRuntime, isSignedOut } from '../../lib/dashboardRuntime';
import UpcomingSessions from './UpcomingSessions';
import SignedOutNotice from './SignedOutNotice';
import { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import type { PublishedSessionRecap as PublishedSession } from '../../lib/sessionPublication';

const sections: Array<{ key: keyof PublishedSession['recap']; label: string }> = [
  { key: 'takeaways', label: 'What we worked on' },
  { key: 'feedback', label: 'What you told me' },
  { key: 'nextSteps', label: 'Your next steps' },
];

function formatDate(value: string) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'long' }).format(new Date(`${value}T12:00:00`));
}

function formatShortDate(value: string) {
  const date = new Date(`${value}T12:00:00`);
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return new Intl.DateTimeFormat('en-US', sameYear ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' }).format(date);
}

// The published format accepts a deliberately small, text-only Markdown subset.
function RecapText({ text }: { text: string }) {
  const inline = (value: string) => value.split(/(\*\*[^*]+\*\*|\*[^*]+\*)/g).map((part, index) => {
    if (part.startsWith('**') && part.endsWith('**')) return <strong key={index} className="font-semibold text-dash-ink">{part.slice(2, -2)}</strong>;
    if (part.startsWith('*') && part.endsWith('*')) return <em key={index}>{part.slice(1, -1)}</em>;
    return part;
  });
  const blocks: Array<{ list: boolean; lines: string[] }> = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) { blocks.push({ list: false, lines: [] }); continue; }
    const list = /^[-*] /.test(line);
    const previous = blocks.at(-1);
    if (previous?.list === list) previous.lines.push(line);
    else blocks.push({ list, lines: [line] });
  }
  return <div className="mt-2 space-y-3 text-[15px] leading-7 text-dash-muted">{blocks.filter((block) => block.lines.length).map((block, index) => block.list
    ? <ul key={index} className="list-disc space-y-2 pl-5">{block.lines.map((line, lineIndex) => <li key={lineIndex}>{inline(line.slice(2))}</li>)}</ul>
    : <p key={index} className="whitespace-pre-wrap">{inline(block.lines.join('\n'))}</p>)}</div>;
}

function usePublishedSessions() {
  const { apiFetch, apiBase } = useDashboardRuntime();
  const [sessions, setSessions] = useState<PublishedSession[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [signedOut, setSignedOut] = useState(false);
  const load = async () => {
    setLoading(true); setError(''); setSignedOut(false);
    try {
      const impersonate = !apiBase && typeof window !== 'undefined' ? new URL(window.location.href).searchParams.get('impersonate') : null;
      const endpoint = impersonate ? `/api/session-recaps?impersonate=${encodeURIComponent(impersonate)}` : '/api/session-recaps';
      const response = await apiFetch(endpoint);
      if (!response.ok) throw new Error(`Session recaps could not load (${response.status}).`);
      const payload = await response.json() as { sessions: PublishedSession[] };
      setSessions((payload.sessions || []).sort((a, b) => b.date.localeCompare(a.date) || b.publishedAt - a.publishedAt));
    } catch (reason) { setSignedOut(isSignedOut(reason)); setError(reason instanceof Error ? reason.message : 'Session recaps could not load.'); }
    finally { setLoading(false); }
  };
  useEffect(() => { void load(); }, []);
  return { sessions, loading, error, signedOut, reload: load };
}

type SessionRecapsProps = { initialPublicationId?: string; branding?: CoachBranding; impersonating?: boolean; showAppointments?: boolean };

export default function SessionRecaps({ branding, ...props }: SessionRecapsProps) {
  return (
    <DashboardIslandProvider branding={branding}>
      <SessionRecapsInner {...props} />
    </DashboardIslandProvider>
  );
}

function SessionRecapsInner({ initialPublicationId: selectedId = '', impersonating = false, showAppointments }: SessionRecapsProps) {
  const { dashboardUrl, dashboardBase, branding, readOnly, apiFetch } = useDashboardRuntime();
  const { sessions, loading, error, signedOut, reload } = usePublishedSessions();
  const selected = sessions.find(item => item.sessionId === selectedId || item.publicationId === selectedId);
  const publicationId = selected?.unread && !readOnly && !impersonating ? selected.publicationId : null;
  const unread = sessions.filter(item => item.unread).length;

  // Only a successfully rendered detail can produce a read receipt. The tab bar is static Astro markup.
  useEffect(() => {
    if (!publicationId || loading || error) return;
    void apiFetch('/api/session-recaps', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ publicationId }), keepalive: true,
    }).then(async response => {
      if (!response.ok) return;
      const { unread: count } = await response.json() as { unread: number };
      document.querySelectorAll<HTMLElement>('[data-tab-count="/dashboard/sessions"],[data-tab-unread="/dashboard/sessions"]').forEach(badge => {
        badge.hidden = count === 0;
        badge.textContent = badge.dataset.tabCount ? (count > 99 ? '99+' : String(count)) : ` (${count} unread)`;
      });
    }).catch(() => { /* Leave it new until the next successful open. */ });
  }, [publicationId, loading, error]);
  const href = (path: string) => {
    if (!impersonating || typeof window === 'undefined') return dashboardUrl(path);
    const url = new URL(path, window.location.origin);
    url.searchParams.set('impersonate', new URL(window.location.href).searchParams.get('impersonate') || '');
    return url.pathname + url.search;
  };

  const backLink = (
    <a href={href("/dashboard/sessions")} className="inline-flex min-h-11 items-center gap-1 text-sm font-semibold text-dash-accent transition-colors hover:text-dash-accent-deep">
      <ChevronLeft size={16} aria-hidden="true" />
      Sessions
    </a>
  );

  if (selected) {
    const messageParams = new URLSearchParams({ compose: '1', recapDate: selected.date });
    if (!dashboardBase && typeof window !== 'undefined') {
      const impersonate = new URL(window.location.href).searchParams.get('impersonate');
      if (impersonate) messageParams.set('impersonate', impersonate);
    }
    return <div className="mx-auto max-w-2xl px-4 py-5 sm:py-8">
      {backLink}
      <article className="mt-2 rounded-xl border border-dash-line bg-white p-5 sm:p-8">
        <time dateTime={selected.date} className="text-[11px] font-bold uppercase tracking-[0.08em] text-dash-muted">{formatDate(selected.date)}</time>
        <p className="mt-3 text-lg leading-8 text-dash-ink">{selected.overview}</p>
        {/* Empty sections are left out rather than shown as "Not recorded". */}
        {sections.filter((section) => selected.recap[section.key].trim()).map((section) => <section key={section.key} className="mt-7 border-t border-dash-line-soft pt-6"><h2 className="text-base font-bold text-dash-ink">{section.label}</h2><RecapText text={selected.recap[section.key]} /></section>)}
        <div className="mt-7 flex flex-wrap gap-2.5 border-t border-dash-line-soft pt-5">
          {selected.hasWorkout && (
            <a href={href(`/dashboard?date=${selected.date}&recap=${encodeURIComponent(selected.sessionId)}`)} className="inline-flex min-h-11 items-center justify-center rounded-lg bg-dash-accent px-4 py-2 text-sm font-semibold text-white">
              {formatShortDate(selected.date)} workout
            </a>
          )}
          <a href={href('/dashboard')} className="inline-flex min-h-11 items-center rounded-lg px-3 text-sm font-semibold text-dash-accent">Today’s workout</a>
          <a href={dashboardUrl(`/dashboard/messages?${messageParams}`)} className="inline-flex min-h-11 items-center justify-center rounded-lg border border-dash-control-edge bg-white px-4 py-2 text-sm font-semibold text-dash-ink">
            Message {branding.coachName} about {formatShortDate(selected.date)}
          </a>
        </div>
      </article>
    </div>;
  }

  if (selectedId && signedOut) return <div className="mx-auto max-w-2xl px-4 py-5 sm:py-8">{backLink}<SignedOutNotice className="mt-3" /></div>;
  if (selectedId && error) return <div className="mx-auto max-w-2xl px-4 py-5 sm:py-8">{backLink}<div role="alert" className="mt-3 rounded-xl border border-red-200 bg-red-50 p-5 text-sm text-red-800">{error} <button type="button" onClick={() => void reload()} className="font-semibold underline">Try again</button></div></div>;
  if (!loading && !error && selectedId) return <div className="mx-auto max-w-2xl px-4 py-5 sm:py-8">{backLink}<div role="alert" className="mt-3 rounded-xl border border-amber-200 bg-amber-50 p-5 text-amber-900"><h1 className="font-bold">This session recap is unavailable.</h1><p className="mt-1 text-sm">It may have been replaced or the link may be incomplete.</p></div></div>;

  return <div className="mx-auto max-w-2xl px-4 py-5 sm:py-8">
    <header className="mb-4 flex items-center justify-between gap-3">
      <h1 className="text-2xl font-bold tracking-tight text-dash-ink">Sessions</h1>
      {unread > 0 && <span className="text-sm font-semibold text-dash-accent">{unread} unread</span>}
    </header>
    {showAppointments && !selectedId && <UpcomingSessions impersonating={impersonating} />}
    {/* Recaps are optional. Only an explicitly opened recap needs loading/error UI. */}
    {selectedId && loading && <p role="status" className="rounded-xl border border-dash-line bg-white p-5 text-sm text-dash-muted">Loading session recaps…</p>}
    {!loading && !error && sessions.length === 0 && (
      <div className="rounded-xl border border-dash-line bg-white p-6">
        <p className="text-base font-semibold text-dash-ink">No session recaps yet</p>
        <p className="mt-1.5 text-sm leading-relaxed text-dash-muted">When {branding.coachName} publishes a session recap, it will appear here.</p>
      </div>
    )}
    {sessions.length > 0 && (
      <div className="divide-y divide-dash-line-soft overflow-hidden rounded-xl border border-dash-line bg-white">
        {sessions.map(item => (
          <article key={item.publicationId}>
            <a href={href(`/dashboard/sessions?session=${encodeURIComponent(item.sessionId)}`)} className="flex min-h-11 items-center gap-3 p-4 hover:bg-dash-ground">
              <div className="min-w-0 flex-1">
                <time dateTime={item.date} className="text-sm font-semibold text-dash-muted">{formatShortDate(item.date)}</time>
                {item.unread && <span className="ml-2 text-xs font-bold text-dash-accent">● New</span>}
                <p className="mt-1 text-[15px] text-dash-ink">{item.overview}</p>
              </div>
              <ChevronRight size={18} aria-hidden="true" className="shrink-0 text-dash-muted" />
            </a>
          </article>
        ))}
      </div>
    )}
  </div>;
}

export function LatestSessionRecap() {
  const { sessions } = usePublishedSessions();
  const { dashboardUrl } = useDashboardRuntime();
  const latest = sessions[0];
  // Keep the optional workout entry invisible until a published recap is available.
  if (!latest) return null;
  return <a href={dashboardUrl(`/dashboard/sessions?session=${encodeURIComponent(latest.sessionId)}`)} className="mb-4 flex items-center gap-3 rounded-xl border border-dash-line bg-white px-4 py-3 text-left transition-colors hover:border-dash-control">
    <span className="min-w-0 flex-1"><span className="block text-[11px] font-semibold uppercase tracking-[0.08em] text-dash-muted">Latest session recap</span><strong className="mt-0.5 block text-sm text-dash-ink">{formatDate(latest.date)}</strong><small className="mt-0.5 block truncate text-xs text-dash-muted">{latest.overview}</small></span><span aria-hidden="true" className="font-bold text-dash-accent">→</span>
  </a>;
}
