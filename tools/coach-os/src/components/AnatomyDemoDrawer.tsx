import { useEffect, useMemo, useRef, useState } from 'react';
import { isMotionSlug, type MotionEntry, type MotionRegistry } from 'anatomy-rig-viewer/registry';
import {
  ANATOMY_CAMERA_LABELS,
  ANATOMY_CAMERA_PRESETS,
  anatomyRigAssetBaseUrlFromDocument,
  normalizeAnatomyDemo,
  offeredAnatomyMotions,
  serializeAnatomyDemo,
  type AnatomyCameraPreset,
  type AnatomyDemoSpec,
} from '../../../../src/lib/anatomyDemo';
import { loadAnatomyRegistry } from '../../../../src/lib/anatomyManifestCache';
import AnatomyRigPlayer, { type AnatomyRigPlayerHandle } from '../../../../src/components/anatomy/AnatomyRigPlayer';
import { fingerprintMediaFile } from '../lib/mediaFileFingerprint';
import { thumbnailDelivery } from '../lib/thumbnailDelivery';
import CoachDialog from './CoachDialog';

type Props = {
  exerciseStableId: string;
  exerciseName: string;
  anatomyDemo: AnatomyDemoSpec | null;
  onClose: () => void;
  onStage: (anatomyDemo: AnatomyDemoSpec | null) => Promise<void>;
};

const SPEED_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5] as const;

export default function AnatomyDemoDrawer({
  exerciseStableId,
  exerciseName,
  anatomyDemo,
  onClose,
  onStage,
}: Props) {
  const initial = useMemo(() => normalizeAnatomyDemo(anatomyDemo), [anatomyDemo]);
  const [motionId, setMotionId] = useState(initial?.motionId ?? '');
  const [motionSearch, setMotionSearch] = useState('');
  const [cameraPreset, setCameraPreset] = useState<AnatomyCameraPreset | ''>(initial?.cameraPreset ?? '');
  const [defaultPhase, setDefaultPhase] = useState(initial?.defaultPhase ?? '');
  const [speed, setSpeed] = useState<number>(initial?.playbackConfig?.speed ?? 1);
  const [autoPlay, setAutoPlay] = useState<boolean>(initial?.playbackConfig?.autoPlay ?? true);
  const [autoMuscleHighlight, setAutoMuscleHighlight] = useState<boolean>(
    initial?.playbackConfig?.autoMuscleHighlight ?? true,
  );
  const [coachVideoFirst, setCoachVideoFirst] = useState<boolean>(initial?.playbackConfig?.coachVideoFirst ?? false);
  const [posterAssetStableId, setPosterAssetStableId] = useState<string | null>(
    initial?.poster?.mediaAssetStableId ?? null,
  );
  const [posterUrl, setPosterUrl] = useState<string | null>(null);
  const [registry, setRegistry] = useState<MotionRegistry | null>(null);
  const [registryLoading, setRegistryLoading] = useState(false);
  const [registryError, setRegistryError] = useState<string | null>(null);
  const [capturingPoster, setCapturingPoster] = useState(false);
  const [posterStatus, setPosterStatus] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const playerRef = useRef<AnatomyRigPlayerHandle>(null);

  const assetBaseUrl = useMemo(() => anatomyRigAssetBaseUrlFromDocument(), []);

  useEffect(() => {
    if (!assetBaseUrl) return;
    let active = true;
    setRegistryLoading(true);
    setRegistryError(null);
    void loadAnatomyRegistry(assetBaseUrl)
      .then((loaded) => {
        if (!active) return;
        setRegistry(loaded);
        setRegistryLoading(false);
      })
      .catch((cause) => {
        if (!active) return;
        setRegistryError(cause instanceof Error ? cause.message : 'Unable to load motion catalog');
        setRegistryLoading(false);
      });
    return () => { active = false; };
  }, [assetBaseUrl]);

  useEffect(() => {
    if (!posterAssetStableId) {
      setPosterUrl(null);
      return;
    }
    let active = true;
    const cancellation = new AbortController();
    void thumbnailDelivery
      .request(posterAssetStableId, null, cancellation.signal)
      .then((entry) => {
        if (active) setPosterUrl(entry.url);
      })
      .catch(() => {
        if (active) setPosterUrl(null);
      });
    return () => {
      active = false;
      cancellation.abort();
    };
  }, [posterAssetStableId]);

  const offeredMotions = useMemo<MotionEntry[]>(() => {
    const all = registry ? offeredAnatomyMotions(registry.listMotions()) : [];
    return all.sort((left, right) => left.name.localeCompare(right.name));
  }, [registry]);

  const motions = useMemo<MotionEntry[]>(() => {
    const query = motionSearch.trim().toLocaleLowerCase();
    if (!query) return offeredMotions;
    return offeredMotions.filter((motion) =>
      motion.id.toLocaleLowerCase().includes(query)
      || motion.name.toLocaleLowerCase().includes(query)
      || (motion.category ?? '').toLocaleLowerCase().includes(query),
    );
  }, [motionSearch, offeredMotions]);

  const selectedMotion = useMemo(
    () => (registry && motionId ? registry.getMotion(motionId.trim()) ?? null : null),
    [motionId, registry],
  );

  const trimmedMotionId = motionId.trim();
  const validMotionId = isMotionSlug(trimmedMotionId);
  const draftSpec = useMemo<AnatomyDemoSpec | null>(() => {
    if (!validMotionId) return null;
    return normalizeAnatomyDemo({
      motionId: trimmedMotionId,
      cameraPreset: cameraPreset || null,
      defaultPhase: defaultPhase.trim() || null,
      playbackConfig: {
        speed,
        autoPlay,
        autoMuscleHighlight,
        coachVideoFirst,
      },
      poster: posterAssetStableId ? { mediaAssetStableId: posterAssetStableId } : null,
    });
  }, [autoMuscleHighlight, autoPlay, cameraPreset, coachVideoFirst, defaultPhase, posterAssetStableId, speed, trimmedMotionId, validMotionId]);

  const isDirty = serializeAnatomyDemo(draftSpec) !== serializeAnatomyDemo(initial);

  function selectCatalogMotion(nextId: string) {
    setMotionId(nextId);
    setError(null);
    const nextMotion = registry?.getMotion(nextId);
    if (nextMotion) {
      if (!cameraPreset && nextMotion.recommended_views.length > 0) {
        setCameraPreset(nextMotion.recommended_views[0]);
      }
      if (defaultPhase && !nextMotion.phases.some((phase) => phase.label === defaultPhase)) {
        setDefaultPhase('');
      }
    }
  }

  async function handleCapturePoster(blob: Blob) {
    if (capturingPoster) return;
    setCapturingPoster(true);
    setError(null);
    setPosterStatus('Preparing poster upload…');
    try {
      const safeName = (trimmedMotionId || exerciseStableId).replace(/[^a-z0-9_-]+/gi, '-');
      const file = new File([blob], `${safeName}-anatomy-poster.png`, { type: 'image/png' });
      const contentFingerprint = await fingerprintMediaFile(file);
      const title = `${exerciseName.trim() || trimmedMotionId} 3D Poster`.slice(0, 200);
      setPosterStatus('Reserving media asset…');
      const reservationPayload = await jsonRequest('/api/media-upload-reservations', {
        method: 'POST',
        body: JSON.stringify({
          commandKey: `command:anatomy-poster:${crypto.randomUUID()}`,
          filename: file.name,
          contentType: file.type,
          sizeBytes: file.size,
          title,
          description: `3D anatomy poster (${trimmedMotionId})`,
          sourceNote: 'Captured from anatomy-rig-viewer',
          contentFingerprint,
        }),
      });
      const reservation = reservationPayload.reservation as { id: string; status: string };
      let uploadUrl = typeof reservationPayload.uploadUrl === 'string' ? reservationPayload.uploadUrl : null;
      if (!uploadUrl && reservation.status !== 'verified') {
        const attemptPayload = await jsonRequest(
          `/api/media-upload-reservations/${encodeURIComponent(reservation.id)}/upload-attempts`,
          {
            method: 'POST',
            body: JSON.stringify({ commandKey: `command:anatomy-poster-attempt:${crypto.randomUUID()}` }),
          },
        );
        uploadUrl = typeof attemptPayload.uploadUrl === 'string' ? attemptPayload.uploadUrl : null;
      }
      if (uploadUrl) {
        setPosterStatus('Uploading poster image…');
        await uploadPosterFile(uploadUrl, file);
      }
      setPosterStatus('Verifying poster asset…');
      const verifyPayload = await jsonRequest(
        `/api/media-upload-reservations/${encodeURIComponent(reservation.id)}/verify`,
        {
          method: 'POST',
          body: JSON.stringify({ commandKey: `command:anatomy-poster-verify:${crypto.randomUUID()}` }),
        },
      );
      const catalogueAsset = verifyPayload.catalogueAsset as { stableId?: string } | null;
      if (!catalogueAsset?.stableId) {
        throw new Error('Verified poster is missing a catalogue asset reference.');
      }
      setPosterAssetStableId(catalogueAsset.stableId);
      setPosterStatus('Poster captured and ready to stage.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Unable to capture and upload poster.');
      setPosterStatus(null);
    } finally {
      setCapturingPoster(false);
    }
  }

  async function handleStage() {
    if (!trimmedMotionId) {
      setError('Select or enter a 3D motion slug before staging, or click Remove 3D anatomy.');
      return;
    }
    if (!draftSpec) {
      setError('Motion slug must contain only lowercase letters, digits, and hyphens.');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await onStage(draftSpec);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Unable to stage 3D anatomy demo.');
    } finally {
      setSaving(false);
    }
  }

  async function handleRemove() {
    setSaving(true);
    setError(null);
    try {
      await onStage(null);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Unable to remove 3D anatomy demo.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <CoachDialog
      open
      variant="drawer"
      onClose={() => { if (!saving && !capturingPoster) onClose(); }}
      aria-label={`3D Anatomy Demo for ${exerciseName}`}
      className="w-[min(700px,100vw)]"
    >
      <header className="flex items-center justify-between gap-3 border-b border-coach-border px-5 py-4">
        <div className="min-w-0">
          <p className="text-[11px] font-extrabold uppercase tracking-wider text-coach-accent">3D Anatomy Demo</p>
          <h2 className="truncate text-lg font-extrabold text-coach-ink">{exerciseName || 'Exercise'}</h2>
        </div>
        <button
          type="button"
          disabled={saving || capturingPoster}
          onClick={onClose}
          aria-label="Close 3D Anatomy Demo drawer"
          className="rounded-lg border border-coach-border px-3 py-1.5 text-xs font-bold text-coach-ink hover:bg-coach-surface disabled:opacity-50"
        >
          Close
        </button>
      </header>

      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-5">
        {error && (
          <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs font-bold text-red-800">
            {error}
          </p>
        )}

        <section aria-label="3D motion selection" className="space-y-3 rounded-xl border border-slate-200 bg-slate-50 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor={`anatomy-motion-select-${exerciseStableId}`} className="text-xs font-bold uppercase tracking-wide text-slate-600">
              Motion Catalog
            </label>
            {registryLoading && <span className="text-xs text-slate-500">Loading catalog…</span>}
            {registry && <span className="text-xs text-slate-500">{offeredMotions.length} motions available</span>}
          </div>

          {registryError && (
            <p className="rounded border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-900">
              Catalog unavailable ({registryError}). You can still enter a motion slug directly below.
            </p>
          )}

          {registry && (
            <div className="space-y-2">
              <input
                type="search"
                aria-label="Filter 3D motions"
                value={motionSearch}
                onChange={(event) => setMotionSearch(event.target.value)}
                placeholder="Search 3D motions (e.g. squat, hinge, shoulder)…"
                className="w-full rounded-lg border border-coach-border bg-white px-3 py-2 text-sm text-coach-ink"
              />
              <select
                id={`anatomy-motion-select-${exerciseStableId}`}
                value={registry.hasMotion(trimmedMotionId) ? trimmedMotionId : ''}
                onChange={(event) => {
                  if (event.target.value) selectCatalogMotion(event.target.value);
                }}
                className="w-full rounded-lg border border-coach-border bg-white px-3 py-2 text-sm text-coach-ink"
              >
                <option value="">Choose from catalog…</option>
                {motions.map((motion) => (
                  <option key={motion.id} value={motion.id}>
                    {motion.name} ({motion.id})
                  </option>
                ))}
              </select>
            </div>
          )}

          <div>
            <label htmlFor={`anatomy-motion-slug-${exerciseStableId}`} className="block text-xs font-semibold text-slate-600">
              Motion slug
            </label>
            <input
              id={`anatomy-motion-slug-${exerciseStableId}`}
              type="text"
              value={motionId}
              onChange={(event) => { setMotionId(event.target.value.trim().toLowerCase()); setError(null); }}
              placeholder="e.g. barbell-romanian-deadlift"
              className="mt-1 w-full rounded-lg border border-coach-border bg-white px-3 py-2 font-mono text-sm text-coach-ink"
            />
            {selectedMotion?.description && (
              <p className="mt-1.5 text-xs text-slate-600">{selectedMotion.description}</p>
            )}
          </div>
        </section>

        <section aria-label="3D viewer preview" className="space-y-2">
          {draftSpec ? (
            <AnatomyRigPlayer
              ref={playerRef}
              anatomyDemo={draftSpec}
              assetBaseUrl={assetBaseUrl || undefined}
              posterUrl={posterUrl}
              title={exerciseName || selectedMotion?.name || draftSpec.motionId}
              onCapturePoster={handleCapturePoster}
              capturingPoster={capturingPoster}
            />
          ) : (
            <div className="flex aspect-[4/3] items-center justify-center rounded-xl border border-dashed border-slate-300 bg-slate-50 p-6 text-center text-sm font-medium text-slate-500">
              Select a motion above or enter a valid motion slug to preview the 3D anatomy rig.
            </div>
          )}
        </section>

        <section aria-label="View and playback options" className="grid gap-4 rounded-xl border border-slate-200 bg-slate-50 p-4 sm:grid-cols-2">
          <div>
            <label htmlFor={`anatomy-camera-${exerciseStableId}`} className="block text-xs font-bold uppercase tracking-wide text-slate-600">
              Camera preset
            </label>
            <select
              id={`anatomy-camera-${exerciseStableId}`}
              value={cameraPreset}
              onChange={(event) => setCameraPreset(event.target.value as AnatomyCameraPreset | '')}
              className="mt-1 w-full rounded-lg border border-coach-border bg-white px-3 py-2 text-sm text-coach-ink"
            >
              <option value="">Default motion framing</option>
              {ANATOMY_CAMERA_PRESETS.map((preset) => (
                <option key={preset} value={preset}>
                  {ANATOMY_CAMERA_LABELS[preset]}
                  {selectedMotion?.recommended_views.includes(preset) ? ' (Recommended)' : ''}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor={`anatomy-phase-${exerciseStableId}`} className="block text-xs font-bold uppercase tracking-wide text-slate-600">
              Default phase
            </label>
            {selectedMotion && selectedMotion.phases.length > 0 ? (
              <select
                id={`anatomy-phase-${exerciseStableId}`}
                value={defaultPhase}
                onChange={(event) => setDefaultPhase(event.target.value)}
                className="mt-1 w-full rounded-lg border border-coach-border bg-white px-3 py-2 text-sm text-coach-ink"
              >
                <option value="">Start of motion</option>
                {selectedMotion.phases.map((phase) => (
                  <option key={`${phase.t}-${phase.label}`} value={phase.label}>
                    {phase.label}
                  </option>
                ))}
              </select>
            ) : (
              <input
                id={`anatomy-phase-${exerciseStableId}`}
                type="text"
                value={defaultPhase}
                onChange={(event) => setDefaultPhase(event.target.value)}
                placeholder="Optional phase label (e.g. Bottom)"
                maxLength={120}
                className="mt-1 w-full rounded-lg border border-coach-border bg-white px-3 py-2 text-sm text-coach-ink"
              />
            )}
          </div>

          <div>
            <label htmlFor={`anatomy-speed-${exerciseStableId}`} className="block text-xs font-bold uppercase tracking-wide text-slate-600">
              Default playback speed
            </label>
            <select
              id={`anatomy-speed-${exerciseStableId}`}
              value={speed}
              onChange={(event) => setSpeed(Number(event.target.value))}
              className="mt-1 w-full rounded-lg border border-coach-border bg-white px-3 py-2 text-sm text-coach-ink"
            >
              {SPEED_OPTIONS.map((option) => (
                <option key={option} value={option}>{option}x</option>
              ))}
            </select>
          </div>

          <div className="flex flex-col justify-end gap-2">
            <label className="flex items-center gap-2 text-xs font-semibold text-slate-700">
              <input
                type="checkbox"
                checked={autoPlay}
                onChange={(event) => setAutoPlay(event.target.checked)}
              />
              Auto-play motion
            </label>
            <label className="flex items-center gap-2 text-xs font-semibold text-slate-700">
              <input
                type="checkbox"
                checked={autoMuscleHighlight}
                onChange={(event) => setAutoMuscleHighlight(event.target.checked)}
              />
              Highlight active muscles automatically
            </label>
            <label className="flex items-start gap-2 text-xs font-semibold text-slate-700">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={coachVideoFirst}
                onChange={(event) => setCoachVideoFirst(event.target.checked)}
              />
              <span>
                Show my video before the 3D figure
                <span className="block font-normal text-slate-500">Clients see 3D first unless this is on.</span>
              </span>
            </label>
          </div>
        </section>

        <section aria-label="Static poster image" className="space-y-3 rounded-xl border border-slate-200 bg-slate-50 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-xs font-bold uppercase tracking-wide text-slate-600">Static Poster Image (Optional)</p>
              <p className="text-xs text-slate-500">
                Used in print sheets, grid thumbnails, and image markup compare, and in place of the standard 3D picture on workout rows.
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              {draftSpec && (
                <button
                  type="button"
                  disabled={capturingPoster || !assetBaseUrl}
                  onClick={() => {
                    if (!playerRef.current) {
                      setError('3D viewer is not ready to capture a snapshot yet.');
                      return;
                    }
                    void playerRef.current
                      .captureSnapshot({ mimeType: 'image/png', width: 960, height: 720, backgroundColor: '#f8fafc' })
                      .then((blob) => handleCapturePoster(blob))
                      .catch((cause) => setError(cause instanceof Error ? cause.message : 'Unable to capture snapshot.'));
                  }}
                  className="rounded-lg border border-coach-border bg-white px-3 py-1.5 text-xs font-bold text-coach-ink hover:bg-coach-surface disabled:opacity-50"
                >
                  {capturingPoster ? 'Capturing…' : 'Capture poster from 3D view'}
                </button>
              )}
              {posterAssetStableId && (
                <button
                  type="button"
                  disabled={capturingPoster}
                  onClick={() => { setPosterAssetStableId(null); setPosterStatus(null); }}
                  className="rounded-lg border border-red-200 bg-white px-3 py-1.5 text-xs font-bold text-red-700 hover:bg-red-50 disabled:opacity-50"
                >
                  Clear poster
                </button>
              )}
            </div>
          </div>

          {posterStatus && <p role="status" className="text-xs font-semibold text-coach-accent">{posterStatus}</p>}

          {posterAssetStableId ? (
            <div className="flex items-center gap-3">
              {posterUrl ? (
                <img src={posterUrl} alt={`${exerciseName} 3D poster`} className="h-16 w-24 rounded-lg border border-slate-200 bg-white object-cover" />
              ) : (
                <div className="flex h-16 w-24 items-center justify-center rounded-lg border border-slate-200 bg-white text-[11px] font-semibold text-slate-500">
                  Attached
                </div>
              )}
              <p className="font-mono text-xs text-slate-600">{posterAssetStableId}</p>
            </div>
          ) : (
            <p className="text-xs text-slate-500">No poster captured. Workout rows use the standard 3D picture.</p>
          )}
        </section>
      </div>

      <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-coach-border bg-coach-card px-5 py-3">
        <div>
          {(initial || trimmedMotionId) && (
            <button
              type="button"
              disabled={saving || capturingPoster}
              onClick={() => void handleRemove()}
              className="rounded-lg border border-red-200 bg-white px-3 py-2 text-xs font-bold text-red-700 hover:bg-red-50 disabled:opacity-50"
            >
              Remove 3D anatomy
            </button>
          )}
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={saving || capturingPoster}
            onClick={onClose}
            className="rounded-lg border border-coach-border bg-white px-4 py-2 text-xs font-bold text-coach-ink hover:bg-coach-surface disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={saving || capturingPoster || !draftSpec || !isDirty}
            onClick={() => void handleStage()}
            className="rounded-lg bg-coach-accent px-4 py-2 text-xs font-bold text-white transition-colors hover:bg-coach-accent-hover disabled:opacity-40"
          >
            {saving ? 'Staging…' : 'Stage 3D anatomy'}
          </button>
        </div>
      </footer>
    </CoachDialog>
  );
}

async function jsonRequest(url: string, init: RequestInit) {
  const response = await fetch(url, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...init.headers },
  });
  const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok) {
    throw new Error(typeof payload.error === 'string' ? payload.error : 'Poster upload request failed');
  }
  return payload;
}

function uploadPosterFile(uploadUrl: string, file: File): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('POST', uploadUrl);
    request.onerror = () => reject(new Error('Poster upload interrupted'));
    request.onload = () => (request.status >= 200 && request.status < 300 ? resolve() : reject(new Error('Poster upload interrupted')));
    const body = new FormData();
    body.set('file', file);
    request.send(body);
  });
}
