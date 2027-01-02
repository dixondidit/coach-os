import {
  Component,
  forwardRef,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { preload } from 'react-dom';
import type { CaptureSnapshotOptions } from 'anatomy-rig-viewer';
import type { MotionRegistry } from 'anatomy-rig-viewer/registry';
import { loadAnatomyRegistry } from '../../lib/anatomyManifestCache';
import {
  ANATOMY_CAMERA_LABELS,
  anatomyRigAssetBaseUrlFromDocument,
  normalizeAnatomyRigAssetBaseUrl,
  type AnatomyDemoSpec,
} from '../../lib/anatomyDemo';
import { supportsWebGL } from '../../lib/anatomyWebglPool';
import { useDashboardRuntime } from '../../lib/dashboardRuntime';
import type { AnatomyRigCanvasHandle, AnatomyPresentation } from './AnatomyRigCanvas';

// Only loaded in the browser when an interactive 3D slot opens, keeping `three`
// completely out of Worker SSR bundles (`dist/server/`).
const LazyAnatomyRigCanvas =
  typeof window === 'undefined' || import.meta.env?.SSR
    ? null
    : lazy(() => import('./AnatomyRigCanvas'));

export type AnatomyRigPlayerHandle = {
  captureSnapshot: (options?: CaptureSnapshotOptions) => Promise<Blob>;
};

type Props = {
  anatomyDemo: AnatomyDemoSpec;
  assetBaseUrl?: string;
  posterUrl?: string | null;
  workout?: boolean;
  compact?: boolean;
  /** Size the stage to the box it is given instead of a fixed height (the step-through player). */
  fill?: boolean;
  darkSurface?: boolean;
  title?: string;
  liveSelection?: string;
  presentation?: AnatomyPresentation;
  onPlayback?: (status: 'started' | 'failed') => void;
  onCapturePoster?: (blob: Blob) => void | Promise<void>;
  capturingPoster?: boolean;
};

type BoundaryState = { failed: boolean };

class AnatomyErrorBoundary extends Component<
  { fallback: ReactNode; resetKey: string; onError: (error: Error) => void; children: ReactNode },
  BoundaryState
> {
  state: BoundaryState = { failed: false };

  static getDerivedStateFromError(): BoundaryState {
    return { failed: true };
  }

  componentDidUpdate(prevProps: { resetKey: string }) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.failed) {
      this.setState({ failed: false });
    }
  }

  componentDidCatch(error: Error) {
    this.props.onError(error);
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

export const AnatomyRigPlayer = forwardRef<AnatomyRigPlayerHandle, Props>(function AnatomyRigPlayer(
  {
    anatomyDemo,
    assetBaseUrl: explicitAssetBaseUrl,
    posterUrl,
    workout = false,
    compact = false,
    fill = false,
    darkSurface = false,
    title,
    liveSelection,
    presentation,
    onPlayback,
    onCapturePoster,
    capturingPoster = false,
  },
  ref,
) {
  const runtime = useDashboardRuntime();
  const canvasRef = useRef<AnatomyRigCanvasHandle | null>(null);
  const [hydrated, setHydrated] = useState(false);
  const [webglReady, setWebglReady] = useState(false);
  const [evictedSnapshot, setEvictedSnapshot] = useState<string | null>(null);
  const [evicted, setEvicted] = useState(false);
  const [unavailableReason, setUnavailableReason] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    setHydrated(true);
    setWebglReady(supportsWebGL());
  }, []);

  useLayoutEffect(() => {
    setEvicted(false);
    setEvictedSnapshot(null);
    setUnavailableReason(null);
  }, [anatomyDemo.motionId, explicitAssetBaseUrl, liveSelection]);

  useImperativeHandle(ref, () => ({
    captureSnapshot: async (options?: CaptureSnapshotOptions) => {
      if (!canvasRef.current) {
        throw new Error(unavailableReason || '3D viewer is not active');
      }
      return canvasRef.current.captureSnapshot(options);
    },
  }), [unavailableReason]);

  const resolvedBaseUrl = normalizeAnatomyRigAssetBaseUrl(
    explicitAssetBaseUrl
    || runtime.anatomyRigAssetBaseUrl
    || anatomyRigAssetBaseUrlFromDocument(),
  );

  const playbackStarted = useCallback(() => onPlayback?.('started'), [onPlayback]);
  const unavailable = (reason: string) => {
    setUnavailableReason(reason);
    onPlayback?.('failed');
  };
  const unsupported = hydrated && (!resolvedBaseUrl || !webglReady);
  useEffect(() => {
    if (unsupported) onPlayback?.('failed');
  }, [unsupported, onPlayback]);

  // Fetch the catalog alongside the lazy viewer. Start only the selected
  // clip while the viewer initializes WebGL and loads its muscle texture.
  const [catalog, setCatalog] = useState<{ base: string; registry: MotionRegistry } | null>(null);
  const registry = catalog?.base === resolvedBaseUrl ? catalog.registry : null;
  const prepareMotion = useEffectEvent((loaded: MotionRegistry) => {
    const motion = loaded.getMotion(anatomyDemo.motionId);
    if (motion) {
      const options = { as: 'fetch', crossOrigin: 'anonymous' } as const;
      preload(loaded.resolveMotionGlbUrl(resolvedBaseUrl, motion.id), options);
      const { manifest } = loaded;
      if ('shared_geometry' in manifest && typeof manifest.shared_geometry === 'string'
        && /^motions\/geometry-[a-f0-9]{64}\.bin$/.test(manifest.shared_geometry)) {
        preload(loaded.resolveAssetUrl(resolvedBaseUrl, manifest.shared_geometry), options);
      }
    }
    setCatalog({ base: resolvedBaseUrl, registry: loaded });
  });
  const catalogFailed = useEffectEvent(unavailable);
  useEffect(() => {
    if (!webglReady || !resolvedBaseUrl || registry || unavailableReason || evicted) return;
    let canceled = false;
    void loadAnatomyRegistry(resolvedBaseUrl).then((loaded) => {
      if (!canceled) prepareMotion(loaded);
    }).catch((error) => {
      if (!canceled) catalogFailed(error instanceof Error ? error.message : 'Unable to load the motion catalog');
    });
    return () => { canceled = true; };
  }, [webglReady, resolvedBaseUrl, registry, unavailableReason, evicted]);

  const staticPreviewUrl = evictedSnapshot || posterUrl || null;
  const fallbackHeight = fill ? 'h-full min-h-[220px]' : compact ? 'min-h-[220px]' : 'min-h-[260px]';
  const cameraLabel = anatomyDemo.cameraPreset ? ANATOMY_CAMERA_LABELS[anatomyDemo.cameraPreset] : '3/4';

  const renderStaticFallback = (message: string, action?: { label: string; onClick: () => void }) => (
    <div
      data-anatomy-fallback
      data-anatomy-motion={anatomyDemo.motionId}
      className={`flex ${fallbackHeight} flex-col items-center justify-center gap-3 rounded-xl border ${
        darkSurface
          ? 'border-slate-700 bg-slate-900 text-slate-100'
          : 'border-dash-line bg-[#f5f6f8] text-dash-ink'
      } p-4 text-center`}
    >
      {staticPreviewUrl ? (
        <img
          src={staticPreviewUrl}
          alt={title ? `${title} 3D anatomy poster` : `${anatomyDemo.motionId} 3D anatomy poster`}
          className={`${fill ? 'min-h-0 max-h-[70%] flex-1' : 'max-h-52'} w-auto rounded-lg object-contain`}
        />
      ) : (
        <div className="inline-flex items-center gap-2 rounded-full border border-dash-line bg-white px-3 py-1 text-xs font-bold text-dash-accent">
          <span>3D</span>
          <span className="font-mono text-dash-ink">{anatomyDemo.motionId}</span>
          <span className="text-dash-muted">· {cameraLabel}</span>
        </div>
      )}
      <p className={`max-w-sm text-xs ${darkSurface ? 'text-slate-300' : 'text-dash-muted'}`}>{message}</p>
      {action && (
        <button
          type="button"
          onClick={action.onClick}
          className="inline-flex min-h-9 items-center rounded-lg bg-dash-accent px-3 py-1.5 text-xs font-bold text-white hover:bg-dash-accent-deep"
        >
          {action.label}
        </button>
      )}
    </div>
  );

  if (!hydrated || !LazyAnatomyRigCanvas) {
    return renderStaticFallback('Interactive 3D anatomy loads in your browser.');
  }

  if (!resolvedBaseUrl) {
    return renderStaticFallback('3D anatomy viewer is not configured on this environment.');
  }

  if (!webglReady) {
    return renderStaticFallback('3D viewer requires WebGL support in this browser.');
  }

  if (evicted) {
    return renderStaticFallback('3D view paused while another movement opened.', {
      label: 'Resume 3D view',
      onClick: () => {
        setEvicted(false);
        setUnavailableReason(null);
        setAttempt((value) => value + 1);
      },
    });
  }

  if (unavailableReason) {
    return renderStaticFallback(`3D clip could not load (${unavailableReason}).`, {
      label: 'Retry 3D view',
      onClick: () => {
        setUnavailableReason(null);
        setAttempt((value) => value + 1);
      },
    });
  }

  const resetKey = `${anatomyDemo.motionId}:${resolvedBaseUrl}:${attempt}`;
  return (
    <AnatomyErrorBoundary
      resetKey={resetKey}
      onError={(error) => unavailable(error.message || 'Viewer crashed')}
      fallback={renderStaticFallback('3D viewer could not initialize.')}
    >
      <Suspense fallback={renderStaticFallback('Loading 3D viewer…')}>
        <LazyAnatomyRigCanvas
          key={liveSelection || presentation ? `${resolvedBaseUrl}:${attempt}` : resetKey}
          liveSelection={liveSelection}
          presentation={presentation}
          onPlaybackStarted={onPlayback ? playbackStarted : undefined}
          ref={canvasRef}
          anatomyDemo={anatomyDemo}
          assetBaseUrl={resolvedBaseUrl}
          registry={registry}
          workout={workout}
          compact={compact}
          fill={fill}
          darkSurface={darkSurface}
          title={title}
          onUnavailable={unavailable}
          onEvicted={(snapshotDataUrl) => {
            setEvictedSnapshot(snapshotDataUrl);
            setEvicted(true);
            onPlayback?.('failed');
          }}
          onCapturePoster={onCapturePoster}
          capturingPoster={capturingPoster}
        />
      </Suspense>
    </AnatomyErrorBoundary>
  );
});

export default AnatomyRigPlayer;
