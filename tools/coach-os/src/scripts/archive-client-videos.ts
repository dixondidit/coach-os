import 'dotenv/config';
import { prepareVideoReplays } from '../lib/clientVideoReplays';
import { archiveClientVideos, archiveRunSummary, clientVideosDir, resolveSessionDataDir } from '../lib/clientVideoArchive';
import { applyCoachDefaults } from '../lib/coachDefaults';
import { libraryServiceHeaders } from '../lib/libraryApi';

applyCoachDefaults();

/**
 * Hourly VM job (issue #278): copy every ready client message video from
 * Cloudflare Stream to `<session data dir>/client-videos/` before Stream's
 * 90-day deletion, then record archived_at in D1. Exits 1 if any video failed;
 * the next run retries it. See INSTALL.md, step 8.
 */
const apiUrl = process.env.COACH_OS_LIBRARY_API_URL;
if (!apiUrl) {
  console.error('COACH_OS_LIBRARY_API_URL is required');
  process.exit(1);
}

const options = {
  apiUrl,
  headers: libraryServiceHeaders(),
  videosDir: clientVideosDir(resolveSessionDataDir()),
  log: (line: string) => console.log(line),
};
const result = await archiveClientVideos(options);
console.log(archiveRunSummary(result));
if (result.error || result.failed > 0) process.exitCode = 1;

if (process.env.COACH_OS_VIDEO_REPLAYS === 'true') {
  const { prepared, failed } = await prepareVideoReplays(options);
  console.log(`Exercise playback copies: ${prepared} prepared, ${failed} failed`);
  if (failed) process.exitCode = 1;
}
