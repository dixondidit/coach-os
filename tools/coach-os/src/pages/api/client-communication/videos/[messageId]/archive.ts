export const prerender = false;

import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import type { APIRoute } from 'astro';
import {
  clientVideoArchivePath, clientVideoDownloadFilename, clientVideoEmail, clientVideosDir, ensureClientVideoArchived, isClientVideoMessageId, parseByteRange, resolveSessionDataDir,
} from '../../../../../lib/clientVideoArchive';
import { libraryServiceHeaders } from '../../../../../lib/libraryApi';

const privateHeaders = { 'Cache-Control': 'private, no-store' };
// Long enough for a short clip to land in one answer; a bigger one carries on
// after the browser hears `pending` and asks again.
const ARCHIVE_WAIT_MS = 25_000;

/**
 * The Coach OS archive copy of a client's message video, for a `<video>` once
 * Stream has deleted the original. Safari and iOS only play a `<video>` source
 * that answers byte ranges with 206, so Range is honoured. With `download=`
 * the answer is an attachment saved under that name (issue #288).
 */
export const GET: APIRoute = async ({ params, url, request }) => {
  const path = clientVideoArchivePath(clientVideosDir(resolveSessionDataDir()), url.searchParams.get('email'), params.messageId);
  if (!path) return Response.json({ error: 'Invalid video request' }, { status: 400, headers: privateHeaders });
  let size: number;
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size === 0) throw new Error('not a video file');
    size = info.size;
  } catch {
    return Response.json({ error: 'No archive copy of this video' }, { status: 404, headers: privateHeaders });
  }
  const download = url.searchParams.get('download');
  const headers = {
    ...privateHeaders,
    'Content-Type': 'video/mp4',
    'Accept-Ranges': 'bytes',
    ...(download === null ? {} : { 'Content-Disposition': `attachment; filename="${clientVideoDownloadFilename(download, params.messageId!)}"` }),
  };
  const range = parseByteRange(request.headers.get('Range'), size);
  if (range === 'unsatisfiable') return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${size}` } });
  const { start, end } = range ?? { start: 0, end: size - 1 };
  const body = request.method === 'HEAD' ? null : Readable.toWeb(createReadStream(path, { start, end })) as ReadableStream;
  return new Response(body, {
    status: range ? 206 : 200,
    headers: { ...headers, 'Content-Length': String(end - start + 1), ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}) },
  });
};
export const HEAD: APIRoute = GET;

/**
 * Archive the video now, when the hourly job has not reached it yet: the same
 * step the job runs (Stream MP4 → signed download → save → record archived_at).
 * 200 once the copy is on disk, 202 while Stream builds the MP4 or the copy is
 * still downloading (ask again), 502 when the step failed.
 */
export const POST: APIRoute = async ({ params, url, request }) => {
  const incoming = new URL(request.url);
  // Tailscale terminates HTTPS before the loopback HTTP server, so the browser-facing
  // origin is pinned in production; forwarded headers never authorize a write.
  const expectedOrigin = process.env.COACH_OS_PUBLIC_ORIGIN || incoming.origin;
  if (request.headers.get('Origin') !== expectedOrigin) return Response.json({ error: 'Forbidden: Origin mismatch' }, { status: 403, headers: privateHeaders });
  const messageId = params.messageId;
  const email = clientVideoEmail(url.searchParams.get('email'));
  if (!isClientVideoMessageId(messageId) || !email) return Response.json({ error: 'Invalid video request' }, { status: 400, headers: privateHeaders });
  const configured = process.env.COACH_OS_LIBRARY_API_URL;
  if (!configured) return Response.json({ error: 'Communication service is not configured' }, { status: 503, headers: privateHeaders });
  const outcome = await ensureClientVideoArchived(
    { apiUrl: configured, headers: libraryServiceHeaders(), videosDir: clientVideosDir(resolveSessionDataDir()) },
    { messageId, clientEmail: email },
    { waitMs: ARCHIVE_WAIT_MS },
  );
  if (outcome.result === 'archived') return Response.json({ status: 'archived', sizeBytes: outcome.sizeBytes }, { headers: privateHeaders });
  if (outcome.result === 'pending') return Response.json({ status: 'pending', percentComplete: outcome.percentComplete }, { status: 202, headers: privateHeaders });
  return Response.json({ error: `The video could not be archived: ${outcome.error}` }, { status: 502, headers: privateHeaders });
};
