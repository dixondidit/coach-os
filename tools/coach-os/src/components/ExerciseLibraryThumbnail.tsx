import React from 'react';
import type { LibraryCardExercise } from './ExerciseLibraryCard';
import type { LibraryBrowseExercise } from '../lib/libraryBrowse';
import { thumbnailDelivery, thumbnailDeliveryKey } from '../lib/thumbnailDelivery';

type Props = {
  exercise: LibraryCardExercise | LibraryBrowseExercise;
  onPreview: (trigger: HTMLButtonElement) => void;
  className?: string;
};

export default function ExerciseLibraryThumbnail({ exercise, onPreview, className = '' }: Props) {
  const rootRef = React.useRef<HTMLDivElement>(null);
  const displayName = exercise.name.trim() || ('committedName' in exercise ? exercise.committedName.trim() : '') || 'New Exercise';
  const anatomyDemo = exercise.anatomyDemo ?? null;
  const selectedMedia = 'media' in exercise
    ? exercise.media.find((item) => item.isPrimary) || exercise.media[0]
    : exercise.primaryDemo;
  const thumbnailSelection = selectedMedia?.thumbnail;
  const regularStaticUrl = thumbnailSelection ? null : staticThumbnailUrl(exercise.default_demo_url);
  const regularThumbnailAssetId = thumbnailSelection?.mediaAssetStableId || selectedMedia?.mediaAssetStableId || null;
  const anatomyPosterAssetId = anatomyDemo?.poster?.mediaAssetStableId || null;
  const anatomyLeads = Boolean(anatomyDemo?.motionId)
    && (anatomyDemo?.playbackConfig?.anatomyFirst || !exercise.primaryDemoSpokenInstruction);
  const preferAnatomyPoster = Boolean(anatomyPosterAssetId) && (anatomyLeads || (!regularThumbnailAssetId && !regularStaticUrl));
  const staticUrl = preferAnatomyPoster ? null : regularStaticUrl;
  const thumbnailAssetStableId = preferAnatomyPoster ? anatomyPosterAssetId : thumbnailSelection?.mediaAssetStableId || null;
  const assetStableId = preferAnatomyPoster ? anatomyPosterAssetId : regularThumbnailAssetId;
  const timeSeconds = preferAnatomyPoster
    ? null
    : thumbnailSelection?.timeSeconds
      ?? (!thumbnailAssetStableId && selectedMedia?.mediaType === 'video' ? ('primaryDemoThumbnailTimeSeconds' in exercise ? exercise.primaryDemoThumbnailTimeSeconds ?? 0 : 0) : null);
  const shouldRequestSigned = Boolean(assetStableId);
  const cacheKey = shouldRequestSigned ? thumbnailDeliveryKey(assetStableId!, timeSeconds) : null;
  const deliveryKey = cacheKey ?? staticUrl ?? `${exercise.stableId}:${anatomyDemo?.motionId || 'none'}`;
  const [nearViewport, setNearViewport] = React.useState(false);
  const [signedThumbnail, setSignedThumbnail] = React.useState<{ key: string; url: string } | null>(null);
  const [failedKey, setFailedKey] = React.useState<string | null>(null);
  const imageRef = React.useCallback((node: HTMLImageElement | null) => {
    // A server-rendered image can fail before React attaches its error handler.
    if (node?.complete && node.naturalWidth === 0) setFailedKey(deliveryKey);
  }, [deliveryKey]);

  React.useEffect(() => {
    const node = rootRef.current;
    if (!node || nearViewport) return;
    if (!('IntersectionObserver' in window)) {
      setNearViewport(true);
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setNearViewport(true);
        observer.disconnect();
      }
    }, { rootMargin: '200px' });
    observer.observe(node);
    return () => observer.disconnect();
  }, [nearViewport]);

  React.useEffect(() => {
    let active = true;
    if (!nearViewport || !assetStableId || !cacheKey || !shouldRequestSigned) return () => { active = false; };
    const cancellation = new AbortController();
    setSignedThumbnail(null);
    setFailedKey(null);
    void thumbnailDelivery.request(assetStableId, timeSeconds, cancellation.signal).then((entry) => {
      if (active) setSignedThumbnail({ key: cacheKey, url: entry.url });
    }).catch(() => {
      if (active) setFailedKey(cacheKey);
    });
    return () => { active = false; cancellation.abort(); };
  }, [assetStableId, cacheKey, nearViewport, shouldRequestSigned, timeSeconds]);

  const thumbnailUrl = signedThumbnail?.key === cacheKey ? signedThumbnail.url : staticUrl;
  const failed = failedKey === deliveryKey;
  const hasRegularPreview = ('media' in exercise ? exercise.media.length > 0 : Boolean(exercise.primaryDemo)) || Boolean(exercise.default_demo_url);
  const hasPreview = hasRegularPreview || Boolean(anatomyDemo?.motionId);

  return (
    <div ref={rootRef} className={`library-thumbnail ${className}`.trim()}>
      {hasPreview ? (
        <button
          type="button"
          className="library-thumbnail__preview"
          aria-label={`Preview ${displayName}`}
          onClick={(event) => { event.stopPropagation(); onPreview(event.currentTarget); }}
        >
          {thumbnailUrl && !failed ? (
            <img ref={imageRef} src={thumbnailUrl} alt="" loading="lazy" onError={() => { if (assetStableId && shouldRequestSigned) thumbnailDelivery.invalidate(assetStableId, timeSeconds); setFailedKey(deliveryKey); }} className="library-thumbnail__image" />
          ) : (
            <span className="library-thumbnail__placeholder">
              {anatomyDemo?.motionId && (anatomyLeads || !hasRegularPreview)
                ? `3D Anatomy · ${anatomyDemo.motionId}`
                : failed ? 'Thumbnail unavailable' : shouldRequestSigned ? (nearViewport ? 'Loading preview…' : 'Preview') : 'Static preview unavailable'}
            </span>
          )}
          {anatomyDemo?.motionId && (
            <span
              className="library-thumbnail__anatomy-badge"
              style={{
                position: 'absolute',
                top: '8px',
                left: '8px',
                borderRadius: '5px',
                padding: '2px 6px',
                background: '#0f172a',
                color: '#f8fafc',
                fontSize: '10px',
                fontWeight: 700,
                letterSpacing: '0.04em',
              }}
            >
              3D
            </span>
          )}
          <span className="library-thumbnail__preview-label">Preview</span>
        </button>
      ) : (
        <div className="library-thumbnail__empty">No Primary Demo</div>
      )}
    </div>
  );
}

function staticThumbnailUrl(sourceUrl: string | null): string | null {
  if (!sourceUrl) return null;
  try {
    const url = new URL(sourceUrl);
    if (url.hostname === 'imagedelivery.net' || url.pathname.includes('/cdn-cgi/imagedelivery/')) {
      const parts = url.pathname.split('/').filter(Boolean);
      if (parts.length < 3) return null;
      parts[parts.length - 1] = 'w=640,h=480,fit=scale-down,anim=false';
      url.pathname = `/${parts.join('/')}`;
      return url.toString();
    }
  } catch {
    return null;
  }
  return null;
}
