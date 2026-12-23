import { openAsBlob } from 'node:fs';
import { clientVideoArchivePath, type ArchiveOptions } from './clientVideoArchive';

type ReplayJob = { clientEmail: string; messageId: string; ticket: string; sizeBytes: number };

async function send(options: ArchiveOptions, body: object, part?: { ticket: string; number: number }) {
  const response = await (options.fetch ?? fetch)(new URL('/api/admin/communication/videos/replays', options.apiUrl), {
    method: part ? 'PUT' : 'POST',
    headers: {
      ...options.headers,
      ...(part ? { 'Content-Type': 'video/mp4', 'X-Replay-Ticket': part.ticket, 'X-Replay-Part': String(part.number) }
        : { 'Content-Type': 'application/json' }),
    },
    body: body instanceof Blob ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(part ? 5 * 60_000 : 30_000),
    redirect: 'error',
  });
  if (!response.ok) throw new Error(`Replay request failed (HTTP ${response.status})`);
  return response.json();
}

/** Run after the regular Stream archive pass. Read only the individual MP4s
 * claimed by the Worker. Failed tickets are retried by the next hourly run. */
export async function prepareVideoReplays(options: ArchiveOptions) {
  const { videos } = await send(options, { action: 'claim' }) as { videos: ReplayJob[] };
  let failed = 0;
  for (const { clientEmail, messageId, ticket, sizeBytes } of videos) {
    try {
      const path = clientVideoArchivePath(options.videosDir, clientEmail, messageId);
      if (!path) throw new Error('Invalid archive reference');
      const file = await openAsBlob(path, { type: 'video/mp4' });
      if (file.size !== sizeBytes || !file.size) throw new Error('Archive size mismatch');
      const { ready, partSize } = await send(options, { action: 'start', ticket }) as { ready?: boolean; partSize: number };
      if (ready) continue;
      if (!Number.isSafeInteger(partSize) || partSize < 1) throw new Error('Invalid replay part size');
      const parts = [];
      for (let offset = 0; offset < file.size; offset += partSize) {
        const part = file.slice(offset, offset + partSize);
        parts.push(await send(options, part, { ticket, number: parts.length + 1 }));
      }
      await send(options, { action: 'complete', ticket, parts });
    } catch {
      failed++;
      options.log?.(`Playback copy unavailable for ${messageId}. Check the archive and Worker before the next attempt.`);
    }
  }
  return { prepared: videos.length - failed, failed };
}
