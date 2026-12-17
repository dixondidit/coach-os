import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { coachTimeZone } from '../lib/dateKeys';
import { LIVE_CONSENT_BROADCAST_CHANNEL } from '../lib/liveSessionRecorder';
import type { RecordingChange, SessionRecordingPreference } from '../lib/sessionRecordingPreference';

type Snapshot = { recording: SessionRecordingPreference; history?: RecordingChange[] };

/** A single revision for the persistent header, live calls and the mounted Sessions editor. */
function useSettings(email: string) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<'loading' | 'saving' | null>('loading');
  const sequence = useRef(0);
  const saving = useRef(false);

  const request = useCallback(async (change?: { enabled: boolean; expectedRevision: number }) => {
    if (saving.current) return;
    const id = ++sequence.current;
    saving.current = !!change;
    if (change) setBusy('saving');
    try {
      const endpoint = '/api/session-recording-settings';
      const response = change
        ? await fetch(endpoint, {
          method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, ...change }),
        })
        : await fetch(`${endpoint}?email=${encodeURIComponent(email)}`);
      const payload = await response.json() as Snapshot & { error?: string };
      if (!response.ok || typeof payload.recording?.enabled !== 'boolean' || !Number.isSafeInteger(payload.recording.revision)) {
        throw new Error(payload.error || 'Could not confirm the recording preference.');
      }
      if (change) {
        try {
          const channel = new BroadcastChannel(LIVE_CONSENT_BROADCAST_CHANNEL);
          channel.postMessage({ email: email.toLowerCase(), ...payload.recording });
          channel.close();
        } catch { /* A live call also polls the server. */ }
      }
      if (sequence.current === id) { setSnapshot(payload); setError(''); }
    } catch (cause) {
      if (sequence.current === id) setError(cause instanceof Error ? cause.message : 'Recording preference unavailable.');
    } finally {
      if (sequence.current === id) {
        saving.current = false;
        setBusy(null);
      }
    }
  }, [email]);

  const refresh = useCallback(() => void request(), [request]);
  useEffect(() => {
    refresh();
    const visible = () => { if (!document.hidden) refresh(); };
    document.addEventListener('visibilitychange', visible);
    let channel: BroadcastChannel | undefined;
    try {
      channel = new BroadcastChannel(LIVE_CONSENT_BROADCAST_CHANNEL);
      channel.onmessage = event => { if (event.data?.email === email.toLowerCase()) refresh(); };
    } catch { /* Older browsers refresh on visibility change. */ }
    return () => {
      sequence.current++;
      channel?.close();
      document.removeEventListener('visibilitychange', visible);
    };
  }, [email, refresh]);

  const pref = snapshot?.recording;
  const ready = !!pref && !busy && !error;
  const update = (enabled: boolean) => {
    if (ready) void request({ enabled, expectedRevision: pref.revision });
  };
  return { pref, history: snapshot?.history ?? [], busy, error, ready, refresh, update };
}

const Context = createContext<ReturnType<typeof useSettings> | null>(null);

export function RecordingProvider({ email, children }: { email: string; children: ReactNode }) {
  return <Context.Provider value={useSettings(email)}>{children}</Context.Provider>;
}

export function useRecording() {
  const state = useContext(Context);
  if (!state) throw new Error('RecordingProvider is required');
  return state;
}

function timestamp(value: number) {
  return new Date(value).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: coachTimeZone() });
}

export function RecordingSettings({ clientName, compact = false }: { clientName: string; compact?: boolean }) {
  const { pref, history, busy, error, ready, refresh, update } = useRecording();
  const [agreement, setAgreement] = useState<number>();
  return <section aria-label="Session recording & recaps" className="recording-settings">
    <div className="flex items-center justify-between gap-3">
      <h2 className="font-bold">Session recording &amp; recaps</h2>
      {compact && <label className="flex items-center gap-2 font-semibold">
        <input type="checkbox" aria-label="Enable session recording & recaps" checked={pref?.enabled ?? false}
          disabled={!ready} onChange={event => update(event.target.checked)} /> {pref?.enabled ? 'Enabled' : 'Client agreed to recording and transcription'}
      </label>}
    </div>
    {busy && <p role="status">{busy === 'saving' ? 'Saving setting…' : 'Loading setting…'}</p>}
    {error && <p role="alert">Session recording setting could not be confirmed: {error} <button type="button" onClick={refresh} className="underline">Refresh and retry</button></p>}
    {!error && pref && <>
      <p><strong>{pref.enabled ? 'On' : 'Off'}</strong>{pref.updatedAt && <> since {timestamp(pref.updatedAt)}</>}{history[0]?.source === 'live' && ' · Changed during a live session'}</p>
      <p>Turning this off stops new recordings, transcription and recap generation. Existing notes and published recaps stay available.</p>
      {!compact && (pref.enabled
        ? <button type="button" className="ledger-button" data-danger disabled={!ready} onClick={() => update(false)}>Turn off recording &amp; recaps</button>
        : <>
          <label className="flex items-start gap-2"><input type="checkbox" checked={agreement === pref.revision} disabled={!ready}
            onChange={event => setAgreement(event.target.checked ? pref.revision : undefined)} />
            {clientName} agreed to recording and transcription for future sessions.
          </label>
          <button type="button" className="ledger-button" data-primary disabled={!ready || agreement !== pref.revision} onClick={() => update(true)}>Enable recording &amp; recaps</button>
        </>)}
      {!compact && <div>
        <h3 className="font-semibold">Change history</h3>
        {history.length === 0 && <p>No change history recorded yet.</p>}
        {history.map(row => <p className="flex justify-between gap-2" key={row.revision}>
          <b>{row.enabled ? 'On' : 'Off'}</b>{row.source === 'live' ? 'Live session' : 'Settings'}
          <span>{row.updatedAt && timestamp(row.updatedAt)}</span>
        </p>)}
      </div>}
    </>}
  </section>;
}
