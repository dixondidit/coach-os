import {
  forwardRef,
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  mountMovementViewer,
  type CaptureSnapshotOptions,
  type FrameState,
  type MotionEntry,
  type MotionManifest,
  type MovementViewer,
} from 'anatomy-rig-viewer';
import type { CameraPreset } from 'anatomy-rig-viewer/registry';
import {
  ANATOMY_CAMERA_LABELS,
  ANATOMY_CAMERA_PRESETS,
  anatomyRigManifestUrl,
  anatomySeekTime,
  resolveAnatomyPhaseTime,
  type AnatomyDemoSpec,
} from '../../lib/anatomyDemo';
import {
  acquireAnatomyContext,
  releaseAnatomyContext,
  touchAnatomyContext,
} from '../../lib/anatomyWebglPool';
import WorkoutDemoControls from './WorkoutDemoControls';

export type AnatomyRigCanvasHandle = {
  captureSnapshot: (options?: CaptureSnapshotOptions) => Promise<Blob>;
};

type Props = {
  anatomyDemo: AnatomyDemoSpec;
  assetBaseUrl: string;
  workout?: boolean;
  compact?: boolean;
  darkSurface?: boolean;
  title?: string;
  onUnavailable: (reason: string) => void;
  onEvicted: (snapshotDataUrl: string | null) => void;
  onCapturePoster?: (blob: Blob) => void | Promise<void>;
  capturingPoster?: boolean;
};

const SPEED_OPTIONS = [0.5, 0.75, 1, 1.25] as const;

const AnatomyRigCanvas = forwardRef<AnatomyRigCanvasHandle, Props>(function AnatomyRigCanvas(
  {
    anatomyDemo,
    assetBaseUrl,
    workout = false,
    compact = false,
    darkSurface = false,
    title,
    onUnavailable,
    onEvicted,
    onCapturePoster,
    capturingPoster = false,
  },
  ref,
) {
  const instanceId = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const viewerRef = useRef<MovementViewer | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  const onUnavailableRef = useRef(onUnavailable);
  const onEvictedRef = useRef(onEvicted);
  onUnavailableRef.current = onUnavailable;
  onEvictedRef.current = onEvicted;

  const [loading, setLoading] = useState(true);
  const [manifest, setManifest] = useState<MotionManifest | null>(null);
  const [motion, setMotion] = useState<MotionEntry | null>(null);
  const [frame, setFrame] = useState<FrameState | null>(null);
  const [speed, setSpeed] = useState<number>(anatomyDemo.playbackConfig.speed ?? 1);
  const [cameraPreset, setCameraPreset] = useState<CameraPreset>(anatomyDemo.cameraPreset ?? 'three_quarter');
  const [autoMuscles, setAutoMuscles] = useState<boolean>(anatomyDemo.playbackConfig.autoMuscleHighlight ?? true);
  const [manualMuscles, setManualMuscles] = useState<Set<string>>(() => new Set());
  const [pausedByVisibility, setPausedByVisibility] = useState(false);
  const userPausedRef = useRef(false);

  const manifestUrl = useMemo(() => anatomyRigManifestUrl(assetBaseUrl), [assetBaseUrl]);
  const backgroundColor = workout ? '#182337' : '#f5f6f8';

  useImperativeHandle(ref, () => ({
    captureSnapshot: async (options?: CaptureSnapshotOptions) => {
      const viewer = viewerRef.current;
      if (!viewer) throw new Error('3D viewer is not ready yet');
      touchAnatomyContext(instanceId);
      return viewer.captureSnapshot({
        mimeType: 'image/png',
        backgroundColor,
        ...options,
      });
    },
  }), [instanceId, backgroundColor]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || !manifestUrl) {
      onUnavailableRef.current('Missing manifest URL');
      return;
    }

    let canceled = false;
    let unsubscribeFrame: (() => void) | undefined;
    setLoading(true);
    userPausedRef.current = anatomyDemo.playbackConfig.autoPlay === false;

    const releaseSlot = acquireAnatomyContext(instanceId, () => {
      if (canceled) return;
      canceled = true;
      let snapshotDataUrl: string | null = null;
      const activeViewer = viewerRef.current;
      if (activeViewer) {
        try {
          snapshotDataUrl = activeViewer.captureSnapshotDataUrl({
            mimeType: 'image/png',
            width: 640,
            height: 480,
            backgroundColor,
          });
        } catch {
          snapshotDataUrl = null;
        }
        try {
          unsubscribeFrame?.();
          activeViewer.dispose();
        } catch {
          // Best-effort disposal during eviction.
        }
        viewerRef.current = null;
      }
      onEvictedRef.current(snapshotDataUrl);
    });

    void (async () => {
      try {
        const mounted = await mountMovementViewer(stage, {
          manifestUrl,
          assetBaseUrl,
          initialMotion: anatomyDemo.motionId,
          initialPreset: anatomyDemo.cameraPreset ?? 'three_quarter',
          theme: workout ? 'dark' : 'style-a2',
          backgroundColor,
          autoPlay: false,
          showFloor: anatomyDemo.playbackConfig.showFloor ?? true,
          showGrid: anatomyDemo.playbackConfig.showGrid ?? true,
          showProps: anatomyDemo.playbackConfig.showProps ?? true,
          onFrame: (nextState) => {
            if (!canceled) setFrame(nextState);
          },
        });
        if (canceled) {
          mounted.unsubscribeFrame?.();
          mounted.viewer.dispose();
          return;
        }
        unsubscribeFrame = mounted.unsubscribeFrame;
        viewerRef.current = mounted.viewer;
        setManifest(mounted.manifest);
        setMotion(mounted.motion);

        if (!mounted.motion || mounted.motion.id !== anatomyDemo.motionId) {
          throw new Error(`Motion "${anatomyDemo.motionId}" is missing from the manifest`);
        }

        const initialSpeed = anatomyDemo.playbackConfig.speed ?? 1;
        mounted.viewer.setSpeed(initialSpeed);
        setSpeed(initialSpeed);

        const autoHighlight = anatomyDemo.playbackConfig.autoMuscleHighlight ?? true;
        mounted.viewer.setAutoMuscleHighlight(autoHighlight);
        setAutoMuscles(autoHighlight);

        const phaseTime = resolveAnatomyPhaseTime(mounted.motion, anatomyDemo.defaultPhase);
        if (phaseTime !== null) {
          mounted.viewer.seek(anatomySeekTime(phaseTime, mounted.motion.duration_s));
        }

        const preset = anatomyDemo.cameraPreset ?? mounted.motion.recommended_views[0] ?? 'three_quarter';
        mounted.viewer.setCameraPreset(preset, true);
        setCameraPreset(preset);

        const initialState = mounted.viewer.getFrameState();
        if (initialState) setFrame(initialState);

        const wantsAutoPlay = anatomyDemo.playbackConfig.autoPlay ?? true;
        if (wantsAutoPlay && typeof document !== 'undefined' && !document.hidden) {
          mounted.viewer.play();
        }
        setLoading(false);
      } catch (error) {
        if (canceled) return;
        canceled = true;
        releaseAnatomyContext(instanceId);
        onUnavailableRef.current(error instanceof Error ? error.message : 'Unable to load 3D anatomy clip');
      }
    })();

    cleanupRef.current = () => {
      canceled = true;
      releaseSlot();
      unsubscribeFrame?.();
      if (viewerRef.current) {
        try {
          viewerRef.current.dispose();
        } catch {
          // Ignore unmount dispose errors.
        }
        viewerRef.current = null;
      }
    };

    return () => {
      cleanupRef.current?.();
      cleanupRef.current = null;
    };
  }, [
    instanceId,
    manifestUrl,
    assetBaseUrl,
    workout,
    backgroundColor,
    anatomyDemo.motionId,
    anatomyDemo.cameraPreset,
    anatomyDemo.defaultPhase,
    anatomyDemo.playbackConfig.autoPlay,
    anatomyDemo.playbackConfig.speed,
    anatomyDemo.playbackConfig.showFloor,
    anatomyDemo.playbackConfig.showGrid,
    anatomyDemo.playbackConfig.showProps,
    anatomyDemo.playbackConfig.autoMuscleHighlight,
  ]);

  useEffect(() => {
    const root = rootRef.current;
    if (!root || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        const viewer = viewerRef.current;
        if (!viewer) return;
        const visible = entries.some((entry) => entry.isIntersecting);
        if (!visible && viewer.isPlaying()) {
          viewer.pause();
          setPausedByVisibility(true);
        } else if (visible && pausedByVisibility && !userPausedRef.current) {
          viewer.play();
          setPausedByVisibility(false);
        }
      },
      { threshold: 0.05 },
    );
    observer.observe(root);
    return () => observer.disconnect();
  }, [pausedByVisibility]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibility = () => {
      const viewer = viewerRef.current;
      if (!viewer) return;
      if (document.hidden && viewer.isPlaying()) {
        viewer.pause();
        setPausedByVisibility(true);
      } else if (!document.hidden && pausedByVisibility && !userPausedRef.current) {
        viewer.play();
        setPausedByVisibility(false);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [pausedByVisibility]);

  const muscleLabelById = useMemo(() => {
    const map = new Map<string, string>();
    for (const zone of manifest?.muscle_zones ?? []) {
      map.set(zone.id, zone.label);
    }
    return map;
  }, [manifest]);

  const speedOptions = useMemo(() => {
    const rates = new Set<number>(SPEED_OPTIONS);
    rates.add(anatomyDemo.playbackConfig.speed ?? 1);
    return [...rates].sort((a, b) => a - b);
  }, [anatomyDemo.playbackConfig.speed]);

  const availableViews = useMemo(() => {
    const base = motion?.recommended_views?.length
      ? [...motion.recommended_views]
      : [...ANATOMY_CAMERA_PRESETS];
    if (!base.includes(cameraPreset)) base.unshift(cameraPreset);
    return compact ? base.slice(0, 4) : ANATOMY_CAMERA_PRESETS;
  }, [motion, cameraPreset, compact]);

  const togglePlay = () => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    touchAnatomyContext(instanceId);
    const nowPlaying = viewer.togglePlay();
    userPausedRef.current = !nowPlaying;
    setPausedByVisibility(false);
    const nextState = viewer.getFrameState();
    if (nextState) setFrame(nextState);
  };

  const pauseForReview = () => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    viewer.pause();
    userPausedRef.current = true;
    setPausedByVisibility(false);
  };

  const handleSeek = (nextTime: number) => {
    const viewer = viewerRef.current;
    if (!viewer || !motion) return;
    touchAnatomyContext(instanceId);
    if (workout) pauseForReview();
    viewer.seek(anatomySeekTime(nextTime, motion.duration_s));
    const nextState = viewer.getFrameState();
    if (nextState) setFrame(nextState);
  };

  const handleSpeed = (nextSpeed: number) => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    touchAnatomyContext(instanceId);
    viewer.setSpeed(nextSpeed);
    setSpeed(nextSpeed);
  };

  const handleCamera = (preset: CameraPreset) => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    touchAnatomyContext(instanceId);
    viewer.setCameraPreset(preset);
    setCameraPreset(preset);
  };

  const handleToggleAutoMuscles = () => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    touchAnatomyContext(instanceId);
    const next = !autoMuscles;
    viewer.setAutoMuscleHighlight(next);
    setAutoMuscles(next);
  };

  const handleToggleMuscle = (muscleId: string) => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    touchAnatomyContext(instanceId);
    viewer.toggleManualMuscle(muscleId);
    setManualMuscles((prev) => {
      const next = new Set(prev);
      if (next.has(muscleId)) next.delete(muscleId);
      else next.add(muscleId);
      return next;
    });
  };

  const handleClearMuscles = () => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    touchAnatomyContext(instanceId);
    viewer.clearManualMuscles();
    setManualMuscles(new Set());
  };

  const duration = frame?.duration || motion?.duration_s || 0;
  const currentTime = frame?.time ?? 0;
  const isPlaying = frame?.playing ?? false;
  const surfacePanel = darkSurface
    ? 'border-slate-700 bg-slate-900/95 text-slate-100'
    : 'border-dash-line bg-white text-dash-ink';
  const controlMuted = darkSurface ? 'text-slate-300' : 'text-dash-muted';
  const pillInactive = darkSurface
    ? 'border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700'
    : 'border-dash-line bg-dash-ground text-dash-ink hover:bg-dash-line-soft';

  const primaryMuscles = motion?.muscles.primary ?? [];
  const secondaryMuscles = motion?.muscles.secondary ?? [];

  const hasMuscles = primaryMuscles.length > 0 || secondaryMuscles.length > 0;
  const renderMuscles = () => (
    <div className={`flex flex-wrap items-center gap-1.5 ${workout ? '[&>button]:min-h-11 [&>button]:text-xs' : ''}`} role="group" aria-label="Highlighted muscles">
      <button
        type="button"
        aria-pressed={autoMuscles}
        onClick={handleToggleAutoMuscles}
        className={`rounded-md border px-2 py-0.5 text-[11px] font-semibold transition-colors ${
          autoMuscles
            ? 'border-dash-accent bg-dash-accent-tint text-dash-accent'
            : pillInactive
        }`}
      >
        Auto muscles: {autoMuscles ? 'On' : 'Off'}
      </button>
      {primaryMuscles.map((id) => {
        const active = manualMuscles.has(id) || (autoMuscles && (frame?.primaryMuscles.includes(id) ?? false));
        return (
          <button
            key={id}
            type="button"
            aria-pressed={manualMuscles.has(id)}
            onClick={() => handleToggleMuscle(id)}
            className={`rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors ${
              active
                ? 'border-dash-accent bg-dash-accent/15 text-dash-accent'
                : pillInactive
            }`}
          >
            {muscleLabelById.get(id) ?? id}
          </button>
        );
      })}
      {secondaryMuscles.map((id) => {
        const active = manualMuscles.has(id) || (autoMuscles && (frame?.secondaryMuscles.includes(id) ?? false));
        return (
          <button
            key={id}
            type="button"
            aria-pressed={manualMuscles.has(id)}
            onClick={() => handleToggleMuscle(id)}
            className={`rounded-full border px-2 py-0.5 text-[11px] transition-colors ${
              active
                ? 'border-[#6d8fe0] bg-[#6d8fe0]/15 text-dash-ink'
                : pillInactive
            }`}
          >
            {muscleLabelById.get(id) ?? id}
          </button>
        );
      })}
      {manualMuscles.size > 0 && (
        <button
          type="button"
          onClick={handleClearMuscles}
          className={`text-[11px] font-semibold underline ${controlMuted}`}
        >
          Clear
        </button>
      )}
    </div>
  );

  const scrubber = (
    <>
      <input
        type="range"
        aria-label="Scrub 3D animation"
        min={0}
        max={Math.max(0.1, duration)}
        step={0.05}
        value={Math.min(currentTime, Math.max(0.1, duration))}
        onChange={(event) => handleSeek(Number(event.target.value))}
        className={`flex-1 accent-dash-accent ${workout ? 'h-8 min-w-0' : 'min-w-[110px]'}`}
      />
      <span className={`tabular-nums text-[11px] font-medium ${controlMuted}`}>
        {currentTime.toFixed(1)}s / {duration.toFixed(1)}s
      </span>
    </>
  );

  function renderStandardControls() {
    return (
      <div className="space-y-2.5 border-t border-dash-line/60 px-3 py-2.5 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={togglePlay}
            className="inline-flex min-h-9 items-center rounded-lg bg-dash-accent px-3 py-1.5 text-xs font-bold text-white transition-colors hover:bg-dash-accent-deep"
          >
            {isPlaying ? 'Pause' : 'Play'}
          </button>
          {scrubber}
          {!compact && (
            <div className="flex items-center gap-1" role="group" aria-label="Playback speed">
              {speedOptions.map((option) => (
                <button
                  key={option}
                  type="button"
                  aria-pressed={Math.abs(speed - option) < 0.01}
                  onClick={() => handleSpeed(option)}
                  className={`rounded-md border px-2 py-1 text-[11px] font-semibold transition-colors ${
                    Math.abs(speed - option) < 0.01
                      ? 'border-dash-accent bg-dash-accent-tint text-dash-accent'
                      : pillInactive
                  }`}
                >
                  {option}×
                </button>
              ))}
            </div>
          )}
          {onCapturePoster && (
            <button
              type="button"
              disabled={loading || capturingPoster}
              onClick={async () => {
                const viewer = viewerRef.current;
                if (!viewer || loading) return;
                const blob = await viewer.captureSnapshot({
                  mimeType: 'image/png',
                  width: 960,
                  height: 720,
                  backgroundColor,
                });
                await onCapturePoster(blob);
              }}
              className="rounded-md border border-dash-accent bg-dash-accent-tint px-2.5 py-1 text-[11px] font-bold text-dash-accent hover:bg-dash-accent hover:text-white disabled:opacity-40"
            >
              {capturingPoster ? 'Capturing…' : 'Capture poster'}
            </button>
          )}
        </div>

        {/* Camera preset pills */}
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Camera views">
          <span className={`text-[11px] font-semibold ${controlMuted}`}>View:</span>
          {availableViews.map((preset) => (
            <button
              key={preset}
              type="button"
              aria-pressed={cameraPreset === preset}
              onClick={() => handleCamera(preset)}
              className={`rounded-md border px-2 py-1 text-[11px] font-semibold transition-colors ${
                cameraPreset === preset
                  ? 'border-dash-accent bg-dash-accent text-white'
                  : pillInactive
              }`}
            >
              {ANATOMY_CAMERA_LABELS[preset]}
            </button>
          ))}
        </div>

        {/* Phase quick-jump chips */}
        {!compact && motion && motion.phases.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Movement phases">
            <span className={`text-[11px] font-semibold ${controlMuted}`}>Phases:</span>
            {motion.phases.map((phase) => {
              const active = frame?.phaseLabel === phase.label;
              return (
                <button
                  key={`${phase.t}-${phase.label}`}
                  type="button"
                  aria-pressed={active}
                  onClick={() => handleSeek(phase.t)}
                  className={`rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                    active
                      ? 'border-dash-accent bg-dash-accent-tint font-semibold text-dash-accent'
                      : pillInactive
                  }`}
                >
                  {phase.label}
                </button>
              );
            })}
          </div>
        )}

        {!compact && hasMuscles && renderMuscles()}
      </div>
    );
  }

  return (
    <div
      ref={rootRef}
      data-anatomy-viewer
      data-anatomy-motion={anatomyDemo.motionId}
      className={`overflow-hidden rounded-xl border ${surfacePanel}`}
      onPointerDown={() => touchAnatomyContext(instanceId)}
    >
      <div className={`relative w-full ${compact ? 'h-56 sm:h-64' : 'h-64 sm:h-80'}`} style={{ backgroundColor }}>
        <div
          ref={stageRef}
          aria-label={title ? `${title} 3D anatomy viewer` : `3D anatomy viewer (${anatomyDemo.motionId})`}
          className="h-full w-full"
        />
        {loading && (
          <div className={`pointer-events-none absolute inset-0 flex items-center justify-center text-xs font-semibold ${workout ? 'text-slate-100' : 'bg-[#f5f6f8]/80 text-dash-muted'}`}>
            Loading 3D motion…
          </div>
        )}
        {!workout && frame?.phaseLabel && !loading && (
          <div className="pointer-events-none absolute left-2.5 top-2.5 max-w-[85%] rounded-lg border border-dash-line bg-white/92 px-2.5 py-1 shadow-xs backdrop-blur-xs">
            <p className="text-[11px] font-bold text-dash-ink">{frame.phaseLabel}</p>
            {frame.cue && <p className="text-[11px] leading-snug text-dash-muted">{frame.cue}</p>}
          </div>
        )}
      </div>

      {!workout ? renderStandardControls() : motion && frame && !loading && (
        <WorkoutDemoControls
          motion={motion}
          frame={frame}
          onTogglePlay={togglePlay}
          onPause={pauseForReview}
          onSeek={handleSeek}
          speed={speed}
          speedOptions={speedOptions}
          onSpeed={handleSpeed}
          camera={cameraPreset}
          onCamera={handleCamera}
          scrubber={scrubber}
          renderMuscles={hasMuscles ? renderMuscles : undefined}
        />
      )}
    </div>
  );
});

export default AnatomyRigCanvas;
