import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { MediaCatalogueItem } from '../../../../src/lib/mediaCatalogue';
import { clearMediaCommandKey, retainMediaCommandKey } from '../lib/mediaCommandState';
import { fingerprintMediaFile } from '../lib/mediaFileFingerprint';

interface Reservation {
  id: string;
  stableId: string;
  providerAssetId: string;
  status: string;
}

interface Preview {
  url: string;
  expiresAt: number;
}

interface PendingUpload {
  reservation: Reservation;
  filename: string;
  contentType: string;
  sizeBytes: number;
  uploadAttemptCommandKey?: string;
  verifyCommandKey?: string;
  dismissCommandKey?: string;
  catalogueAsset?: MediaCatalogueItem;
}

const pendingStorageKey = 'coach-os-pending-image-upload';
const reservationCommandStorageKey = 'coach-os-image-reservation-command';
const maxImageBytes = 10 * 1024 * 1024;
const supportedTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml', 'image/avif', 'image/heic']);

interface MediaImageUploadProps {
  online: boolean;
  onComplete: (asset: MediaCatalogueItem) => Promise<void>;
  defaultTitle?: string;
  compact?: boolean;
  uploadScope?: string;
}

export default function MediaImageUpload({ online, onComplete, defaultTitle = '', compact = false, uploadScope }: MediaImageUploadProps) {
  const scopedPendingStorageKey = storageKey(pendingStorageKey, uploadScope);
  const scopedCommandStorageKey = storageKey(reservationCommandStorageKey, uploadScope);
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState(defaultTitle.trim().slice(0, 200));
  const [description, setDescription] = useState('');
  const [sourceNote, setSourceNote] = useState('');
  const [pending, setPending] = useState<PendingUpload | null>(null);
  const [progress, setProgress] = useState(0);
  const [phase, setPhase] = useState<'idle' | 'reserving' | 'uploading' | 'verifying' | 'interrupted' | 'ready'>('idle');
  const [error, setError] = useState<string | null>(null);
  const [asset, setAsset] = useState<MediaCatalogueItem | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const attachingRef = useRef(false);

  useEffect(() => {
    try {
      const value = sessionStorage.getItem(scopedPendingStorageKey);
      if (!value) return;
      const restored = JSON.parse(value) as PendingUpload;
      if (restored?.reservation?.id && restored.filename) {
        setPending(restored);
        setOpen(true);
        setPhase('interrupted');
        if (restored.catalogueAsset) {
          setAsset(restored.catalogueAsset);
          setPreview(null);
          setError('The image is uploaded, but it still needs to be attached. Retry attaching it.');
        } else {
          setError('Select the original image to resume this upload.');
        }
      }
    } catch {
      sessionStorage.removeItem(scopedPendingStorageKey);
    }
  }, [scopedPendingStorageKey]);

  async function startUpload(event: FormEvent) {
    event.preventDefault();
    if (!file) return setError('Choose an image to upload.');
    const preflightError = validateFile(file, title);
    if (preflightError) return setError(preflightError);
    setError(null);
    setPhase('reserving');
    const contentFingerprint = await fingerprintMediaFile(file);
    const request = {
      filename: file.name,
      contentType: file.type,
      sizeBytes: file.size,
      title,
      description: description || null,
      sourceNote: sourceNote || null,
      contentFingerprint,
    };
    const reservationCommandKey = retainMediaCommandKey(scopedCommandStorageKey, JSON.stringify(request), 'reserve-image');
    try {
      const response = await jsonRequest('/api/media-upload-reservations', {
        method: 'POST',
        body: JSON.stringify({ commandKey: reservationCommandKey, ...request }),
      });
      clearMediaCommandKey(scopedCommandStorageKey);
      const nextPending: PendingUpload = {
        reservation: response.reservation as Reservation,
        filename: file.name,
        contentType: file.type,
        sizeBytes: file.size,
      };
      setPending(nextPending);
      storePending(nextPending, scopedPendingStorageKey);
      if (typeof response.uploadUrl === 'string') await uploadAndVerify(nextPending, file, response.uploadUrl);
      else await beginUploadAttempt(nextPending, file);
    } catch (cause) {
      setPhase('idle');
      setError(errorMessage(cause));
    }
  }

  async function resumeUpload() {
    if (!pending) return;
    if (pending.catalogueAsset) return completeAttachment(pending, pending.catalogueAsset);
    if (!file) return setError('Select the original image to resume this upload.');
    if (file.name !== pending.filename || file.size !== pending.sizeBytes || file.type !== pending.contentType) {
      return setError('Select the same image that was used for this reservation.');
    }
    setError(null);
    setPhase('reserving');
    if (pending.verifyCommandKey) return verifyUploadedImage(pending);
    await beginUploadAttempt(pending, file);
  }

  async function beginUploadAttempt(active: PendingUpload, image: File): Promise<void> {
    const uploadAttemptCommandKey = active.uploadAttemptCommandKey || commandKey('resume-image');
    const commandPending = { ...active, uploadAttemptCommandKey };
    setPending(commandPending);
    storePending(commandPending, scopedPendingStorageKey);
    try {
      const response = await jsonRequest(`/api/media-upload-reservations/${encodeURIComponent(active.reservation.id)}/upload-attempts`, {
        method: 'POST',
        body: JSON.stringify({ commandKey: uploadAttemptCommandKey }),
      });
      const nextPending = { ...commandPending, reservation: response.reservation as Reservation, uploadAttemptCommandKey: undefined };
      setPending(nextPending);
      storePending(nextPending, scopedPendingStorageKey);
      if (nextPending.reservation.status === 'verified') await verifyUploadedImage(nextPending);
      else if (typeof response.uploadUrl === 'string') await uploadAndVerify(nextPending, image, response.uploadUrl);
      else await beginUploadAttempt(nextPending, image);
    } catch (cause) {
      setPhase('interrupted');
      setError(errorMessage(cause));
    }
  }

  async function uploadAndVerify(active: PendingUpload, image: File, uploadUrl: string) {
    setPhase('uploading');
    setProgress(0);
    try {
      await directUpload(uploadUrl, image, setProgress);
    } catch {
      setPhase('interrupted');
      setError('Upload interrupted. Resume against the same reservation when ready.');
      return;
    }
    setProgress(100);
    setPhase('verifying');
    await verifyUploadedImage(active);
  }

  async function verifyUploadedImage(active: PendingUpload) {
    const verifyCommandKey = active.verifyCommandKey || commandKey('verify-image');
    const commandPending = { ...active, verifyCommandKey };
    setPending(commandPending);
    storePending(commandPending, scopedPendingStorageKey);
    try {
      const response = await jsonRequest(`/api/media-upload-reservations/${encodeURIComponent(active.reservation.id)}/verify`, {
        method: 'POST',
        body: JSON.stringify({ commandKey: verifyCommandKey }),
      });
      const verifiedAsset = response.catalogueAsset as MediaCatalogueItem | null;
      if (!verifiedAsset) throw new Error('Verified image is not Association-Ready');
      const verifiedPending = { ...active, reservation: { ...active.reservation, status: 'verified' }, verifyCommandKey: undefined, catalogueAsset: verifiedAsset };
      setAsset(verifiedAsset);
      setPreview(response.preview as Preview);
      setPending(verifiedPending);
      if (compact && uploadScope) storePending(verifiedPending, scopedPendingStorageKey);
      await completeAttachment(verifiedPending, verifiedAsset);
    } catch (cause) {
      const nextPending = cause instanceof MediaCommandResponseError && cause.status < 500
        ? { ...active, verifyCommandKey: undefined }
        : commandPending;
      setPending(nextPending);
      storePending(nextPending, scopedPendingStorageKey);
      setPhase('interrupted');
      setError(errorMessage(cause));
    }
  }

  async function completeAttachment(active: PendingUpload, verifiedAsset: MediaCatalogueItem) {
    if (!compact || !uploadScope) {
      sessionStorage.removeItem(scopedPendingStorageKey);
      if (compact) {
        setOpen(false);
        setPending(null);
        setFile(null);
        setPhase('idle');
      } else setPhase('ready');
      await onComplete(verifiedAsset);
      return;
    }
    if (attachingRef.current) return;
    attachingRef.current = true;
    setError(null);
    setPhase('verifying');
    try {
      await onComplete(verifiedAsset);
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
      setError(`The image is uploaded, but it could not be attached. Retry attaching it. ${errorMessage(cause)}`);
    } finally {
      attachingRef.current = false;
    }
  }

  async function dismissUpload() {
    if (!pending) return;
    const active = { ...pending, dismissCommandKey: pending.dismissCommandKey || commandKey('dismiss-image-upload') };
    setPending(active);
    storePending(active, scopedPendingStorageKey);
    try {
      await jsonRequest(`/api/media-upload-reservations/${encodeURIComponent(active.reservation.id)}/dismissals`, {
        method: 'POST',
        body: JSON.stringify({ commandKey: active.dismissCommandKey }),
      });
      sessionStorage.removeItem(scopedPendingStorageKey);
      setPending(null);
      setFile(null);
      setProgress(0);
      setPhase('idle');
      setError(null);
    } catch (cause) {
      setPhase('interrupted');
      setError(errorMessage(cause));
    }
  }

  return (
    <div>
      <button type="button" disabled={!online} onClick={() => setOpen((value) => !value)} className="rounded-lg bg-coach-accent px-4 py-2 font-semibold text-white transition-colors hover:bg-coach-accent-hover disabled:cursor-not-allowed disabled:bg-slate-400">
        Upload image
      </button>
      {open && (
        <section aria-label="Upload private image" className={compact ? 'mt-3 w-full max-w-xl rounded-xl border border-coach-border bg-coach-card p-4' : 'mt-4 rounded-xl border border-coach-border bg-coach-accent-soft p-5'}>
          <h2 className={compact ? 'font-bold text-slate-900' : 'text-xl font-bold text-slate-900'}>{compact ? 'Add an image' : 'Upload a private image'}</h2>
          <p className="mt-1 text-sm text-slate-600">{compact ? 'Choose an image, then start the upload. Maximum size: 10 MB.' : 'PNG, JPEG, GIF, WebP, SVG, AVIF, or HEIC · 10 MB maximum'}</p>
          <form onSubmit={startUpload} className={compact ? 'mt-3 grid gap-3' : 'mt-4 grid gap-4 md:grid-cols-2'}>
            <label className="text-sm font-medium text-slate-800">Image file
              <input type="file" accept="image/png,image/jpeg,image/gif,image/webp,image/svg+xml,image/avif,image/heic" disabled={!online || ['reserving', 'uploading', 'verifying'].includes(phase)} onChange={(event) => { const selected = event.target.files?.[0] || null; setFile(selected); if (compact && selected && !title.trim()) setTitle(filenameTitle(selected.name)); }} className="mt-1 block w-full" />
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
            <div className={`${compact ? '' : 'md:col-span-2'} flex flex-wrap items-center gap-3`}>
              {!pending && <button type="submit" disabled={!online || phase !== 'idle'} className="rounded bg-coach-accent px-4 py-2 font-semibold text-white transition-colors hover:bg-coach-accent-hover disabled:bg-slate-400">Start upload</button>}
              {pending && phase === 'interrupted' && <button type="button" disabled={!online || (!pending.catalogueAsset && !file)} onClick={() => void resumeUpload()} className="rounded bg-coach-accent px-4 py-2 font-semibold text-white transition-colors hover:bg-coach-accent-hover disabled:bg-slate-400">{pending.catalogueAsset ? 'Retry attaching image' : 'Resume upload'}</button>}
              {pending && phase === 'interrupted' && <button type="button" disabled={!online} onClick={() => void dismissUpload()} className="rounded border border-slate-400 bg-white px-4 py-2 font-semibold text-slate-800 disabled:opacity-50">Dismiss upload</button>}
              {pending && !compact && <span className="text-xs text-slate-600">Reservation {pending.reservation.id}</span>}
            </div>
          </form>
          {['uploading', 'verifying', 'ready'].includes(phase) && (
            <div className="mt-4">
              <progress value={progress} max={100} className="w-full" aria-label="Image upload progress" />
              <p className="text-sm text-slate-700">{phase === 'ready' ? 'Upload complete · 100%' : phase === 'verifying' ? `Upload complete · ${compact ? 'checking image' : 'verifying provider facts'}` : `Uploading · ${progress}%`}</p>
            </div>
          )}
          {error && <p role="alert" className="mt-3 text-sm font-medium text-red-700">{error}</p>}
          {phase === 'ready' && asset && preview && (
            <div role="status" className="mt-4 rounded-lg bg-emerald-50 p-4 text-emerald-900">
              <p className="font-bold">{compact ? 'Image ready' : 'Private image ready'}</p>
              <img src={preview.url} alt={`Private preview for ${asset.title}`} className="mt-3 max-h-72 rounded object-contain" />
              <p className="mt-2 text-xs">Preview expires in about 4 hours.</p>
            </div>
          )}
        </section>
      )}
    </div>
  );
}

async function jsonRequest(url: string, init: RequestInit) {
  const response = await fetch(url, { ...init, headers: { 'Content-Type': 'application/json', ...init.headers } });
  const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok) throw new MediaCommandResponseError(response.status, typeof payload.error === 'string' ? payload.error : 'Media upload request failed');
  return payload;
}

class MediaCommandResponseError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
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

function directUpload(uploadUrl: string, file: File, onProgress: (progress: number) => void) {
  return new Promise<void>((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('POST', uploadUrl);
    request.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(Math.round(event.loaded / event.total * 100));
    };
    request.onerror = () => reject(new Error('Upload interrupted'));
    request.onload = () => request.status >= 200 && request.status < 300 ? resolve() : reject(new Error('Upload interrupted'));
    const body = new FormData();
    body.set('file', file);
    request.send(body);
  });
}

function validateFile(file: File, title: string) {
  if (!title.trim()) return 'An internal title is required.';
  if (!supportedTypes.has(file.type)) return 'Choose a supported image format.';
  if (file.size > maxImageBytes) return 'Images must be 10 MB or smaller.';
  if (!file.size) return 'Image file is empty.';
  return null;
}

function commandKey(action: string) {
  return `command:${action}:${crypto.randomUUID()}`;
}

function errorMessage(cause: unknown) {
  return cause instanceof Error ? cause.message : 'Media upload request failed';
}
