import type { MarkupStill } from '../../../../src/components/dashboard/FrameMarkup';
import { draftQuery, type DraftSend } from '../../../../src/lib/replyDrafts';
import { uploadImage } from '../../../../src/lib/coachReplyUpload';

/**
 * A grabbed live frame (#582): drawn from the client's video at the stream's
 * own resolution, kept as a lossless PNG. `timeMs` is its moment in the call,
 * which also keys it in the frame markup draft.
 */
export type LiveFrame = { timeMs: number; width: number; height: number; image: Blob; thumb: string };

/** The most frames the tray holds in one session; the oldest go first. */
export const LIVE_TRAY_MAX = 24;

/** The video's current picture as a PNG at its native size, or null before it has a frame. */
export async function grabVideoFrame(video: HTMLVideoElement, timeMs: number): Promise<LiveFrame | null> {
  const { videoWidth: width, videoHeight: height } = video;
  if (!width || !height) return null;
  const canvas = Object.assign(document.createElement('canvas'), { width, height });
  canvas.getContext('2d')!.drawImage(video, 0, 0, width, height);
  const image = await new Promise<Blob>((resolve, reject) => canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('The frame could not be captured.'))), 'image/png'));
  return { timeMs, width, height, image, thumb: URL.createObjectURL(image) };
}

/** Whether the tray's frames belong to the call now running, so Show on call may upload them under it; a previous call's frames stay for mark up only. */
export function trayIsLive(traySessionId: string | null, liveSessionId: string | null): boolean {
  return traySessionId !== null && traySessionId === liveSessionId;
}

/** Adds a frame to the tray, dropping (and releasing) the oldest past `LIVE_TRAY_MAX`. */
export function addToTray(tray: LiveFrame[], frame: LiveFrame): LiveFrame[] {
  const next = [...tray, frame];
  const dropped = next.splice(0, Math.max(0, next.length - LIVE_TRAY_MAX));
  dropped.forEach((item) => URL.revokeObjectURL(item.thumb));
  return next;
}

async function post(url: string, body: unknown) {
  const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data?.error || `The stills could not be sent (${response.status}).`), { status: response.status });
  return data as { uploads?: { position: number; url: string; expiresAt?: number }[] };
}

/**
 * A stored reply whose images are on their way. Its files and upload URLs are
 * fixed, so a retry sends exactly what was stored; the tray keeps a copy in
 * IndexedDB (`stillUploads.ts`) so a reload can offer it again (#604).
 */
export type LiveStillsJob = { email: string; messageId: string; files: File[]; uploads: { position: number; url: string; expiresAt?: number }[]; landed: Set<number> };

/**
 * Stores marked-up live frames as one coach reply with images, which starts
 * its own thread in the client's messages, and returns the upload job. There
 * is no source video: the frames come from the call, not a message.
 * The reply takes the markup draft's identity, so a repeat after a lost answer
 * stores nothing twice. Like a reply sent from Messages, the draft can go once
 * this resolves; `uploadLiveStills` then sends the bytes.
 */
export async function startLiveStills(email: string, stills: MarkupStill[], body: string, notify: boolean, draft: DraftSend): Promise<LiveStillsJob> {
  const { messageId } = draft;
  const started = await post(`/api/client-communication/images?${new URLSearchParams({ email, ...draftQuery(draft, true) })}`, {
    messageId,
    body,
    notify,
    images: stills.map((still) => ({ contentType: still.file.type, sizeBytes: still.file.size, width: still.width, height: still.height })),
  });
  return { email, messageId, files: stills.map((still) => still.file), uploads: started.uploads ?? [], landed: new Set() };
}

/**
 * Uploads a job's images and tells the Worker they are in. Each upload URL
 * takes its image once, so a retry of the same job skips what landed;
 * `onLanded` hears of each image's position as it lands, for the stored copy.
 */
export async function uploadLiveStills(job: LiveStillsJob, onLanded?: (position: number) => void) {
  for (const upload of job.uploads) {
    const file = job.files[upload.position];
    if (!file || job.landed.has(upload.position)) continue;
    await uploadImage({ url: upload.url, file });
    job.landed.add(upload.position);
    onLanded?.(upload.position);
  }
  await post(`/api/client-communication/images/${encodeURIComponent(job.messageId)}/uploaded?email=${encodeURIComponent(job.email)}`, {});
}

/** A refusal from the Worker (a reply that is gone, not this client's) that no retry will change, unlike a timeout or a dropped connection. */
export function stillsRefused(failure: unknown) {
  const status = (failure as { status?: number }).status;
  return status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429;
}
