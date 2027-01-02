import {
  forwardRef,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { StepBack, StepForward } from 'lucide-react';
import {
  MovementViewer,
  type CaptureSnapshotOptions,
  type FrameState,
  type MotionEntry,
  type MotionManifest,
  type ShoulderView,
} from 'anatomy-rig-viewer';
import type { CameraPreset, MotionRegistry } from 'anatomy-rig-viewer/registry';
import {
  ANATOMY_CAMERA_LABELS,
  ANATOMY_CAMERA_PRESETS,
  anatomyPhaseIndex,
  anatomySeekTime,
  resolveAnatomyPhaseTime,
  type AnatomyDemoSpec,
} from '../../lib/anatomyDemo';
import {
  acquireAnatomyContext,
  touchAnatomyContext,
} from '../../lib/anatomyWebglPool';
import ShoulderControls from './ShoulderControls';
import WorkoutDemoControls from './WorkoutDemoControls';
import WorkoutDemoFrame from './WorkoutDemoFrame';

export type AnatomyRigCanvasHandle = {
  captureSnapshot: (options?: CaptureSnapshotOptions) => Promise<Blob>;
};

export type AnatomyStage = {
  canvas: HTMLCanvasElement;
  pause: () => void;
  togglePlay: () => void;
  step: (frames: number) => void;
};

export type AnatomyPresentation = {
  controls: HTMLElement | null;
  onStage: (stage: AnatomyStage | null) => void;
  onViewChange: () => void;
};

type Props = {
  anatomyDemo: AnatomyDemoSpec;
  assetBaseUrl: string;
  registry: MotionRegistry | null;
  workout?: boolean;
  compact?: boolean;
  fill?: boolean;
  darkSurface?: boolean;
  title?: string;
  liveSelection?: string;
  presentation?: AnatomyPresentation;
  onPlaybackStarted?: () => void;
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
    registry,
    workout = false,
    compact = false,
    fill = false,
    darkSurface = false,
    title,
    liveSelection,
    presentation,
    onPlaybackStarted,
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
  const onUnavailableRef = useRef(onUnavailable);
  const onEvictedRef = useRef(onEvicted);
  onUnavailableRef.current = onUnavailable;
  onEvictedRef.current = onEvicted;

  // A rejoin can request a fresh receipt for the same playing clip. Keep
  // receipt changes independent of the viewer and motion lifetimes.
  const playback = useRef({ liveSelection, onPlaybackStarted });
  useLayoutEffect(() => {
    playback.current = { liveSelection, onPlaybackStarted };
  }, [liveSelection, onPlaybackStarted]);

  const [loading, setLoading] = useState(true);
  const [manifest, setManifest] = useState<MotionManifest | null>(null);
  const [motion, setMotion] = useState<MotionEntry | null>(null);
  const [frame, setFrame] = useState<FrameState | null>(null);
  const [speed, setSpeed] = useState<number>(anatomyDemo.playbackConfig.speed ?? 1);
  const [cameraPreset, setCameraPreset] = useState<CameraPreset>(anatomyDemo.cameraPreset ?? 'three_quarter');
  const shoulderRequest = useRef(0);
  const [shoulder, setShoulder] = useState<ShoulderView | null>(null);
  // The viewer restores the original camera when the close-up ends.
  const [shoulderPreset, setShoulderPreset] = useState<CameraPreset | null>(null);
  const selectedPreset = shoulder ? shoulderPreset : cameraPreset;
  const [shoulderError, setShoulderError] = useState(false);
  const [autoMuscles, setAutoMuscles] = useState<boolean>(anatomyDemo.playbackConfig.autoMuscleHighlight ?? true);
  const [manualMuscles, setManualMuscles] = useState<Set<string>>(() => new Set());
  const inView = useRef(true);
  const pausedByVisibility = useRef(false);
  const userPausedRef = useRef(false);

  const live = Boolean(liveSelection);
  const darkStage = workout || live || !!presentation;
  const backgroundColor = darkStage ? '#182337' : '#f5f6f8';

  useImperativeHandle(ref, () => ({
    captureSnapshot: async (options?: CaptureSnapshotOptions) => {
      const viewer = viewerRef.current;
      if (!viewer || loading) throw new Error('3D viewer is not ready yet');
      touchAnatomyContext(instanceId);
      return viewer.captureSnapshot({
        mimeType: 'image/png',
        backgroundColor,
        ...options,
      });
    },
  }), [instanceId, backgroundColor, loading]);

  // The scene, mask and manifest belong to the mounted viewer. Only the clip
  // changes when a coach switches movements in a call.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || !registry) return;

    let viewer: MovementViewer | undefined;
    function dispose() {
      viewerRef.current = null;
      const current = viewer;
      viewer = undefined;
      try {
        current?.dispose();
      } catch {
        // Eviction still needs to finish if the WebGL context was lost.
      }
    }

    const release = acquireAnatomyContext(instanceId, () => {
      let snapshot: string | null = null;
      try {
        snapshot = viewer?.captureSnapshotDataUrl({
          mimeType: 'image/png', width: 640, height: 480, backgroundColor,
        }) ?? null;
      } catch {
        // The context may already be lost.
      }
      dispose();
      onEvictedRef.current(snapshot);
    });

    const unavailable = (error: unknown) => {
      onUnavailableRef.current(error instanceof Error ? error.message : 'Unable to load 3D anatomy viewer');
    };
    const lost = () => unavailable(new Error('WebGL context lost'));
    stage.addEventListener('webglcontextlost', lost, true);
    try {
      viewer = new MovementViewer(stage, {
        theme: darkStage ? 'dark' : 'style-a2',
        backgroundColor,
        autoPlay: false,
      });
      viewerRef.current = viewer;
      // The viewer takes a URL. Reuse the page's validated manifest without
      // a second network request, including on network-first asset hosts.
      const url = URL.createObjectURL(new Blob([JSON.stringify(registry.manifest)], { type: 'application/json' }));
      void viewer.loadManifest(url, assetBaseUrl).then(
        (loaded) => { if (viewer) setManifest(loaded); },
        (error) => { if (viewer) unavailable(error); },
      ).finally(() => URL.revokeObjectURL(url));
    } catch (error) {
      unavailable(error);
    }

    return () => {
      stage.removeEventListener('webglcontextlost', lost, true);
      release();
      dispose();
    };
  }, [instanceId, registry, assetBaseUrl, darkStage, backgroundColor]);

  // Hide the previous figure before paint. A superseded load must never
  // attach its figure, publish a frame or fail the next selection.
  useLayoutEffect(() => {
    const viewer = viewerRef.current;
    if (!manifest || !viewer || viewer.getManifest() !== manifest) return;
    let canceled = false;
    const isCanceled = () => canceled || viewerRef.current !== viewer;
    let unsubscribe: (() => void) | undefined;
    let paint = 0;
    viewer.pause();
    pausedByVisibility.current = false;
    setLoading(true);
    setShoulder(null);
    setShoulderError(false);
    setMotion(null);
    setFrame(null);
    setManualMuscles(new Set());
    userPausedRef.current = anatomyDemo.playbackConfig.autoPlay === false;

    void (async () => {
      try {
        const motion = await viewer.loadMotion(anatomyDemo.motionId, { isCanceled });
        if (isCanceled()) return;
        setMotion(motion);
        const config = anatomyDemo.playbackConfig;
        viewer.setFloorVisible(config.showFloor ?? true);
        viewer.setGridVisible(config.showGrid ?? true);
        viewer.setPropsVisible(config.showProps ?? true);
        viewer.setSpeed(config.speed ?? 1);
        setSpeed(config.speed ?? 1);
        viewer.clearManualMuscles();
        viewer.setAutoMuscleHighlight(config.autoMuscleHighlight ?? true);
        setAutoMuscles(config.autoMuscleHighlight ?? true);

        const phaseTime = resolveAnatomyPhaseTime(motion, anatomyDemo.defaultPhase);
        if (phaseTime !== null) viewer.seek(anatomySeekTime(phaseTime, motion.duration_s));
        const preset = anatomyDemo.cameraPreset ?? motion.recommended_views[0] ?? 'three_quarter';
        viewer.setCameraPreset(preset, true);
        setCameraPreset(preset);

        const initial = viewer.getFrameState();
        setFrame(initial);
        let revealed = false;
        let reported: string | undefined;
        unsubscribe = viewer.onFrame((nextState) => {
          setFrame(nextState);
          // Subscription immediately emits the last state. Keep the previous
          // canvas hidden until the renderer starts drawing the new figure.
          if (!revealed && nextState !== initial) {
            revealed = true;
            setLoading(false);
          }
          // The viewer emits before rendering, including for seeks. Wait for
          // advancing playback and give the browser a paint before reporting.
          const selection = playback.current.liveSelection;
          if (!selection || reported === selection || paint || !nextState.playing || nextState.time === initial?.time) return;
          paint = requestAnimationFrame(() => {
            paint = 0;
            const stage = stageRef.current;
            if (isCanceled() || document.hidden || !inView.current || !stage?.offsetWidth || !viewer.isPlaying()) return;
            if (getComputedStyle(stage).visibility !== 'visible') return;
            if (selection !== playback.current.liveSelection) return;
            reported = selection;
            playback.current.onPlaybackStarted?.();
          });
        });
        if (!userPausedRef.current) {
          pausedByVisibility.current = document.hidden || !inView.current;
          if (!pausedByVisibility.current) viewer.play();
        }
      } catch (error) {
        if (!isCanceled()) onUnavailableRef.current(error instanceof Error ? error.message : 'Unable to load 3D anatomy clip');
      }
    })();

    return () => {
      canceled = true;
      // Cancel an in-flight atlas import as well as an already open cutaway.
      shoulderRequest.current++;
      void viewer.setShoulderCutaway(null);
      cancelAnimationFrame(paint);
      unsubscribe?.();
    };
  }, [
    manifest,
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
    const syncVisibility = () => {
      const viewer = viewerRef.current;
      if (!viewer) return;
      if (document.hidden || !inView.current) {
        if (viewer.isPlaying()) {
          viewer.pause();
          pausedByVisibility.current = true;
        }
      } else if (pausedByVisibility.current && !userPausedRef.current) {
        viewer.play();
        pausedByVisibility.current = false;
      }
    };
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver((entries) => {
      inView.current = entries.some((entry) => entry.isIntersecting);
      syncVisibility();
    }, { threshold: 0.05 });
    if (rootRef.current) observer?.observe(rootRef.current);
    document.addEventListener('visibilitychange', syncVisibility);
    return () => {
      observer?.disconnect();
      document.removeEventListener('visibilitychange', syncVisibility);
    };
  }, []);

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
    if (!viewer || loading) return;
    touchAnatomyContext(instanceId);
    if (!viewer.isPlaying()) presentation?.onViewChange();
    const nowPlaying = viewer.togglePlay();
    userPausedRef.current = !nowPlaying;
    pausedByVisibility.current = false;
    const nextState = viewer.getFrameState();
    if (nextState) setFrame(nextState);
  };

  const pauseForReview = () => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    viewer.pause();
    userPausedRef.current = true;
    pausedByVisibility.current = false;
  };

  const handleSeek = (nextTime: number) => {
    const viewer = viewerRef.current;
    if (!viewer || !motion) return;
    touchAnatomyContext(instanceId);
    if (workout || presentation) pauseForReview();
    presentation?.onViewChange();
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
    presentation?.onViewChange();
    viewer.setCameraPreset(preset);
    if (shoulder) setShoulderPreset(preset);
    else setCameraPreset(preset);
  };

  const changeShoulder = (view: ShoulderView | null) => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    touchAnatomyContext(instanceId);
    presentation?.onViewChange();
    setShoulderError(false);
    const request = ++shoulderRequest.current;
    if (view?.side !== shoulder?.side) setShoulderPreset(null);
    setShoulder(view);
    void viewer.setShoulderCutaway(view).catch(() => {
      if (request !== shoulderRequest.current || viewer !== viewerRef.current) return;
      void viewer.setShoulderCutaway(null);
      setShoulder(null);
      setShoulderError(true);
    });
  };

  const step = (frames: number) => {
    presentation?.onViewChange();
    pauseForReview();
    viewerRef.current?.stepFrame(frames);
  };

  const onStage = presentation?.onStage;
  useLayoutEffect(() => {
    const viewer = viewerRef.current;
    const canvas = stageRef.current?.querySelector('canvas');
    if (!onStage || loading || !viewer || !canvas || motion?.id !== anatomyDemo.motionId) return;
    onStage({
      canvas, togglePlay, step,
      pause: () => {
        pauseForReview();
        // Stop orbit damping and preset transitions at the pose being marked.
        viewer.restoreCameraView({ ...viewer.getCameraView(), preset: null });
      },
    });
    return () => onStage(null);
  }, [onStage, loading, motion, anatomyDemo.motionId, presentation?.onViewChange]);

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
            data-highlighted={active || undefined}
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
            data-highlighted={active || undefined}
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
          {presentation ? 'Clear muscle highlights' : 'Clear'}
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
        step={presentation ? 'any' : 0.05}
        value={Math.min(currentTime, Math.max(0.1, duration))}
        onChange={(event) => handleSeek(Number(event.target.value))}
        className={`flex-1 accent-dash-accent ${workout || live || presentation ? 'h-8 min-w-0' : 'min-w-[110px]'}`}
      />
      <span className={`tabular-nums text-[11px] font-medium ${controlMuted}`}>
        {currentTime.toFixed(1)}s / {duration.toFixed(1)}s
      </span>
    </>
  );

  function renderStandardControls() {
    return (
      <div className={`px-3 text-xs ${live ? 'space-y-1 py-1.5' : 'space-y-2.5 border-t border-dash-line/60 py-2.5'}`}>
        {presentation && motion && motion.phases.length > 0 ? (
          <div>
            <select aria-label="Movement phase" value={anatomyPhaseIndex(motion.phases, currentTime)}
              onChange={event => handleSeek(motion.phases[Number(event.target.value)].t)}>
              {motion.phases.map((phase, i) => <option key={i} value={i}>{phase.label}</option>)}
            </select>
            <p className="mt-1 h-12 overflow-auto text-[13px] leading-4 text-dash-muted">{frame?.cue}</p>
          </div>
        ) : frame?.phaseLabel && !loading && (
          <div key={frame.phaseLabel} className={live ? 'anatomy-cue' : ''}>
            <p className="text-sm font-bold">{frame.phaseLabel}</p>
            {frame.cue && <p className={`mt-0.5 text-[13px] leading-4 ${controlMuted}`}>{frame.cue}</p>}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {presentation && <button type="button" aria-label="Previous frame" title="Previous frame (,)" onClick={() => step(-1)}><StepBack size={17} /></button>}
          <button
            type="button"
            onClick={togglePlay}
            className="inline-flex min-h-9 items-center rounded-lg bg-dash-accent px-3 py-1.5 text-xs font-bold text-white transition-colors hover:bg-dash-accent-deep"
          >
            {isPlaying ? 'Pause' : 'Play'}
          </button>
          {presentation && <button type="button" aria-label="Next frame" title="Next frame (.)" onClick={() => step(1)}><StepForward size={17} /></button>}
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

        {presentation && <>
          <ShoulderControls view={shoulder} onChange={changeShoulder} onRecenter={() => {
            presentation.onViewChange();
            viewerRef.current?.frameShoulder();
            setShoulderPreset(null);
          }} />
          {shoulderError && <p role="status">Shoulder anatomy could not load. The demo is still available.</p>}
        </>}

        {/* Camera preset pills */}
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Camera views">
          <span className={`text-[11px] font-semibold ${controlMuted}`}>View:</span>
          {availableViews.map((preset) => (
            <button
              key={preset}
              type="button"
              aria-pressed={selectedPreset === preset}
              onClick={() => handleCamera(preset)}
              className={`rounded-md border px-2 py-1 text-[11px] font-semibold transition-colors ${
                selectedPreset === preset
                  ? 'border-dash-accent bg-dash-accent text-white'
                  : pillInactive
              }`}
            >
              {ANATOMY_CAMERA_LABELS[preset]}
            </button>
          ))}
        </div>

        {/* Phase quick-jump chips */}
        {!presentation && !compact && motion && motion.phases.length > 0 && (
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

        {!compact && hasMuscles && !shoulder && (presentation ? (
          <details>
            <summary className="cursor-pointer py-2 font-semibold">Muscle highlights</summary>
            {renderMuscles()}
          </details>
        ) : renderMuscles())}
      </div>
    );
  }

  const inlineHeight = compact ? 'h-56 sm:h-64'
    : workout ? 'h-[clamp(16rem,42dvh,27rem)] sm:min-h-80' : 'h-64 sm:h-80';
  const renderPlayer = (expanded = false, expandButton?: ReactNode) => {
    // The stage takes whatever height is left over the controls: the call, the dialog, or a box sized by the page.
    const fitted = live || expanded || fill;
    return (
    <div
      ref={rootRef}
      data-anatomy-viewer
      data-anatomy-motion={anatomyDemo.motionId}
      className={`overflow-hidden ${presentation ? 'h-full' : live || expanded ? 'anatomy-fill' : `${fill ? 'anatomy-fill ' : ''}rounded-xl border ${surfacePanel}`}`}
      style={{ backgroundColor: live || expanded ? backgroundColor : undefined }}
      onPointerDown={() => touchAnatomyContext(instanceId)}
    >
      <div className={`relative w-full ${presentation ? 'h-full' : fitted ? 'anatomy-stage' : inlineHeight}`} style={{ backgroundColor }}>
        <div
          ref={stageRef}
          onPointerDownCapture={presentation?.onViewChange}
          onWheelCapture={presentation?.onViewChange}
          style={{ visibility: loading ? 'hidden' : 'visible' }}
          aria-label={title ? `${title} 3D anatomy viewer` : `3D anatomy viewer (${anatomyDemo.motionId})`}
          className="h-full w-full"
        />
        {loading && (
          <div className={`pointer-events-none absolute inset-0 flex items-center justify-center text-xs font-semibold ${darkStage ? 'text-slate-100' : 'bg-[#f5f6f8]/80 text-dash-muted'}`}>
            Loading 3D motion…
          </div>
        )}
      </div>

      {presentation ? presentation.controls && !loading && createPortal(renderStandardControls(), presentation.controls) : <div className={fitted ? `anatomy-panel ${surfacePanel}` : undefined}>
        {!workout ? (!live || !loading) && renderStandardControls() : motion && frame && !loading && (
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
            expandButton={expandButton}
            renderMuscles={hasMuscles ? renderMuscles : undefined}
          />
        )}
      </div>}
    </div>
    );
  };

  return workout && !compact
    ? <WorkoutDemoFrame title={title || 'Exercise demo'} fill={fill}>{renderPlayer}</WorkoutDemoFrame>
    : renderPlayer();
});

export default AnatomyRigCanvas;
