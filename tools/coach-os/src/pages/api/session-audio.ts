export const prerender = false;

import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import type { APIRoute } from 'astro';
import { SessionValidationError, validateClientEmail, validateRevision, validateSessionId } from '../../lib/sessionReview';
import { assertSessionWriteOrigin, getSessionStore, MAX_SESSION_AUDIO_BYTES, readSessionFormData, sessionErrorResponse, sessionResponse, SESSION_PRIVATE_HEADERS } from '../../lib/sessionRoute';

function audioKind(value: unknown): 'session' | 'dictation' {
  if (value !== 'session' && value !== 'dictation') throw new SessionValidationError('Audio kind is invalid');
  return value;
}

function contentType(filename: string): string {
  const extension = filename.toLowerCase().split('.').pop();
  return ({ mp3: 'audio/mpeg', m4a: 'audio/mp4', mp4: 'audio/mp4', wav: 'audio/wav', webm: 'audio/webm', ogg: 'audio/ogg' } as Record<string, string>)[extension || ''] || 'application/octet-stream';
}

/** Stream bytes `start` through `end` (inclusive) of the file, so a Range request never loads the whole recording. */
function fileStream(path: string, start: number, end: number): ReadableStream<Uint8Array> {
  return Readable.toWeb(createReadStream(path, { start, end })) as ReadableStream<Uint8Array>;
}

function unsatisfiableRange(headers: Record<string, string>, total: number): Response {
  return new Response(null, { status: 416, headers: { ...headers, 'Content-Length': '0', 'Content-Range': `bytes */${total}` } });
}

export const GET: APIRoute = ({ request }) => {
  try {
    const url = new URL(request.url);
    const email = validateClientEmail(url.searchParams.get('email'));
    const id = validateSessionId(url.searchParams.get('id'));
    const kind = audioKind(url.searchParams.get('kind'));
    const audio = getSessionStore().audio(email, id, kind);
    if (!audio) return sessionResponse({ error: 'Audio not found' }, 404);
    const total = audio.size;
    const range = request.headers.get('range');
    const headers: Record<string, string> = { ...SESSION_PRIVATE_HEADERS, 'Accept-Ranges': 'bytes', 'Content-Type': contentType(audio.filename), 'Content-Length': String(total) };
    if (!range) return new Response(fileStream(audio.path, 0, total - 1), { headers });
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match || (!match[1] && !match[2])) return unsatisfiableRange(headers, total);
    let start: number;
    let end: number;
    if (!match[1]) {
      const suffix = Number(match[2]);
      if (!Number.isSafeInteger(suffix) || suffix <= 0) return unsatisfiableRange(headers, total);
      start = Math.max(0, total - suffix); end = total - 1;
    } else {
      start = Number(match[1]); end = match[2] ? Number(match[2]) : total - 1;
    }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= total || end < start) return unsatisfiableRange(headers, total);
    end = Math.min(end, total - 1);
    return new Response(fileStream(audio.path, start, end), { status: 206, headers: { ...headers, 'Content-Length': String(end - start + 1), 'Content-Range': `bytes ${start}-${end}/${total}` } });
  } catch (error) { return sessionErrorResponse(error); }
};

export const POST: APIRoute = async ({ request }) => {
  try {
    assertSessionWriteOrigin(request);
    const declared = Number(request.headers.get('content-length') || 0);
    if (declared > MAX_SESSION_AUDIO_BYTES + 64 * 1024) throw new SessionValidationError('Audio upload is too large');
    const form = await readSessionFormData(request, MAX_SESSION_AUDIO_BYTES + 64 * 1024);
    const email = validateClientEmail(form.get('email'));
    const recording = getSessionStore().assertRecordingEnabled(email);
    const id = validateSessionId(form.get('id'));
    const revision = validateRevision(Number(form.get('revision')));
    if (form.get('kind') !== 'dictation') throw new SessionValidationError('Only private dictation uploads are accepted');
    const file = form.get('file');
    if (!(file instanceof File)) throw new SessionValidationError('file is required');
    if (file.size > MAX_SESSION_AUDIO_BYTES) throw new SessionValidationError('Audio upload is too large');
    const bytes = Buffer.from(await file.arrayBuffer());
    getSessionStore().assertRecordingEnabled(email, recording.revision);
    const session = getSessionStore().attachAudio(email, id, 'dictation', file.name, bytes, revision, undefined, recording.revision);
    return sessionResponse({ session }, 201);
  } catch (error) { return sessionErrorResponse(error); }
};
