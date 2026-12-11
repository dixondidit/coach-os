import 'dotenv/config';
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

const result = await archiveClientVideos({
  apiUrl,
  headers: libraryServiceHeaders(),
  videosDir: clientVideosDir(resolveSessionDataDir()),
  log: line => console.log(line),
});
console.log(archiveRunSummary(result));
if (result.error || result.failed > 0) process.exitCode = 1;
