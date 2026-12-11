import { CLIENT_VIDEO_LIMITS, COACH_VIDEO_LIMITS, videoProblem } from './clientVideoLimits';
import { MIXED_ATTACHMENTS_PROBLEM, SECOND_VIDEO_PROBLEM, coachImagesProblem } from './coachReplyLimits';

/**
 * Browser half of a coach reply's attachments (issue #287, ADR 0043): what the
 * Coach OS composer may hold before Send, each image's size as the browser
 * reads it, and the one-shot upload of an image's bytes to Cloudflare Images.
 * A reply's video goes to Stream over tus like a client's (clientVideoUpload).
 */

/** `source` is set on a still grabbed in Coach OS (issue #289): the client video and the frame time it shows. */
export type StagedImage = { file: File; previewUrl: string; width: number | null; height: number | null; source?: { videoMessageId: string; timeMs: number } };
export type StagedAttachment = { kind: 'images'; items: StagedImage[] } | { kind: 'video'; file: File; durationSeconds: number | null };

export const NOT_AN_ATTACHMENT_PROBLEM = 'That file is not an image or a video.';
export const NOT_A_VIDEO_PROBLEM = 'That file is not a video.';

/**
 * Validate a client's picked video against `CLIENT_VIDEO_LIMITS` before staging
 * it in the composer (issue #490). Nothing is stored or uploaded until Send.
 */
export async function stageClientVideo(
  file: File,
  durationOf: (file: File) => Promise<number | null>,
): Promise<{ next: Extract<StagedAttachment, { kind: 'video' }> } | { problem: string }> {
  if (!file.type.startsWith('video/')) return { problem: NOT_A_VIDEO_PROBLEM };
  const durationSeconds = await durationOf(file);
  const problem = videoProblem({ sizeBytes: file.size, durationSeconds }, CLIENT_VIDEO_LIMITS);
  return problem ? { problem } : { next: { kind: 'video', file, durationSeconds } };
}

/**
 * Add a pick to what is staged, or say why not. Every rule is checked here,
 * before anything is stored or uploaded: a pick is images or one video, a reply
 * never carries both, and the limits are the Worker's own (coachReplyLimits,
 * clientVideoLimits), so it would refuse the same files.
 */
export async function stageAttachment(
  current: StagedAttachment | null,
  picked: File[],
  durationOf: (file: File) => Promise<number | null>,
  dimensionsOf: (file: File) => Promise<{ width: number; height: number } | null>,
): Promise<{ next: StagedAttachment } | { problem: string }> {
  if (picked.length === 0) return { problem: 'Choose an image or a video.' };
  const images = picked.filter(file => file.type.startsWith('image/'));
  const videos = picked.filter(file => file.type.startsWith('video/'));
  if (images.length + videos.length < picked.length) return { problem: NOT_AN_ATTACHMENT_PROBLEM };
  if (images.length && videos.length) return { problem: MIXED_ATTACHMENTS_PROBLEM };
  if (videos.length) {
    if (current?.kind === 'images') return { problem: MIXED_ATTACHMENTS_PROBLEM };
    if (current?.kind === 'video' || videos.length > 1) return { problem: SECOND_VIDEO_PROBLEM };
    const [file] = videos;
    const durationSeconds = await durationOf(file);
    const problem = videoProblem({ sizeBytes: file.size, durationSeconds }, COACH_VIDEO_LIMITS);
    return problem ? { problem } : { next: { kind: 'video', file, durationSeconds } };
  }
  if (current?.kind === 'video') return { problem: MIXED_ATTACHMENTS_PROBLEM };
  const existing = current?.items ?? [];
  const problem = coachImagesProblem([...existing.map(item => item.file), ...images].map(file => ({ contentType: file.type, sizeBytes: file.size })));
  if (problem) return { problem };
  const added = await Promise.all(images.map(async (file): Promise<StagedImage> => {
    const size = await dimensionsOf(file);
    return { file, previewUrl: URL.createObjectURL(file), width: size?.width ?? null, height: size?.height ?? null };
  }));
  return { next: { kind: 'images', items: [...existing, ...added] } };
}

/**
 * The image's displayed size, or null when this browser cannot decode it (HEIC
 * outside Safari, for one). The thread only uses it to lay tiles out before the
 * bytes arrive, so null is fine; Cloudflare Images reads the real file.
 */
export function readImageDimensions(file: Blob, timeoutMs = 8_000) {
  return new Promise<{ width: number; height: number } | null>((resolve) => {
    let settled = false;
    let objectUrl: string | null = null;
    const finish = (size: { width: number; height: number } | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      resolve(size && size.width > 0 && size.height > 0 ? size : null);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    const fromElement = () => {
      if (settled) return;
      const image = new Image();
      objectUrl = URL.createObjectURL(file);
      image.onload = () => finish({ width: image.naturalWidth, height: image.naturalHeight });
      image.onerror = () => finish(null);
      image.src = objectUrl;
    };
    if (typeof createImageBitmap !== 'function') { fromElement(); return; }
    // `from-image` turns a sideways phone photo the way the thread will show it.
    createImageBitmap(file, { imageOrientation: 'from-image' }).then(bitmap => {
      const size = { width: bitmap.width, height: bitmap.height };
      bitmap.close();
      finish(size);
    }, fromElement);
  });
}

/**
 * Send one image to its Cloudflare Images direct-upload URL as the multipart
 * field `file`. Each URL takes its bytes once, so the caller keeps track of
 * which images landed and a retry sends only the rest. XHR, not fetch, because
 * only XHR reports upload progress.
 */
export function uploadImage(options: { url: string; file: File; onProgress?: (loaded: number) => void; signal?: AbortSignal }) {
  return new Promise<void>((resolve, reject) => {
    if (options.signal?.aborted) { reject(new Error('The image upload was cancelled.')); return; }
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    const done = (error?: Error) => { options.signal?.removeEventListener('abort', abort); if (error) reject(error); else resolve(); };
    xhr.open('POST', options.url);
    if (options.onProgress) xhr.upload.onprogress = (event) => options.onProgress!(event.loaded);
    xhr.onload = () => xhr.status >= 200 && xhr.status < 300 ? done() : done(new Error(`An image did not upload (${xhr.status}). Retry to send the rest.`));
    xhr.onerror = () => done(new Error('The connection dropped while sending an image. Retry to send the rest.'));
    xhr.ontimeout = () => done(new Error('An image took too long to upload. Retry to send the rest.'));
    xhr.onabort = () => done(new Error('The image upload was cancelled.'));
    // A stalled upload on a dead connection must fail so it can be retried.
    xhr.timeout = 120_000;
    options.signal?.addEventListener('abort', abort, { once: true });
    const body = new FormData();
    body.set('file', options.file);
    xhr.send(body);
  });
}

/** A clip's length as m:ss. */
export function clipLength(seconds: number) {
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}
