import { useEffect, useRef, useState } from 'react';
import {
  formatPacePerMile,
  formatRunCompact,
  milesToMeters,
  normalizeRunSourceUrl,
  parseDurationInput,
  type ClientRun,
} from '../../../../src/lib/clientRuns';
import { coachDay } from '../lib/dateKeys';
import { parseGarminBookmarkletHash, type GarminBookmarkletDraft } from '../lib/garminBookmarklet';

export type ClientOption = { email: string; name: string };

const LAST_CLIENT_KEY = 'coach-os:run-import-client';

function initialClientEmail(clients: ClientOption[]): string {
  if (typeof window !== 'undefined') {
    const queryClient = new URLSearchParams(window.location.search).get('client')?.trim().toLowerCase();
    if (queryClient && clients.some((c) => c.email === queryClient)) return queryClient;
    try {
      const remembered = window.localStorage.getItem(LAST_CLIENT_KEY)?.trim().toLowerCase();
      if (remembered && clients.some((c) => c.email === remembered)) return remembered;
    } catch { /* localStorage blocked */ }
  }
  return clients.length === 1 ? clients[0]!.email : '';
}

function parseOptionalInt(
  raw: string,
  label: string,
  min: number,
  max: number,
): { ok: true; value: number | null } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  if (!/^\d+$/.test(trimmed)) return { ok: false, error: `${label} must be a whole number.` };
  const num = Number(trimmed);
  if (num < min || num > max) return { ok: false, error: `${label} must be between ${min} and ${max}.` };
  return { ok: true, value: num };
}

/**
 * Interactive landing surface for `/runs/import`:
 * - When opened with a `#...` fragment from the Garmin bookmarklet, pre-fills
 *   the form, strips the fragment from the URL bar, checks whether that Garmin
 *   activity is already logged for the selected client, and saves through
 *   Coach OS's `/api/client-runs`.
 * - When opened without a fragment, stays quiet so the Astro-rendered
 *   bookmarklet install card leads the page.
 */
export default function GarminRunImporter({ clients }: { clients: ClientOption[] }) {
  const [ready, setReady] = useState(false);
  const [draft, setDraft] = useState<GarminBookmarkletDraft | null>(null);
  const [email, setEmail] = useState('');
  const [runDate, setRunDate] = useState('');
  const [miles, setMiles] = useState('');
  const [duration, setDuration] = useState('');
  const [avgHr, setAvgHr] = useState('');
  const [maxHr, setMaxHr] = useState('');
  const [avgCadence, setAvgCadence] = useState('');
  const [title, setTitle] = useState('');
  const [sourceUrl, setSourceUrl] = useState('');
  const [clientNote, setClientNote] = useState('');
  const [existingRun, setExistingRun] = useState<ClientRun | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedRun, setSavedRun] = useState<ClientRun | null>(null);
  const [error, setError] = useState<string | null>(null);
  const noteInputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const loadFromHash = () => {
      const parsed = parseGarminBookmarkletHash(window.location.hash);
      if (!parsed) return;
      setDraft(parsed);
      setSavedRun(null);
      setError(null);
      setClientNote('');
      setRunDate(parsed.runDate || coachDay());
      setMiles(parsed.miles);
      setDuration(parsed.duration);
      setAvgHr(parsed.avgHr);
      setMaxHr(parsed.maxHr);
      setAvgCadence(parsed.avgCadence);
      setTitle(parsed.title);
      setSourceUrl(parsed.sourceUrl);
      const picked = initialClientEmail(clients);
      setEmail(picked);
      // Strip the run payload from the address bar so refreshes do not re-trigger import.
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
      // Mark the page so the Astro-rendered install card collapses below the form.
      document.documentElement.setAttribute('data-run-import-active', 'true');
      if (picked) {
        requestAnimationFrame(() => noteInputRef.current?.focus());
      }
    };

    loadFromHash();
    setReady(true);
    window.addEventListener('hashchange', loadFromHash);
    return () => {
      window.removeEventListener('hashchange', loadFromHash);
      document.documentElement.removeAttribute('data-run-import-active');
    };
  }, [clients]);

  // Proactive duplicate check whenever the selected client changes.
  useEffect(() => {
    if (!email || !draft?.externalId) {
      setExistingRun(null);
      return;
    }
    const controller = new AbortController();
    setExistingRun(null);
    fetch(`/api/client-runs?email=${encodeURIComponent(email)}`, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    })
      .then(async (response) => {
        if (!response.ok) return;
        const body = (await response.json()) as { runs?: ClientRun[] };
        const match = (body.runs ?? []).find((run) => run.externalId === draft.externalId);
        if (!controller.signal.aborted) setExistingRun(match ?? null);
      })
      .catch(() => { /* ignore transient pre-check failure; POST enforces 409 */ });
    return () => controller.abort();
  }, [email, draft]);

  if (!ready || !draft) return null;

  const selectedClient = clients.find((c) => c.email === email);
  const parsedMiles = Number(miles);
  const parsedDuration = parseDurationInput(duration);
  const livePace = Number.isFinite(parsedMiles) && parsedMiles > 0 && parsedDuration !== null
    ? formatPacePerMile(milesToMeters(parsedMiles), parsedDuration)
    : null;

  const handleClientChange = (nextEmail: string) => {
    setEmail(nextEmail);
    setError(null);
    try {
      if (nextEmail) window.localStorage.setItem(LAST_CLIENT_KEY, nextEmail);
    } catch { /* localStorage blocked */ }
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);

    if (!email) {
      setError('Choose a client first.');
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(runDate)) {
      setError('Pick a valid date.');
      return;
    }
    if (!Number.isFinite(parsedMiles) || parsedMiles <= 0) {
      setError('Enter a distance in miles greater than 0.');
      return;
    }
    if (parsedDuration === null) {
      setError('Enter duration as mm:ss, h:mm:ss, or minutes (e.g. 38:15 or 42).');
      return;
    }
    const avgHrParsed = parseOptionalInt(avgHr, 'Average heart rate', 20, 260);
    if (!avgHrParsed.ok) { setError(avgHrParsed.error); return; }
    const maxHrParsed = parseOptionalInt(maxHr, 'Max heart rate', 20, 260);
    if (!maxHrParsed.ok) { setError(maxHrParsed.error); return; }
    if (avgHrParsed.value !== null && maxHrParsed.value !== null && maxHrParsed.value < avgHrParsed.value) {
      setError('Max heart rate must be at least average heart rate.');
      return;
    }
    const cadenceParsed = parseOptionalInt(avgCadence, 'Cadence', 40, 300);
    if (!cadenceParsed.ok) { setError(cadenceParsed.error); return; }

    const trimmedUrl = sourceUrl.trim();
    const normalizedUrl = trimmedUrl ? normalizeRunSourceUrl(trimmedUrl) : null;
    if (trimmedUrl && !normalizedUrl) {
      setError('Garmin share link must be a valid https:// URL.');
      return;
    }

    try {
      window.localStorage.setItem(LAST_CLIENT_KEY, email);
    } catch { /* localStorage blocked */ }

    setSaving(true);
    try {
      const response = await fetch(`/api/client-runs?email=${encodeURIComponent(email)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          runDate,
          distanceMeters: milesToMeters(parsedMiles),
          durationSeconds: parsedDuration,
          avgHr: avgHrParsed.value,
          maxHr: maxHrParsed.value,
          avgCadence: cadenceParsed.value,
          title: title.trim() || null,
          clientNote: clientNote.trim() || null,
          source: 'manual',
          sourceUrl: normalizedUrl,
        }),
      });
      const body = (await response.json().catch(() => null)) as { run?: ClientRun; error?: string } | null;
      if (!response.ok || !body?.run) {
        throw new Error(body?.error || `Could not save run (${response.status}).`);
      }
      setSavedRun(body.run);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save run.');
    } finally {
      setSaving(false);
    }
  };

  if (savedRun) {
    const cockpitHref = `/builder/${encodeURIComponent(savedRun.clientEmail)}?date=${savedRun.runDate}`;
    const progressHref = `/builder/${encodeURIComponent(savedRun.clientEmail)}?view=progress`;
    return (
      <section className="run-import-card" aria-live="polite">
        <p className="runs-eyebrow">Saved to Coach OS</p>
        <h2 className="run-import-heading">
          {selectedClient?.name ?? savedRun.clientEmail} · {savedRun.runDate}
        </h2>
        <p className="run-import-summary">
          {savedRun.title ? <strong>{savedRun.title} · </strong> : null}
          <span>{formatRunCompact(savedRun)}</span>
        </p>
        {savedRun.clientNote && <p className="run-item-note">{savedRun.clientNote}</p>}
        <div className="run-import-actions">
          <a className="ledger-button" data-primary href={cockpitHref}>Open Cockpit →</a>
          <a className="ledger-button" href={progressHref}>View Progress</a>
          {savedRun.sourceUrl && (
            <a className="run-link" href={savedRun.sourceUrl} target="_blank" rel="noopener noreferrer">
              Garmin ↗
            </a>
          )}
        </div>
      </section>
    );
  }

  return (
    <section className="run-import-card" aria-labelledby="run-import-heading">
      <div className="run-import-head">
        <div>
          <p className="runs-eyebrow">Pulled from Garmin Connect</p>
          <h2 id="run-import-heading" className="run-import-heading">Review and save run</h2>
        </div>
        {sourceUrl && (
          <a className="run-link" href={sourceUrl} target="_blank" rel="noopener noreferrer">
            Garmin ↗
          </a>
        )}
      </div>

      {existingRun && (
        <div className="run-import-notice" role="status">
          <p>
            This Garmin activity is already logged for <strong>{selectedClient?.name ?? email}</strong> on{' '}
            <strong>{existingRun.runDate}</strong> ({formatRunCompact(existingRun)}).
          </p>
          <a className="run-link" href={`/builder/${encodeURIComponent(email)}?date=${existingRun.runDate}`}>
            Open Cockpit →
          </a>
        </div>
      )}

      {draft.warnings.length > 0 && (
        <ul className="run-import-warnings">
          {draft.warnings.map((warning, index) => <li key={index}>{warning}</li>)}
        </ul>
      )}

      {error && <p className="run-form-error" role="alert">{error}</p>}

      <form className="run-import-form" onSubmit={handleSubmit} noValidate>
        <label className="run-field">
          <span>Client</span>
          <select value={email} onChange={(e) => handleClientChange(e.target.value)} required>
            <option value="">Choose client…</option>
            {clients.map((client) => (
              <option key={client.email} value={client.email}>{client.name}</option>
            ))}
          </select>
        </label>

        <div className="run-form-grid">
          <label className="run-field">
            <span>Date</span>
            <input type="date" value={runDate} onChange={(e) => setRunDate(e.target.value)} required />
          </label>
          <label className="run-field">
            <span>Distance (mi)</span>
            <input type="text" inputMode="decimal" placeholder="4.25" value={miles} onChange={(e) => setMiles(e.target.value)} required />
          </label>
          <label className="run-field">
            <span>Duration {livePace ? <small className="run-pace-preview">· {livePace}</small> : null}</span>
            <input type="text" placeholder="38:15 or 1:05:20" value={duration} onChange={(e) => setDuration(e.target.value)} required />
          </label>
        </div>

        <div className="run-form-grid">
          <label className="run-field">
            <span>Avg HR (bpm)</span>
            <input type="text" inputMode="numeric" placeholder="optional" value={avgHr} onChange={(e) => setAvgHr(e.target.value)} />
          </label>
          <label className="run-field">
            <span>Max HR (bpm)</span>
            <input type="text" inputMode="numeric" placeholder="optional" value={maxHr} onChange={(e) => setMaxHr(e.target.value)} />
          </label>
          <label className="run-field">
            <span>Cadence (spm)</span>
            <input type="text" inputMode="numeric" placeholder="optional" value={avgCadence} onChange={(e) => setAvgCadence(e.target.value)} />
          </label>
        </div>

        <label className="run-field">
          <span>Title <small>(optional)</small></span>
          <input type="text" placeholder="Easy run, Long run, Tempo…" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={160} />
        </label>

        <label className="run-field">
          <span>Garmin share link <small>(optional)</small></span>
          <input type="url" placeholder="https://connect.garmin.com/modern/activity/…" value={sourceUrl} onChange={(e) => setSourceUrl(e.target.value)} maxLength={500} />
        </label>

        <label className="run-field">
          <span>Client note <small>(optional — paste what they texted with the link)</small></span>
          <textarea
            ref={noteInputRef}
            rows={3}
            placeholder="How the run felt, effort, soreness…"
            value={clientNote}
            onChange={(e) => setClientNote(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.currentTarget.form?.requestSubmit();
              }
            }}
            maxLength={2000}
          />
        </label>

        <div className="run-import-actions">
          <button type="submit" className="ledger-button" data-primary disabled={saving || Boolean(existingRun)}>
            {saving ? 'Saving…' : 'Save run'}
          </button>
          <a className="ledger-button" href="/">Cancel</a>
        </div>
      </form>
    </section>
  );
}
