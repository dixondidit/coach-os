import { useState, type FormEvent, type ReactNode } from 'react';
import type { MediaCatalogueItem } from '../../../../src/lib/mediaCatalogue';
import type { MediaCaptionState } from '../../../../src/lib/mediaModel';
import { clearMediaCommandKey, clearMediaCommandKeyIfMatches, retainMediaCommandKey, type ReconciledMediaCommand } from '../lib/mediaCommandState';
import CoachDialog from './CoachDialog';

type CaptionState = Pick<MediaCatalogueItem, 'containsSpokenInstruction' | 'captionTracks' | 'mediaIssues'>;

export default function MediaCaptionManager({ asset, online, onStateChange, onCommandsReconciled, onClose }: {
  asset: MediaCatalogueItem;
  online: boolean;
  onStateChange: (state: CaptionState) => void;
  onCommandsReconciled?: (commands: ReconciledMediaCommand[]) => void;
  onClose: () => void;
}) {
  const [confirmingGeneration, setConfirmingGeneration] = useState(false);
  const [generationConfirmed, setGenerationConfirmed] = useState(false);
  const [uploadLanguage, setUploadLanguage] = useState('en');
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [inspectedVtt, setInspectedVtt] = useState<{ language: string; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const name = asset.title || asset.filename || asset.providerAssetId;
  const base = `/api/media-assets/${encodeURIComponent(asset.stableId)}/captions`;

  async function generateEnglish() {
    setBusy(true);
    setError(null);
    const storageKey = `coach-os-caption-generate:${asset.stableId}:en`;
    const commandKey = retainMediaCommandKey(storageKey, 'en:confirmed', 'generate-caption');
    try {
      const payload = await jsonRequest(`${base}/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ commandKey, language: 'en', confirmedCostAndAccuracy: true }),
      }) as { state: MediaCaptionState };
      clearMediaCommandKey(storageKey);
      onStateChange(catalogueCaptionState(payload.state));
      setConfirmingGeneration(false);
      setGenerationConfirmed(false);
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  }

  async function uploadReplacement(event: FormEvent) {
    event.preventDefault();
    if (!uploadFile) return;
    setBusy(true);
    setError(null);
    const fingerprint = `${uploadLanguage}:${uploadFile.name}:${uploadFile.size}:${uploadFile.lastModified}`;
    const storageKey = `coach-os-caption-upload:${asset.stableId}:${uploadLanguage}`;
    const commandKey = retainMediaCommandKey(storageKey, fingerprint, 'upload-caption');
    const form = new FormData();
    form.set('commandKey', commandKey);
    form.set('file', uploadFile);
    try {
      const payload = await jsonRequest(`${base}/${encodeURIComponent(uploadLanguage)}`, { method: 'PUT', body: form }) as { state: MediaCaptionState };
      clearMediaCommandKey(storageKey);
      onStateChange(catalogueCaptionState(payload.state));
      setUploadFile(null);
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  }

  async function refreshTracks() {
    setBusy(true);
    setError(null);
    const storageKey = `coach-os-caption-refresh:${asset.stableId}`;
    const commandKey = retainMediaCommandKey(storageKey, String(Date.now()), 'refresh-captions');
    try {
      const payload = await jsonRequest(`${base}/refresh`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ commandKey }),
      }) as { state: MediaCaptionState; reconciledCommands: ReconciledMediaCommand[] };
      clearMediaCommandKey(storageKey);
      for (const reconciliation of payload.reconciledCommands) {
        clearMediaCommandKeyIfMatches(`coach-os-caption-generate:${asset.stableId}:en`, reconciliation.commandKey);
      }
      onCommandsReconciled?.(payload.reconciledCommands);
      onStateChange(catalogueCaptionState(payload.state));
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  }

  async function inspectTrack(language: string) {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`${base}/${encodeURIComponent(language)}/vtt`);
      if (!response.ok) throw new Error(await responseError(response));
      setInspectedVtt({ language, text: await response.text() });
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  }

  async function deleteTrack(language: string) {
    setBusy(true);
    setError(null);
    const storageKey = `coach-os-caption-delete:${asset.stableId}:${language}`;
    const commandKey = retainMediaCommandKey(storageKey, `${language}:confirmed`, 'delete-caption');
    try {
      const payload = await jsonRequest(`${base}/${encodeURIComponent(language)}`, {
        method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ commandKey, confirmedDelete: true }),
      }) as { state: MediaCaptionState };
      clearMediaCommandKey(storageKey);
      onStateChange(catalogueCaptionState(payload.state));
      setPendingDelete(null);
      if (inspectedVtt?.language === language) setInspectedVtt(null);
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  }

  return <CoachDialog onClose={onClose} aria-label={`Manage Caption Tracks for ${name}`} className="max-w-3xl rounded-xl backdrop:bg-slate-950/50">
    <div className="overflow-y-auto p-6">
      <div className="flex items-start justify-between gap-4">
        <div><h2 className="text-xl font-bold">Asset Caption Tracks</h2><p className="text-sm text-slate-600">Shared by every Exercise Media association using {name}.</p></div>
        <button type="button" onClick={onClose} className="rounded border px-3 py-2">Close</button>
      </div>

      {asset.mediaIssues.map((issue) => <p key={issue.id} className="mt-4 rounded border border-amber-200 bg-amber-50 p-3 text-sm font-semibold text-amber-900">{issue.label} · non-blocking Media Issue</p>)}
      <div className="mt-5 space-y-3">
        {asset.captionTracks.length === 0 && <p className="rounded border border-dashed p-4 text-sm text-slate-600">No Caption Tracks</p>}
        {asset.captionTracks.map((track) => <div key={track.language} className="rounded border border-slate-200 p-4">
          <div className="flex flex-wrap items-center gap-2">
            <strong>{track.label}</strong><span className="text-xs text-slate-500">{track.language}</span>
            <Badge>{label(track.origin)}</Badge><Badge>{label(track.status)}</Badge>
          </div>
          {track.origin === 'generated' && <p className="mt-2 text-sm text-amber-800">Generated captions require review before relying on them.</p>}
          <div className="mt-3 flex gap-2">
            <button type="button" disabled={!online || busy} onClick={() => void inspectTrack(track.language)} className="rounded border px-3 py-2 text-sm disabled:opacity-40">Inspect WebVTT</button>
            <button type="button" disabled={!online || busy} onClick={() => setPendingDelete(track.language)} className="rounded border border-red-300 px-3 py-2 text-sm text-red-700 disabled:opacity-40">Delete Caption Track</button>
          </div>
          {pendingDelete === track.language && <div className="mt-3 rounded bg-red-50 p-3 text-sm"><p>This permanently removes the {track.label} track from this Media Asset.</p><button type="button" disabled={busy} onClick={() => void deleteTrack(track.language)} className="mt-2 rounded bg-red-700 px-3 py-2 font-semibold text-white">Confirm Caption Track deletion</button></div>}
        </div>)}
      </div>

      {inspectedVtt && <section className="mt-5"><h3 className="font-bold">{inspectedVtt.language} WebVTT</h3><pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap rounded bg-slate-950 p-4 text-xs text-slate-100">{inspectedVtt.text}</pre></section>}

      <div className="mt-6 flex flex-wrap gap-2">
        <button type="button" disabled={!online || busy} onClick={() => setConfirmingGeneration(true)} className="rounded bg-coach-accent px-4 py-2 font-semibold text-white transition-colors hover:bg-coach-accent-hover disabled:bg-slate-400">Generate English captions</button>
        <button type="button" disabled={!online || busy} onClick={() => void refreshTracks()} className="rounded border border-coach-border px-4 py-2 font-semibold text-coach-ink transition-colors hover:bg-coach-accent-soft hover:text-coach-accent disabled:opacity-40">Refresh track status</button>
      </div>
      {confirmingGeneration && <div className="mt-4 rounded border border-coach-border bg-coach-accent-soft p-4">
        <label className="flex gap-2 text-sm text-coach-ink"><input type="checkbox" checked={generationConfirmed} onChange={(event) => setGenerationConfirmed(event.target.checked)} />I understand generation may incur costs and generated captions require accuracy review</label>
        <button type="button" disabled={!generationConfirmed || busy} onClick={() => void generateEnglish()} className="mt-3 rounded bg-coach-accent px-4 py-2 font-semibold text-white transition-colors hover:bg-coach-accent-hover disabled:bg-slate-400">Confirm English generation</button>
      </div>}

      <form onSubmit={uploadReplacement} className="mt-6 rounded border border-coach-border p-4">
        <h3 className="font-bold">Upload WebVTT replacement</h3>
        <div className="mt-3 grid gap-3 sm:grid-cols-[10rem_1fr_auto] sm:items-end">
          <label className="text-sm">Language code<input value={uploadLanguage} required pattern="[a-z]{2,3}(-[A-Za-z0-9]{2,8})*" onChange={(event) => setUploadLanguage(event.target.value)} className="mt-1 block w-full rounded border border-coach-border px-3 py-2" /></label>
          <label className="text-sm">WebVTT file<input aria-label="WebVTT file" type="file" required accept=".vtt,text/vtt" onChange={(event) => setUploadFile(event.target.files?.[0] || null)} className="mt-1 block w-full text-sm" /></label>
          <button type="submit" disabled={!online || !uploadFile || busy} className="rounded bg-coach-accent px-4 py-2 font-semibold text-white transition-colors hover:bg-coach-accent-hover disabled:bg-slate-400">Upload replacement</button>
        </div>
      </form>
      {error && <p role="alert" className="mt-4 text-sm text-red-700">{error}</p>}
    </div>
  </CoachDialog>;
}

function Badge({ children }: { children: ReactNode }) { return <span className="rounded bg-slate-100 px-2 py-1 text-xs font-semibold">{children}</span>; }
function label(value: string) { return value.charAt(0).toUpperCase() + value.slice(1); }
function message(cause: unknown) { return cause instanceof Error ? cause.message : 'Caption Track request failed'; }
async function responseError(response: Response) { const payload = await response.json().catch(() => ({})) as { error?: string }; return payload.error || 'Caption Track request failed'; }
async function jsonRequest(url: string, init: RequestInit) { const response = await fetch(url, init); if (!response.ok) throw new Error(await responseError(response)); return response.json(); }
function catalogueCaptionState(state: MediaCaptionState): CaptionState {
  return { containsSpokenInstruction: state.containsSpokenInstruction, captionTracks: state.tracks, mediaIssues: state.issues };
}
