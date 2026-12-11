import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { MediaCatalogueItem } from '../../../../src/lib/mediaCatalogue';
import { clearMediaCommandKey, retainMediaCommandKey } from '../lib/mediaCommandState';
import { isSupportedStreamContentType, STREAM_FILE_ACCEPT, STREAM_FORMAT_LABEL } from '../../../../src/lib/mediaStreamPolicy';
import { fingerprintMediaFile } from '../lib/mediaFileFingerprint';

interface Reservation {
  id: string;
  stableId: string;
  providerAssetId: string;
  status: string;
}

interface PendingUpload {
  reservation: Reservation;
  filename: string;
  contentType: string;
  sizeBytes: number;
  durationSeconds: number | null;
  uploadComplete: boolean;
  uploadAttemptCommandKey?: string;
  dismissCommandKey?: string;
  catalogueAsset?: MediaCatalogueItem;
}

const pendingStorageKey = 'coach-os-pending-stream-upload';
const reservationCommandStorageKey = 'coach-os-stream-reservation-command';
const tusChunkBytes = 5_242_880;

interface MediaStreamUploadProps {
  online: boolean;
  onComplete: (asset: MediaCatalogueItem) => Promise<void>;
  defaultTitle?: string;
  compact?: boolean;
  uploadScope?: string;
}

export default function MediaStreamUpload({ online, onComplete, defaultTitle = '', compact = false, uploadScope }: MediaStreamUploadProps) {
  const scopedPendingStorageKey = storageKey(pendingStorageKey, uploadScope);
  const scopedCommandStorageKey = storageKey(reservationCommandStorageKey, uploadScope);
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState(defaultTitle.trim().slice(0, 200));
  const [description, setDescription] = useState('');
  const [sourceNote, setSourceNote] = useState('');
  const [containsSpokenInstruction, setContainsSpokenInstruction] = useState(false);
  const [pending, setPending] = useState<PendingUpload | null>(null);
  const [progress, setProgress] = useState(0);
  const [processingProgress, setProcessingProgress] = useState<number | null>(null);
  const [phase, setPhase] = useState<'idle' | 'reserving' | 'uploading' | 'processing' | 'interrupted' | 'ready'>('idle');
  const [error, setError] = useState<string | null>(null);
  const [asset, setAsset] = useState<MediaCatalogueItem | null>(null);
  const uploadUrlRef = useRef<string | null>(null);
  const attachingRef = useRef(false);

  useEffect(() => {
    try {
      const value = sessionStorage.getItem(scopedPendingStorageKey);
      if (!value) return;
      const restored = JSON.parse(value) as PendingUpload;
      if (!restored?.reservation?.id || !restored.filename) return;
      setPending(restored);
      setOpen(true);
      setPhase('interrupted');
      if (restored.catalogueAsset) {
        setAsset(restored.catalogueAsset);
        setError('The video is uploaded, but it still needs to be attached. Retry attaching it.');
      } else {
        setError(restored.uploadComplete ? 'Resume checking video processing.' : 'Select the original video to resume this upload.');
      }
    } catch {
      sessionStorage.removeItem(scopedPendingStorageKey);
    }
  }, [scopedPendingStorageKey]);

  async function startUpload(event: FormEvent) {
    event.preventDefault();
    if (!file) return setError('Choose a video to upload.');
    const basicError = validateFile(file, title);
    if (basicError) return setError(basicError);
    setError(null);
    setPhase('reserving');
    const durationSeconds = await readVideoDuration(file);
    const contentFingerprint = await fingerprintMediaFile(file);
    const request = {
      filename: file.name,
      contentType: file.type,
      sizeBytes: file.size,
      durationSeconds,
      title,
      description: description || null,
      sourceNote: sourceNote || null,
      containsSpokenInstruction,
      contentFingerprint,
    };
    const command = retainMediaCommandKey(scopedCommandStorageKey, JSON.stringify(request), 'reserve-stream');
    try {
      const response = await jsonRequest('/api/media-stream-upload-reservations', { method: 'POST', body: JSON.stringify({ commandKey: command, ...request }) });
      clearMediaCommandKey(scopedCommandStorageKey);
      const active: PendingUpload = {
        reservation: response.reservation as Reservation,
        filename: file.name,
        contentType: file.type,
        sizeBytes: file.size,
        durationSeconds,
        uploadComplete: false,
      };
      setPending(active);
      storePending(active, scopedPendingStorageKey);
      if (typeof response.uploadUrl === 'string') await uploadAndProcess(active, file, response.uploadUrl);
      else await beginUploadAttempt(active, file);
    } catch (cause) {
      setPhase('idle');
      setError(errorMessage(cause));
    }
  }

  async function resumeUpload() {
    if (!pending) return;
    setError(null);
    if (pending.catalogueAsset) return completeAttachment(pending, pending.catalogueAsset);
    if (pending.uploadComplete) return reconcileUntilSettled(pending);
    if (!file) return setError('Select the original video to resume this upload.');
    if (file.name !== pending.filename || file.size !== pending.sizeBytes || file.type !== pending.contentType) {
      return setError('Select the same video that was used for this reservation.');
    }
    if (uploadUrlRef.current) return uploadAndProcess(pending, file, uploadUrlRef.current);
    await beginUploadAttempt(pending, file);
  }

  async function beginUploadAttempt(active: PendingUpload, video: File) {
    const uploadAttemptCommandKey = active.uploadAttemptCommandKey || commandKey('resume-stream');
    const commandPending = { ...active, uploadAttemptCommandKey };
    setPending(commandPending);
    storePending(commandPending, scopedPendingStorageKey);
    setPhase('reserving');
    try {
      const response = await jsonRequest(`/api/media-stream-upload-reservations/${encodeURIComponent(active.reservation.id)}/upload-attempts`, {
        method: 'POST',
        body: JSON.stringify({ commandKey: uploadAttemptCommandKey }),
      });
      const next = { ...commandPending, reservation: response.reservation as Reservation, uploadAttemptCommandKey: undefined };
      setPending(next);
      storePending(next, scopedPendingStorageKey);
      if (next.reservation.status === 'verified') return reconcileUntilSettled(next);
      if (typeof response.uploadUrl !== 'string') throw new Error('A new upload attempt is required.');
      await uploadAndProcess(next, video, response.uploadUrl);
    } catch (cause) {
      setPhase('interrupted');
      setError(errorMessage(cause));
    }
  }

  async function uploadAndProcess(active: PendingUpload, video: File, uploadUrl: string) {
    uploadUrlRef.current = uploadUrl;
    setPhase('uploading');
    try {
      await tusUpload(uploadUrl, video, setProgress);
    } catch {
      setPhase('interrupted');
      setError('Upload interrupted. Resume against the same reservation when ready.');
      return;
    }
    const completed = { ...active, uploadComplete: true };
    setPending(completed);
    storePending(completed, scopedPendingStorageKey);
    setProgress(100);
    await reconcileUntilSettled(completed);
  }

  async function reconcileUntilSettled(active: PendingUpload) {
    setPhase('processing');
    for (let attempt = 0; attempt < 80; attempt += 1) {
      try {
        const response = await jsonRequest(`/api/media-stream-upload-reservations/${encodeURIComponent(active.reservation.id)}/reconcile`, {
          method: 'POST',
          body: JSON.stringify({ commandKey: commandKey('reconcile-stream') }),
        });
        if (response.processingState === 'ready' && response.asset) {
          const readyAsset = response.catalogueAsset as MediaCatalogueItem | null;
          if (!readyAsset) throw new Error('Verified Stream video is not Association-Ready');
          const verifiedPending = { ...active, reservation: { ...active.reservation, status: 'verified' }, catalogueAsset: readyAsset };
          setAsset(readyAsset);
          setPending(verifiedPending);
          if (compact && uploadScope) storePending(verifiedPending, scopedPendingStorageKey);
          await completeAttachment(verifiedPending, readyAsset);
          return;
        }
        setProcessingProgress(typeof response.progressPercent === 'number' ? response.progressPercent : null);
        const reconciled = { ...active, reservation: response.reservation as Reservation };
        setPending(reconciled);
        storePending(reconciled, scopedPendingStorageKey);
        if (attempt < 79) await delay(3_000);
      } catch (cause) {
        setPhase('interrupted');
        setError(errorMessage(cause));
        return;
      }
    }
    setPhase('interrupted');
    setError('Stream is still processing. Retry status when ready.');
  }

  async function completeAttachment(active: PendingUpload, readyAsset: MediaCatalogueItem) {
    if (!compact || !uploadScope) {
      sessionStorage.removeItem(scopedPendingStorageKey);
      if (compact) {
        setOpen(false);
        setPending(null);
        setFile(null);
        setPhase('idle');
      } else setPhase('ready');
      await onComplete(readyAsset);
      return;
    }
    if (attachingRef.current) return;
    attachingRef.current = true;
    setError(null);
    setPhase('processing');
    try {
      await onComplete(readyAsset);
      sessionStorage.removeItem(scopedPendingStorageKey);
      if (compact) {
        setOpen(false);
        setPending(null);
        setFile(null);
        setPhase('idle');
      } else setPhase('ready');
    } catch (cause) {
      setPending(active);
      storePending(active, scopedPendingStorageKey);
      setPhase('interrupted');
      setError(`The video is uploaded, but it could not be attached. Retry attaching it. ${errorMessage(cause)}`);
    } finally {
      attachingRef.current = false;
    }
  }

  async function dismissUpload() {
    if (!pending) return;
    const active = { ...pending, dismissCommandKey: pending.dismissCommandKey || commandKey('dismiss-stream-upload') };
    setPending(active);
    storePending(active, scopedPendingStorageKey);
    try {
      await jsonRequest(`/api/media-upload-reservations/${encodeURIComponent(active.reservation.id)}/dismissals`, {
        method: 'POST',
        body: JSON.stringify({ commandKey: active.dismissCommandKey }),
      });
      sessionStorage.removeItem(scopedPendingStorageKey);
      uploadUrlRef.current = null;
      setPending(null);
      setFile(null);
      setProgress(0);
      setProcessingProgress(null);
      setPhase('idle');
      setError(null);
    } catch (cause) {
      setPhase('interrupted');
      setError(errorMessage(cause));
    }
  }

  const busy = ['reserving', 'uploading', 'processing'].includes(phase);
  return <div>
    <button type="button" disabled={!online} onClick={() => setOpen((value) => !value)} className="rounded-lg bg-coach-accent px-4 py-2 font-semibold text-white transition-colors hover:bg-coach-accent-hover disabled:bg-slate-400">Upload video</button>
    {open && <section aria-label="Upload private Stream video" className={compact ? 'mt-3 w-full max-w-xl rounded-xl border border-coach-border bg-coach-card p-4' : 'mt-4 rounded-xl border border-coach-border bg-coach-accent-soft p-5'}>
      <h2 className={compact ? 'font-bold text-slate-900' : 'text-xl font-bold text-slate-900'}>{compact ? 'Add a video' : 'Upload a private Stream video'}</h2>
      <p className="mt-1 text-sm text-slate-600">{compact ? 'Choose a video, then start the upload. You can resume if it is interrupted.' : `${STREAM_FORMAT_LABEL} · production-configured size and duration limits · resumable`}</p>
      <form onSubmit={startUpload} className={compact ? 'mt-3 grid gap-3' : 'mt-4 grid gap-4 md:grid-cols-2'}>
        <label className="text-sm font-medium text-slate-800">Video file
          <input type="file" accept={STREAM_FILE_ACCEPT} disabled={!online || busy} onChange={(event) => { const selected = event.target.files?.[0] || null; setFile(selected); if (compact && selected && !title.trim()) setTitle(filenameTitle(selected.name)); }} className="mt-1 block w-full" />
        </label>
        {compact ? <details className="rounded border border-slate-200 bg-slate-50 p-3">
          <summary className="cursor-pointer text-sm font-semibold text-slate-800">Private asset details</summary>
          <div className="mt-3 grid gap-3">
            <label className="text-sm font-medium text-slate-800">Title<input value={title} required maxLength={200} disabled={!online || Boolean(pending)} onChange={(event) => setTitle(event.target.value)} className="mt-1 block w-full rounded border border-slate-300 bg-white px-3 py-2" /></label>
            <label className="text-sm font-medium text-slate-800">Description<textarea value={description} maxLength={2000} disabled={!online || Boolean(pending)} onChange={(event) => setDescription(event.target.value)} className="mt-1 block w-full rounded border border-slate-300 bg-white px-3 py-2" /></label>
            <label className="text-sm font-medium text-slate-800">Source note<textarea value={sourceNote} maxLength={2000} disabled={!online || Boolean(pending)} onChange={(event) => setSourceNote(event.target.value)} className="mt-1 block w-full rounded border border-slate-300 bg-white px-3 py-2" /></label>
          </div>
        </details> : <>
          <label className="text-sm font-medium text-slate-800">Internal title<input value={title} required maxLength={200} disabled={!online || Boolean(pending)} onChange={(event) => setTitle(event.target.value)} className="mt-1 block w-full rounded border border-slate-300 bg-white px-3 py-2" /></label>
          <label className="text-sm font-medium text-slate-800">Description<textarea value={description} maxLength={2000} disabled={!online || Boolean(pending)} onChange={(event) => setDescription(event.target.value)} className="mt-1 block w-full rounded border border-slate-300 bg-white px-3 py-2" /></label>
          <label className="text-sm font-medium text-slate-800">Source note<textarea value={sourceNote} maxLength={2000} disabled={!online || Boolean(pending)} onChange={(event) => setSourceNote(event.target.value)} className="mt-1 block w-full rounded border border-slate-300 bg-white px-3 py-2" /></label>
        </>}
        <label className={`flex items-start gap-2 text-sm font-medium text-slate-800 ${compact ? '' : 'md:col-span-2'}`}><input type="checkbox" checked={containsSpokenInstruction} disabled={!online || Boolean(pending)} onChange={(event) => setContainsSpokenInstruction(event.target.checked)} className="mt-1" />Contains spoken instruction</label>
        <div className={`flex flex-wrap items-center gap-3 ${compact ? '' : 'md:col-span-2'}`}>
          {!pending && <button type="submit" disabled={!online || phase !== 'idle'} className="rounded bg-coach-accent px-4 py-2 font-semibold text-white transition-colors hover:bg-coach-accent-hover disabled:bg-slate-400">Start video upload</button>}
          {pending && phase === 'interrupted' && <button type="button" disabled={!online || (!pending.uploadComplete && !pending.catalogueAsset && !file)} onClick={() => void resumeUpload()} className="rounded bg-coach-accent px-4 py-2 font-semibold text-white transition-colors hover:bg-coach-accent-hover disabled:bg-slate-400">{pending.catalogueAsset ? 'Retry attaching video' : pending.uploadComplete ? 'Retry processing status' : 'Resume video upload'}</button>}
          {pending && phase === 'interrupted' && <button type="button" disabled={!online} onClick={() => void dismissUpload()} className="rounded border border-slate-400 bg-white px-4 py-2 font-semibold text-slate-800 disabled:opacity-50">Dismiss upload</button>}
          {pending && !compact && <span className="text-xs text-slate-600">Reservation {pending.reservation.id}</span>}
        </div>
      </form>
      {['uploading', 'processing', 'ready'].includes(phase) && <div className="mt-4">
        <progress value={phase === 'processing' ? processingProgress ?? 0 : progress} max={100} className="w-full" aria-label={phase === 'processing' ? (compact ? 'Video processing progress' : 'Stream processing progress') : 'Video upload progress'} />
        <p className="text-sm text-slate-700">{phase === 'uploading' ? `Uploading · ${progress}%` : phase === 'processing' ? `Upload complete · ${compact ? 'Video' : 'Stream'} is processing${processingProgress === null ? '' : ` · ${processingProgress}%`}` : 'Upload complete · 100%'}</p>
      </div>}
      {error && <p role="alert" className="mt-3 text-sm font-medium text-red-700">{error}</p>}
      {phase === 'ready' && asset && <div role="status" className="mt-4 rounded-lg bg-emerald-50 p-4 text-emerald-900"><p className="font-bold">{compact ? 'Video ready' : 'Private Stream video ready'}</p><p className="text-sm">{asset.title}</p></div>}
    </section>}
  </div>;
}

async function tusUpload(uploadUrl: string, file: File, onProgress: (value: number) => void) {
  const head = await fetch(uploadUrl, { method: 'HEAD', headers: { 'Tus-Resumable': '1.0.0' } });
  if (!head.ok) throw new Error('Stream upload could not be resumed');
  let offset = Number(head.headers.get('Upload-Offset') || '0');
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > file.size) throw new Error('Stream upload offset is invalid');
  onProgress(Math.round(offset / file.size * 100));
  while (offset < file.size) {
    const chunk = file.slice(offset, Math.min(file.size, offset + tusChunkBytes));
    const response = await fetch(uploadUrl, {
      method: 'PATCH',
      headers: { 'Tus-Resumable': '1.0.0', 'Upload-Offset': String(offset), 'Content-Type': 'application/offset+octet-stream' },
      body: chunk,
    });
    if (!response.ok) throw new Error('Stream upload interrupted');
    const nextOffset = Number(response.headers.get('Upload-Offset'));
    if (!Number.isSafeInteger(nextOffset) || nextOffset <= offset || nextOffset > file.size) throw new Error('Stream upload offset is invalid');
    offset = nextOffset;
    onProgress(Math.round(offset / file.size * 100));
  }
}

async function readVideoDuration(file: File) {
  return new Promise<number | null>((resolve) => {
    const video = document.createElement('video');
    const objectUrl = URL.createObjectURL(file);
    const finish = (value: number | null) => {
      URL.revokeObjectURL(objectUrl);
      video.remove();
      resolve(value);
    };
    video.preload = 'metadata';
    video.onloadedmetadata = () => finish(Number.isFinite(video.duration) ? video.duration : null);
    video.onerror = () => finish(null);
    video.src = objectUrl;
  });
}

async function jsonRequest(url: string, init: RequestInit) {
  const response = await fetch(url, { ...init, headers: { 'Content-Type': 'application/json', ...init.headers } });
  const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok) throw new Error(typeof payload.error === 'string' ? payload.error : 'Stream upload request failed');
  return payload;
}

function validateFile(file: File, title: string) {
  if (!title.trim()) return 'An internal title is required.';
  if (!isSupportedStreamContentType(file.type)) return 'Choose a supported video format.';
  if (!file.size) return 'Video file is empty.';
  return null;
}

function storePending(pending: PendingUpload, key: string) {
  sessionStorage.setItem(key, JSON.stringify(pending));
}

function storageKey(base: string, scope?: string) {
  return scope ? `${base}:${scope}` : base;
}

function filenameTitle(filename: string) {
  return filename.replace(/\.[^.]+$/, '').trim().slice(0, 200);
}

function errorMessage(cause: unknown) {
  return cause instanceof Error ? cause.message : 'Media upload request failed';
}

function commandKey(action: string) {
  return `command:${action}:${crypto.randomUUID()}`;
}


function delay(milliseconds: number) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
