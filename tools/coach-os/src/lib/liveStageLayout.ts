/**
 * Pure geometry helpers for sizing the coach's live video stage to the
 * client's actual video aspect ratio and keeping overlay menus in view.
 */

export const DEFAULT_STAGE_ASPECT = 16 / 9;

export type VideoTrackLike = {
  getSettings?: () => {
    width?: number;
    height?: number;
    aspectRatio?: number;
  };
};

export type VideoStreamLike = {
  getVideoTracks?: () => VideoTrackLike[];
};

export type VideoElementLike = {
  videoWidth?: number;
  videoHeight?: number;
  srcObject?: unknown;
};

/** Returns a finite positive aspect ratio as-is, or null otherwise. */
export function validStageAspect(ratio: number | null | undefined): number | null {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio <= 0) return null;
  return ratio;
}

/** Computes an aspect ratio from positive finite width and height values. */
export function aspectFromDimensions(width: number | undefined, height: number | undefined): number | null {
  if (typeof width !== 'number' || typeof height !== 'number') return null;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  return validStageAspect(width / height);
}

/** Reads an aspect ratio from a MediaStreamTrack's settings, if available. */
export function aspectFromVideoTrack(track: VideoTrackLike | null | undefined): number | null {
  if (!track || typeof track.getSettings !== 'function') return null;
  try {
    const settings = track.getSettings();
    return aspectFromDimensions(settings?.width, settings?.height) ?? validStageAspect(settings?.aspectRatio);
  } catch {
    return null;
  }
}

function streamVideoTrack(video: VideoElementLike | null | undefined): VideoTrackLike | undefined {
  const source = video?.srcObject;
  if (!source || typeof source !== 'object' || !('getVideoTracks' in source)) return undefined;
  const getVideoTracks = (source as VideoStreamLike).getVideoTracks;
  if (typeof getVideoTracks !== 'function') return undefined;
  try {
    return getVideoTracks.call(source)[0];
  } catch {
    return undefined;
  }
}

/**
 * Resolves the remote video aspect ratio. Pass `preferTrack: true` when a new
 * track has just replaced the previous one so stale decoded dimensions on the
 * `<video>` element do not delay the layout update before the first frame.
 */
export function readRemoteVideoAspect(
  video: VideoElementLike | null | undefined,
  track: VideoTrackLike | null | undefined,
  options?: { preferTrack?: boolean },
): number | null {
  const fromVideo = () => aspectFromDimensions(video?.videoWidth, video?.videoHeight);
  const fromTrack = () => aspectFromVideoTrack(track);
  const fromStream = () => aspectFromVideoTrack(streamVideoTrack(video));
  if (options?.preferTrack) {
    return fromTrack() ?? fromVideo() ?? fromStream();
  }
  return fromVideo() ?? fromTrack() ?? fromStream();
}

export function stageOrientation(aspect: number): 'landscape' | 'portrait' {
  return aspect < 1 ? 'portrait' : 'landscape';
}

/** Returns true while any part of the anchor row intersects the visible clipping bounds. */
export function anchorInClip(
  row: { left: number; right: number; top: number; bottom: number; width: number; height: number },
  clip: { left: number; right: number; top: number; bottom: number },
): boolean {
  if (!(row.width > 0 && row.height > 0)) return false;
  return row.bottom > clip.top && row.top < clip.bottom && row.right > clip.left && row.left < clip.right;
}

export type DropdownPosition = {
  placement: 'above' | 'below';
  left: number;
  width: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
};

/**
 * Positions a viewport-fixed dropdown above or below its anchor row so it
 * escapes clipping side rails and stays within the visible viewport.
 */
export function dropdownPlacement(
  row: { left: number; top: number; bottom: number; width: number },
  viewport: { width: number; height: number },
  minDownward = 180,
  maxList = 288,
): DropdownPosition {
  const offset = 6;
  const margin = 8;
  const spaceBelow = Math.max(0, viewport.height - row.bottom - offset - margin);
  const spaceAbove = Math.max(0, row.top - offset - margin);
  const placement: 'above' | 'below' = spaceBelow < minDownward && spaceAbove > spaceBelow ? 'above' : 'below';
  const available = placement === 'above' ? spaceAbove : spaceBelow;
  const maxHeight = Math.max(0, Math.min(maxList, Math.floor(available)));
  const maxWidth = Math.max(160, viewport.width - margin * 2);
  const width = Math.min(Math.max(row.width, 160), 416, maxWidth);
  const left = Math.max(margin, Math.min(row.left, viewport.width - width - margin));
  return placement === 'above'
    ? { placement, left, width, bottom: Math.max(margin, viewport.height - row.top + offset), maxHeight }
    : { placement, left, width, top: Math.max(margin, row.bottom + offset), maxHeight };
}
