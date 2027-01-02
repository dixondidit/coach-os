import { useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { MountedMovementPicker } from 'anatomy-rig-viewer';
import type { MotionRegistry } from 'anatomy-rig-viewer/registry';
import {
  ANATOMY_CAMERA_LABELS,
  ANATOMY_CAMERA_PRESETS,
  anatomyDefaultPhaseForIndex,
  anatomyPhaseIndex,
  anatomyRigAssetBaseUrlFromDocument,
  anatomyRigManifestUrl,
  normalizeAnatomyDemo,
  resolveAnatomyPhaseTime,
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

const SPEED_OPTIONS = [0.25, 0.5, 0.75, 1, 1.25, 1.5] as const;

export default function AnatomyDemoDrawer({
  exerciseStableId,
  exerciseName,
  anatomyDemo,
  onClose,
  onStage,
}: Props) {
  const initial = useMemo(() => normalizeAnatomyDemo(anatomyDemo), [anatomyDemo]);
  const [motionId, setMotionId] = useState(initial?.motionId ?? '');
  // An exercise without a clip opens straight on the picker.
  const [picking, setPicking] = useState(!initial);
  const [pickerAttempt, setPickerAttempt] = useState(0);
  const [pickerReady, setPickerReady] = useState(false);
  const [pickerError, setPickerError] = useState<string | null>(null);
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
  const [capturingPoster, setCapturingPoster] = useState(false);
  const [posterStatus, setPosterStatus] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const playerRef = useRef<AnatomyRigPlayerHandle>(null);
  const pickerHostRef = useRef<HTMLDivElement>(null);
  const changeClipRef = useRef<HTMLButtonElement>(null);
  const hasPicked = useRef(false);

  const assetBaseUrl = useMemo(() => anatomyRigAssetBaseUrlFromDocument(), []);

  useEffect(() => {
    if (!assetBaseUrl) return;
    let active = true;
    void loadAnatomyRegistry(assetBaseUrl)
      .then((loaded) => { if (active) setRegistry(loaded); })
      .catch(() => undefined);
    return () => { active = false; };
  }, [assetBaseUrl]);

  useEffect(() => {
    if (!picking) {
      // Back from the picker: put focus where the choice now shows.
      if (hasPicked.current) changeClipRef.current?.focus();
      return;
    }
    hasPicked.current = true;
    const container = pickerHostRef.current;
    const manifestUrl = anatomyRigManifestUrl(assetBaseUrl);
    if (!container) return;
    if (!manifestUrl) {
      setPickerError('3D assets are not configured for this site');
      return;
    }
    let active = true;
    let mounted: MountedMovementPicker | null = null;
    setPickerReady(false);
    setPickerError(null);
    void Promise.all([import('anatomy-rig-viewer'), loadAnatomyRegistry(assetBaseUrl)])
      .then(([viewer, loaded]) => {
        if (!active) return null;
        const current = motionId ? loaded.getMotion(motionId) : undefined;
        const startTime = current ? resolveAnatomyPhaseTime(current, defaultPhase) : null;
        const pickerSpeeds: readonly number[] = viewer.MOVEMENT_PICKER_SPEEDS;
        // The picker draws its own header and loading line as soon as it is called.
        setPickerReady(true);
        return viewer.mountMovementPicker(container, {
          manifestUrl,
          assetBaseUrl,
          exercise: exerciseName.trim() || undefined,
          // Coach OS pages are dark (`html[data-workspace]`).
          theme: 'dark',
          // The drawer already fills a phone screen, so the picker fills the drawer.
          layout: 'inline',
          initial: current
            ? {
                motionId,
                cameraPreset: cameraPreset || undefined,
                startPhase: startTime === null ? 0 : anatomyPhaseIndex(current.phases, startTime),
                speed,
              }
            : undefined,
          onChoose: (choice) => {
            setMotionId(choice.motionId);
            setCameraPreset(choice.cameraPreset);
            setDefaultPhase(anatomyDefaultPhaseForIndex(choice.motion.phases, choice.startPhase) ?? '');
            // The picker offers fewer speeds. A saved speed it cannot show comes back as 1.
            if (pickerSpeeds.includes(speed) || choice.speed !== 1) setSpeed(choice.speed);
            setError(null);
            setPicking(false);
          },
          // The picker's own listeners are outside React, which would apply this a frame late.
          // The library card moves focus on the next frame and needs the dialog closed by then.
          onClose: () => flushSync(leavePicker),
        });
      })
      .then((picker) => {
        if (!picker) return;
        if (!active) {
          picker.destroy();
          return;
        }
        mounted = picker;
        container.focus({ preventScroll: true });
      })
      .catch((cause) => {
        if (!active) return;
        setPickerReady(false);
        setPickerError(cause instanceof Error ? cause.message : 'Unable to load the 3D clip library.');
      });
    return () => {
      active = false;
      mounted?.destroy();
    };
  }, [picking, pickerAttempt]);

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

  const selectedMotion = useMemo(
    () => (registry && motionId ? registry.getMotion(motionId) ?? null : null),
    [motionId, registry],
  );

  const draftSpec = useMemo<AnatomyDemoSpec | null>(() => {
    if (!motionId) return null;
    return normalizeAnatomyDemo({
      motionId,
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
  }, [autoMuscleHighlight, autoPlay, cameraPreset, coachVideoFirst, defaultPhase, motionId, posterAssetStableId, speed]);

  const isDirty = serializeAnatomyDemo(draftSpec) !== serializeAnatomyDemo(initial);

  /** Closing the picker returns to the clip already chosen, or closes the drawer when there is none. */
  function leavePicker() {
    if (motionId) setPicking(false);
    else onClose();
  }

  async function handleCapturePoster(blob: Blob) {
    if (capturingPoster) return;
    setCapturingPoster(true);
    setError(null);
    setPosterStatus('Preparing poster upload…');
    try {
      const safeName = (motionId || exerciseStableId).replace(/[^a-z0-9_-]+/gi, '-');
      const file = new File([blob], `${safeName}-anatomy-poster.png`, { type: 'image/png' });
      const contentFingerprint = await fingerprintMediaFile(file);
      const title = `${exerciseName.trim() || motionId} 3D Poster`.slice(0, 200);
      setPosterStatus('Reserving media asset…');
      const reservationPayload = await jsonRequest('/api/media-upload-reservations', {
        method: 'POST',
        body: JSON.stringify({
          commandKey: `command:anatomy-poster:${crypto.randomUUID()}`,
          filename: file.name,
          contentType: file.type,
          sizeBytes: file.size,
          title,
          description: `3D anatomy poster (${motionId})`,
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
    if (!draftSpec) return;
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

  if (picking) {
    return (
      <CoachDialog
        open
        variant="drawer"
        onClose={leavePicker}
        aria-label={`3D Anatomy Demo for ${exerciseName}`}
        className="w-[min(1000px,100vw)]"
      >
        {!pickerReady && (
          <div className="flex items-center justify-between gap-3 border-b border-coach-border px-5 py-4">
            {pickerError ? (
              <p role="alert" className="text-sm font-semibold text-red-800">Could not load 3D clips: {pickerError}</p>
            ) : (
              <p role="status" className="text-sm text-coach-muted">Loading 3D clips…</p>
            )}
            <div className="flex flex-none gap-2">
              {pickerError && assetBaseUrl && (
                <button
                  type="button"
                  onClick={() => setPickerAttempt((attempt) => attempt + 1)}
                  className="min-h-11 rounded-lg border border-coach-border px-3 text-sm font-bold text-coach-ink hover:bg-coach-surface"
                >
                  Try again
                </button>
              )}
              <button
                type="button"
                onClick={leavePicker}
                className="min-h-11 rounded-lg border border-coach-border px-3 text-sm font-bold text-coach-ink hover:bg-coach-surface"
              >
                Close
              </button>
            </div>
          </div>
        )}
        <div
          ref={pickerHostRef}
          tabIndex={-1}
          role="group"
          aria-label="3D clip picker"
          className="grid min-h-0 flex-1 outline-none"
          onKeyDownCapture={(event) => {
            // The picker and the dialog both close on Escape. Answer once, here.
            if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
            event.preventDefault();
            event.stopPropagation();
            leavePicker();
          }}
        />
      </CoachDialog>
    );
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

        <section aria-label="3D clip" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50 p-4">
          <div className="min-w-0 flex-1 basis-56">
            <p className="text-xs font-bold uppercase tracking-wide text-slate-600">3D clip</p>
            <p className="mt-1 text-sm font-bold text-coach-ink">{selectedMotion?.name ?? motionId}</p>
            {selectedMotion?.description && (
              <p className="mt-1 text-xs text-slate-600">{selectedMotion.description}</p>
            )}
          </div>
          <button
            ref={changeClipRef}
            type="button"
            disabled={saving || capturingPoster}
            onClick={() => setPicking(true)}
            className="min-h-11 rounded-lg border border-coach-border bg-white px-4 text-sm font-bold text-coach-ink hover:bg-coach-surface disabled:opacity-50"
          >
            Change clip
          </button>
        </section>

        <section aria-label="3D viewer preview" className="space-y-2">
          {draftSpec && (
            <AnatomyRigPlayer
              ref={playerRef}
              anatomyDemo={draftSpec}
              assetBaseUrl={assetBaseUrl || undefined}
              posterUrl={posterUrl}
              title={exerciseName || selectedMotion?.name || draftSpec.motionId}
              onCapturePoster={handleCapturePoster}
              capturingPoster={capturingPoster}
            />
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
                {selectedMotion.phases.map((phase, index) => {
                  const saved = anatomyDefaultPhaseForIndex(selectedMotion.phases, index);
                  return saved && (
                    <option key={index} value={saved}>
                      {phase.label} ({phase.t.toFixed(1)} s)
                    </option>
                  );
                })}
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
          {(initial || motionId) && (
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
