import { useEffect, useState, type ReactNode } from 'react';
import { brandingFromDocument } from '../../lib/coachBranding';
import type { AnatomyPlayback, LiveShape, ShownMedia } from '../../lib/realtimeProtocol';
import AnatomyRigPlayer from '../anatomy/AnatomyRigPlayer';
import TelestrationCanvas from './TelestrationCanvas';

/** The demo player's link: the signed Stream player, looping and muted so it never competes with the call's sound, without controls, since the coach runs it. */
export function demoPlayerUrl(iframeUrl: string): string {
  const url = new URL(iframeUrl);
  url.searchParams.set('loop', 'true');
  url.searchParams.set('muted', 'true');
  url.searchParams.set('autoplay', 'true');
  url.searchParams.set('controls', 'false');
  return url.toString();
}

/** How long a failed image waits before its one retry: a just-uploaded image can take a moment to be served. */
export const IMAGE_RETRY_MS = 1500;

/**
 * What the coach shows in the client's call picture (#601): a library demo or an
 * ad hoc image, or interactive 3D anatomy (#632), in place of his video.
 * Render it inside the picture so it never covers the rep count and timer
 * (#600). Interactive 3D gets its own space between the call controls. The link comes
 * signed in the message; the coach alone hides it. An Exercise's name sits small
 * at the top left, level with the self-view and clear of the close button iPadOS
 * puts in the corner in fullscreen; an ad hoc image has none. The coach's `marks` (#602)
 * are drawn over an image, never mirrored; a video or 3D demo draws none.
 */
export default function LiveShownMedia({ media, marks, sentAt, onPlayback, sideBoard }: {
  media: Exclude<ShownMedia, null>;
  marks: readonly LiveShape[];
  sentAt: string;
  onPlayback: (status: AnatomyPlayback) => void;
  sideBoard?: ReactNode;
}) {
  // The `<img>` is remounted for its retry, so the canvas follows whichever element is up.
  const [image, setImage] = useState<HTMLImageElement | null>(null);
  // An image's load: first try, waiting to retry, the retry, then given up.
  const [load, setLoad] = useState<'first' | 'waiting' | 'retry' | 'failed'>('first');
  const imageUrl = media.kind === 'image' ? media.url : null;
  useEffect(() => setLoad('first'), [imageUrl]);
  useEffect(() => {
    if (load !== 'waiting') return;
    const retry = window.setTimeout(() => setLoad('retry'), IMAGE_RETRY_MS);
    return () => window.clearTimeout(retry);
  }, [load]);

  const { coachName } = brandingFromDocument();
  const label = media.name ? `${media.name} demo` : `Image from ${coachName}`;
  return (
    <section className={`z-[5] bg-black ${media.kind === 'anatomy' ? 'live-demo-media min-h-0 flex-1 overflow-y-auto' : 'absolute inset-0'}`} aria-label={label}>
      {media.kind === 'anatomy' ? (
        <AnatomyRigPlayer
          anatomyDemo={{
            motionId: media.motionId,
            cameraPreset: media.cameraPreset ?? null,
            defaultPhase: media.defaultPhase ?? null,
            playbackConfig: {},
            poster: null,
          }}
          liveSelection={sentAt}
          onPlayback={onPlayback}
          compact
          darkSurface
          title={label}
        />
      ) : media.kind === 'video' ? (
        // Pointer events pass through, so a tap still brings the controls back; the coach controls the demo.
        <iframe src={demoPlayerUrl(media.url)} title={label} tabIndex={-1} className="pointer-events-none absolute inset-0 h-full w-full border-0" allow="autoplay; encrypted-media" />
      ) : load === 'failed' ? (
        <p className="absolute inset-0 flex items-center justify-center text-sm text-white/70">Could not load</p>
      ) : load !== 'waiting' && (
        // The retry's new key makes a fresh request for the same link.
        <img key={load} ref={setImage} src={media.url} alt={label} className="absolute inset-0 h-full w-full object-contain" onError={() => setLoad(load === 'first' ? 'waiting' : 'failed')} />
      )}
      {media.kind === 'image' && marks.length > 0 && <TelestrationCanvas media={image} fit="contain" shapes={marks} />}
      {sideBoard}
      {media.kind !== 'anatomy' && media.name && (
        <p
          className="absolute left-3 max-w-[45%] truncate rounded bg-black/70 px-2 py-0.5 text-sm font-semibold text-white"
          style={{ top: 'calc(env(safe-area-inset-top) + 4.5rem)', marginLeft: 'env(safe-area-inset-left)' }}
        >
          {media.name}
        </p>
      )}
    </section>
  );
}
