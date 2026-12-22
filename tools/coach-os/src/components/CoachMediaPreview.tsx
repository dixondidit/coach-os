import React from 'react';
import {
  ANATOMY_CAMERA_LABELS,
  resolveExerciseVisualTabs,
  type AnatomyDemoSpec,
} from '../../../../src/lib/anatomyDemo';
import AnatomyRigPlayer from '../../../../src/components/anatomy/AnatomyRigPlayer';

type PreviewMedia = {
  mediaAssetStableId: string | null;
  mediaType: string;
  url?: string | null;
  isPrimary: boolean;
  displayOrder: number;
  caption?: string | null;
  accessibilityDescription?: string | null;
  containsSpokenInstruction?: boolean;
  thumbnail?: { mediaAssetStableId: string | null; timeSeconds: number | null } | null;
};

type ManagedPreviewRequest =
  | { kind: 'image'; stableId: string }
  | { kind: 'video'; stableId: string; posterTimeSeconds: number | null };

type PreviewDelivery =
  | { kind: 'image'; url: string; expiresAt: number }
  | { kind: 'video'; iframeUrl: string; expiresAt: number };

type PreviewState =
  | { status: 'loading' }
  | { status: 'ready'; delivery: PreviewDelivery }
  | { status: 'unavailable' };

const EXPIRY_SKEW_SECONDS = 60;
const previewCache = new Map<string, PreviewDelivery>();
const pendingPreviews = new Map<string, Promise<PreviewDelivery>>();

export function hasCoachMediaPreview(
  media: PreviewMedia[] | undefined,
  fallbackUrl: string | null | undefined,
  anatomyDemo?: AnatomyDemoSpec | null,
) {
  return Boolean(media?.length || fallbackUrl || anatomyDemo?.motionId);
}

export default function CoachMediaPreview({
  exerciseName,
  media,
  fallbackUrl,
  anatomyDemo,
  mediaAssetSpokenInstruction,
}: {
  exerciseName: string;
  media?: PreviewMedia[];
  fallbackUrl?: string | null;
  anatomyDemo?: AnatomyDemoSpec | null;
  mediaAssetSpokenInstruction?: Readonly<Record<string, boolean>>;
}) {
  const visual = React.useMemo(
    () => resolveExerciseVisualTabs({ anatomyDemo, media, mediaAssetSpokenInstruction }),
    [anatomyDemo, media, mediaAssetSpokenInstruction],
  );
  const tabKeySignature = visual.tabs.map((tab) => tab.key).join('|');
  const [selectedTabKey, setSelectedTabKey] = React.useState<string | null>(visual.tabs[0]?.key ?? null);

  React.useEffect(() => {
    setSelectedTabKey(visual.tabs[0]?.key ?? null);
  }, [exerciseName, tabKeySignature]);

  const activeTab = visual.tabs.find((tab) => tab.key === selectedTabKey) ?? visual.tabs[0] ?? null;
  const selected = activeTab?.kind === 'media' ? activeTab.media : null;
  const managed: ManagedPreviewRequest | null = selected?.mediaAssetStableId
    ? selected.mediaType === 'video'
      ? { kind: 'video', stableId: selected.mediaAssetStableId, posterTimeSeconds: selected.thumbnail?.timeSeconds ?? null }
      : { kind: 'image', stableId: selected.mediaAssetStableId }
    : null;
  const cacheKey = managed
    ? managed.kind === 'video'
      ? `video:${managed.stableId}:${managed.posterTimeSeconds ?? 'default'}`
      : `image:${managed.stableId}`
    : null;
  const [attempt, setAttempt] = React.useState(0);
  const [state, setState] = React.useState<PreviewState>({ status: 'loading' });

  React.useEffect(() => {
    if (!managed || !cacheKey) {
      return;
    }
    let active = true;
    setState({ status: 'loading' });
    void loadSignedPreview(managed, cacheKey).then((delivery) => {
      if (active) setState({ status: 'ready', delivery });
    }).catch(() => {
      if (active) setState({ status: 'unavailable' });
    });
    return () => { active = false; };
  }, [cacheKey, attempt]);

  React.useEffect(() => {
    if (!managed || !cacheKey || state.status !== 'ready' || state.delivery.expiresAt <= 0) return;
    const refreshInMs = Math.max(0, (state.delivery.expiresAt - currentSeconds() - EXPIRY_SKEW_SECONDS) * 1000);
    const timer = window.setTimeout(() => {
      previewCache.delete(cacheKey);
      setAttempt((value) => value + 1);
    }, refreshInMs);
    return () => window.clearTimeout(timer);
  }, [cacheKey, state]);

  const content = activeTab?.kind === 'anatomy' ? (
    <div className="flex h-full w-full flex-col justify-center overflow-y-auto bg-slate-50 p-2 text-slate-900">
      <AnatomyRigPlayer
        anatomyDemo={activeTab.anatomyDemo}
        title={exerciseName}
        compact
      />
      <p className="mt-1.5 text-center text-[11px] font-medium text-slate-500">
        {activeTab.anatomyDemo.motionId}
        {activeTab.anatomyDemo.cameraPreset ? ` · ${ANATOMY_CAMERA_LABELS[activeTab.anatomyDemo.cameraPreset]}` : ''}
      </p>
    </div>
  ) : managed ? (
    state.status === 'loading' ? (
      <p role="status" className="p-5 text-sm font-semibold text-white">Authorizing media…</p>
    ) : state.status === 'unavailable' ? (
      <div className="p-5 text-center text-white">
        <p>Media temporarily unavailable</p>
        <button type="button" onClick={() => { previewCache.delete(cacheKey!); setAttempt((value) => value + 1); }} className="mt-3 rounded border border-white px-3 py-1 text-sm font-semibold">Retry</button>
      </div>
    ) : state.delivery.kind === 'video' ? (
      <iframe src={state.delivery.iframeUrl} title={`${exerciseName} video demo`} className="h-full w-full" style={{ border: 0 }} allow="accelerometer; gyroscope; autoplay; encrypted-media; picture-in-picture" allowFullScreen />
    ) : (
      <img src={state.delivery.url} alt={selected?.accessibilityDescription || `${exerciseName} full demo`} className="h-full w-full object-contain" />
    )
  ) : (
    <ExternalOrLegacyPreview exerciseName={exerciseName} url={selected?.url || fallbackUrl || null} />
  );

  if (visual.tabs.length <= 1) return content;

  return (
    <div className="flex h-full w-full flex-col">
      <div
        role="tablist"
        aria-label={`Demo views for ${exerciseName}`}
        className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-coach-border bg-coach-card px-3 py-2"
      >
        {visual.tabs.map((tab) => {
          const active = tab.key === activeTab?.key;
          return (
            <button
              key={tab.key}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setSelectedTabKey(tab.key)}
              className={`shrink-0 rounded-md px-2.5 py-1 text-xs font-bold transition-colors ${
                active
                  ? 'bg-coach-accent text-coach-on-accent'
                  : 'bg-coach-surface text-coach-muted hover:bg-coach-accent-soft'
              }`}
            >
              {tab.label}
              {tab.kind === 'media' && tab.media.caption ? ` · ${tab.media.caption}` : ''}
            </button>
          );
        })}
      </div>
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden">
        {content}
      </div>
    </div>
  );
}

async function loadSignedPreview(
  media: ManagedPreviewRequest,
  cacheKey: string,
) {
  const cached = previewCache.get(cacheKey);
  if (cached && (cached.expiresAt === 0 || cached.expiresAt > currentSeconds() + EXPIRY_SKEW_SECONDS)) return cached;
  const pending = pendingPreviews.get(cacheKey);
  if (pending) return pending;
  const request = requestSignedPreview(media).finally(() => pendingPreviews.delete(cacheKey));
  pendingPreviews.set(cacheKey, request);
  const delivery = await request;
  previewCache.set(cacheKey, delivery);
  return delivery;
}

async function requestSignedPreview(media: ManagedPreviewRequest): Promise<PreviewDelivery> {
  const path = media.kind === 'video' ? 'playback' : 'preview';
  const endpoint = new URL(`/api/media-assets/${encodeURIComponent(media.stableId)}/${path}`, window.location.origin);
  if (media.kind === 'video' && media.posterTimeSeconds !== null) {
    endpoint.searchParams.set('posterTimeSeconds', String(media.posterTimeSeconds));
  }
  const response = await fetch(endpoint);
  const payload = await response.json() as {
    preview?: { url?: unknown; expiresAt?: unknown };
    playback?: { iframeUrl?: unknown; expiresAt?: unknown };
  };
  if (media.kind === 'video') {
    if (!response.ok || typeof payload.playback?.iframeUrl !== 'string' || typeof payload.playback.expiresAt !== 'number') {
      throw new Error('Media preview unavailable');
    }
    return { kind: 'video', iframeUrl: payload.playback.iframeUrl, expiresAt: payload.playback.expiresAt };
  }
  if (!response.ok || typeof payload.preview?.url !== 'string' || typeof payload.preview.expiresAt !== 'number') {
    throw new Error('Media preview unavailable');
  }
  return { kind: 'image', url: payload.preview.url, expiresAt: payload.preview.expiresAt };
}

function ExternalOrLegacyPreview({ exerciseName, url }: { exerciseName: string; url: string | null }) {
  if (!url) return <p className="p-5 text-sm font-semibold text-white">No preview available</p>;
  if (isImage(url)) return <img src={url} alt={`${exerciseName} full demo`} className="h-full w-full object-contain" />;
  if (isCloudflareStreamEmbed(url)) return <iframe src={url} title={`${exerciseName} video demo`} className="h-full w-full" style={{ border: 0 }} allow="accelerometer; gyroscope; autoplay; encrypted-media; picture-in-picture" allowFullScreen />;
  if (url.includes('youtube.com') || url.includes('youtu.be')) {
    return <iframe src={url.replace('watch?v=', 'embed/').replace('youtu.be/', 'youtube.com/embed/')} title={`${exerciseName} video demo`} className="h-full w-full" style={{ border: 0 }} allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" allowFullScreen />;
  }
  if (/\.(?:mp4|mov|webm|m4v|ogv)(?:[?#].*)?$/i.test(url)) return <video src={url} title={`${exerciseName} video demo`} controls playsInline className="h-full w-full object-contain" />;
  return <a href={url} target="_blank" rel="noreferrer" className="font-bold text-white underline">Open full demo</a>;
}

function isImage(url: string) {
  return /\.(?:jpg|jpeg|png|gif|webp|avif|svg)(?:[?#].*)?$/i.test(url) || url.includes('imagedelivery.net');
}

function isCloudflareStreamEmbed(url: string) {
  return (url.includes('cloudflarestream.com') || url.includes('videodelivery.net')) && /\/iframe(?:\?|$)/i.test(url);
}

function currentSeconds() {
  return Math.floor(Date.now() / 1000);
}
