import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDemoMediaServer } from './media-mock-server.mjs';
import { runDemoSeed } from './seed-demo.mjs';

const demoDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(demoDir, '../..');
const coachOsDir = path.join(rootDir, 'tools/coach-os');
const demoStateDir = path.join(rootDir, '.demo-state');
const verifyMode = process.argv.includes('--verify');

const WORKER_PORT = Number(process.env.DEMO_WORKER_PORT || 4321);
const COACH_OS_PORT = Number(process.env.DEMO_COACH_OS_PORT || 4322);
const MEDIA_PORT = Number(process.env.DEMO_MEDIA_PORT || 4325);

const mediaOrigin = `http://127.0.0.1:${MEDIA_PORT}`;
const workerOrigin = `http://127.0.0.1:${WORKER_PORT}`;
const coachOsOrigin = `http://127.0.0.1:${COACH_OS_PORT}`;

function demoSeedNeedsRefresh() {
  const readyPath = path.join(demoStateDir, 'ready.json');
  if (
    !existsSync(readyPath)
    || !existsSync(path.join(demoStateDir, 'coach.db'))
    || !existsSync(path.join(demoStateDir, 'wrangler-state'))
  ) {
    return true;
  }
  try {
    const ready = JSON.parse(readFileSync(readyPath, 'utf8'));
    return ready?.mediaOrigin !== mediaOrigin;
  } catch {
    return true;
  }
}

if (demoSeedNeedsRefresh()) {
  await runDemoSeed();
}

const demoWorkerVars = {
  CF_ACCESS_TEAM_DOMAIN: 'https://local-demo.cloudflareaccess.com',
  CF_ACCESS_AUDIENCE_TAG: 'local-demo-audience',
  CF_ACCESS_LIBRARY_AUDIENCE_TAG: 'local-demo-service-audience',
  CF_ACCESS_MOCK_MODE: 'true',
  CF_ACCESS_MOCK_SERVICE_SUB: '',
  CF_ACCESS_LIBRARY_SERVICE_SUB: 'mock-user-id',
  CF_MEDIA_ACCOUNT_ID: 'demo-account-hash',
  CF_MEDIA_API_BASE_URL: mediaOrigin,
  CF_IMAGES_API_TOKEN: 'local-demo-images-token',
  CF_STREAM_API_TOKEN: 'local-demo-stream-token',
  CF_IMAGES_SIGNING_KEY: 'local-demo-images-signing-key',
  MEDIA_CATALOGUE_READ_ENABLED: 'true',
  MEDIA_CATALOGUE_MANAGE_ENABLED: 'true',
  MEDIA_SIGNED_DELIVERY_ENABLED: 'true',
  MEDIA_STILL_TRANSFORM_ORIGIN: mediaOrigin,
  INTAKE_TURNSTILE_OPTIONAL: 'true',
  PUBLIC_TURNSTILE_SITE_KEY: '1x00000000000000000000AA',
  COACH_EMAIL: 'coach@example.com',
  COACH_DISPLAY_NAME: 'Coach',
  COACH_APP_NAME: 'Coach OS',
  COACH_BRAND_TITLE: 'Coach OS',
  COACH_APP_SHORT_NAME: 'Coach OS',
  COACH_STORAGE_PREFIX: 'coach-os',
  PUBLIC_ORIGIN: workerOrigin,
  COACH_DASHBOARD_ADDRESS: `127.0.0.1:${WORKER_PORT}/dashboard`,
  PUBLIC_HOME_URL: '/',
  LOGIN_REDIRECT_URL: '/',
  SUPPORT_URL: '/dashboard/guides/install',
  SUPPORT_EMAIL: 'coach@example.com',
  PRIVACY_URL: '',
  EMAIL_FROM: 'notifications@coaching.example',
  COACH_ALERT_EMAIL: 'coach@example.com',
  VAPID_SUBJECT: 'mailto:coach@example.com',
  COACH_OS_PUBLIC_ORIGIN: coachOsOrigin,
  ANATOMY_RIG_ASSET_BASE_URL: process.env.ANATOMY_RIG_ASSET_BASE_URL || '',
  COACH_DEFAULT_TIME_ZONE: 'UTC',
  MEDIA_METADATA_PREFIX: 'coachOs',
};

const demoWranglerConfigPath = path.join(demoStateDir, 'wrangler.demo.jsonc');
mkdirSync(demoStateDir, { recursive: true });
writeFileSync(
  demoWranglerConfigPath,
  `${JSON.stringify({
    name: 'coach-os-demo',
    compatibility_date: '2025-01-01',
    compatibility_flags: ['nodejs_compat'],
    vars: demoWorkerVars,
    d1_databases: [
      {
        binding: 'DB',
        database_name: 'coach-os-db',
        database_id: '00000000-0000-0000-0000-000000000000',
      },
    ],
  }, null, 2)}\n`,
  'utf8',
);

const demoEnv = {
  ...process.env,
  ...demoWorkerVars,
  ASTRO_DEV_BACKGROUND: '1',
  E2E_D1_PERSIST_PATH: path.join(demoStateDir, 'wrangler-state'),
  E2E_WRANGLER_CONFIG_PATH: demoWranglerConfigPath,
};

const coachOsEnv = {
  ...demoEnv,
  COACH_OS_DB_PATH: path.join(demoStateDir, 'coach.db'),
  COACH_OS_SESSION_DATA_DIR: path.join(demoStateDir, 'session-data'),
  COACH_OS_FOLLOW_UPS_DIR: path.join(demoStateDir, 'session-data/follow-ups'),
  COACH_OS_LIBRARY_API_URL: workerOrigin,
};

const mediaServer = await startDemoMediaServer({ port: MEDIA_PORT });
console.log(`Mock media server running at ${mediaOrigin}`);

const children = [];
function appendTail(current, chunk) {
  const combined = current + chunk.toString('utf8');
  return combined.length > 8192 ? combined.slice(-8192) : combined;
}
function startProcess(label, command, args, cwd, env) {
  const child = spawn(command, args, {
    cwd,
    env,
    stdio: verifyMode ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  });
  const entry = { label, child, logs: '' };
  if (verifyMode) {
    child.stdout?.on('data', (chunk) => { entry.logs = appendTail(entry.logs, chunk); });
    child.stderr?.on('data', (chunk) => { entry.logs = appendTail(entry.logs, chunk); });
  }
  children.push(entry);
  return child;
}

const astroBin = path.join(rootDir, 'node_modules/.bin/astro');
const coachAstroBin = path.join(coachOsDir, 'node_modules/.bin/astro');
startProcess('worker', astroBin, ['dev', '--host', '127.0.0.1', '--port', String(WORKER_PORT)], rootDir, demoEnv);
startProcess('coach-os', coachAstroBin, ['dev', '--host', '127.0.0.1', '--port', String(COACH_OS_PORT)], coachOsDir, coachOsEnv);

async function shutdown(code = 0) {
  for (const { child } of children) {
    if (!child.killed) {
      child.kill('SIGTERM');
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 400));
  for (const { child } of children) {
    if (child.exitCode === null) {
      child.kill('SIGKILL');
    }
  }
  mediaServer.close();
  process.exit(code);
}

process.on('SIGINT', () => void shutdown(0));
process.on('SIGTERM', () => void shutdown(0));

async function waitForReady(url, label, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'not reachable';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.status < 500) return res;
      lastError = `HTTP ${res.status}`;
    } catch (error) {
      lastError = String(error?.message || error);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Timed out waiting for ${label} at ${url}: ${lastError}`);
}

async function checkEndpoint(url, expectedStatus, expectText) {
  const res = await fetch(url, { redirect: 'manual' });
  const body = await res.text();
  assert.equal(res.status, expectedStatus, `${url} answered ${res.status}: ${body.slice(0, 300)}`);
  if (expectText) {
    assert.ok(body.includes(expectText), `${url} missing expected content "${expectText}"`);
  }
  return body;
}

if (verifyMode) {
  try {
    await waitForReady(`${mediaOrigin}/health`, 'mock media server');
    await waitForReady(`${workerOrigin}/`, 'Client Worker app');
    await waitForReady(`${coachOsOrigin}/`, 'Coach OS studio');

    await checkEndpoint(`${mediaOrigin}/health`, 200, '"ok":true');
    await checkEndpoint(`${workerOrigin}/`, 200, 'Open Client Dashboard');
    await checkEndpoint(`${workerOrigin}/manifest.webmanifest`, 200, 'Coach OS');
    await checkEndpoint(`${workerOrigin}/dashboard`, 200, 'Coach OS');
    await checkEndpoint(`${workerOrigin}/dashboard?impersonate=${encodeURIComponent('alex.rivera@example.com')}`, 200, 'Full Body Tempo');
    await checkEndpoint(`${workerOrigin}/dashboard/library?impersonate=${encodeURIComponent('alex.rivera@example.com')}`, 200, 'Goblet Squat');
    await checkEndpoint(`${workerOrigin}/dashboard/messages?impersonate=${encodeURIComponent('alex.rivera@example.com')}`, 200, 'Messages');
    await checkEndpoint(`${workerOrigin}/dashboard/progress?impersonate=${encodeURIComponent('alex.rivera@example.com')}`, 200, 'Progress');
    await checkEndpoint(`${workerOrigin}/dashboard/sessions?impersonate=${encodeURIComponent('alex.rivera@example.com')}`, 200, 'Sessions');
    await checkEndpoint(`${workerOrigin}/api/session-recaps?impersonate=${encodeURIComponent('alex.rivera@example.com')}`, 200, 'Romanian Deadlift');
    await checkEndpoint(`${workerOrigin}/intake/demo-intake-token-01`, 200, 'Taylor Morgan');

    // Verify seeded media delivery (signed URL + mock still fetch) and Stream playback signing + manifests.
    const fullImageBody = await checkEndpoint(
      `${workerOrigin}/api/media/delivery/${encodeURIComponent('media-asset:demo-goblet-squat')}?impersonate=${encodeURIComponent('alex.rivera@example.com')}`,
      200,
      'imagedelivery.net/demo-account/demo-img-goblet-squat/public',
    );
    const fullImageUrl = JSON.parse(fullImageBody)?.delivery?.url;
    assert.ok(typeof fullImageUrl === 'string' && fullImageUrl.includes('sig='), 'Expected HMAC signature on demo image delivery URL');

    const stillBody = await checkEndpoint(
      `${workerOrigin}/api/media/delivery/${encodeURIComponent('media-asset:demo-goblet-squat')}?variant=still&impersonate=${encodeURIComponent('alex.rivera@example.com')}`,
      200,
      `${mediaOrigin}/cdn-cgi/image/`,
    );
    const stillUrl = JSON.parse(stillBody)?.delivery?.url;
    assert.ok(typeof stillUrl === 'string' && stillUrl.startsWith(`${mediaOrigin}/cdn-cgi/image/`));
    const stillAssetRes = await fetch(stillUrl);
    assert.equal(stillAssetRes.status, 200, `Mock still fetch returned ${stillAssetRes.status}`);
    assert.equal(stillAssetRes.headers.get('content-type'), 'image/png');

    const playbackBody = await checkEndpoint(
      `${workerOrigin}/api/media/playback/${encodeURIComponent('media-asset:demo-rdl-video')}?impersonate=${encodeURIComponent('alex.rivera@example.com')}`,
      200,
      'demo-stream-playback-token',
    );
    const playbackUrl = JSON.parse(playbackBody)?.delivery?.iframeUrl;
    assert.ok(
      typeof playbackUrl === 'string' && playbackUrl.startsWith(`${mediaOrigin}/demo-stream-playback-token/iframe`),
      `Expected app-returned loopback player URL, got: ${playbackUrl}`,
    );
    const playerHtml = await checkEndpoint(playbackUrl, 200, '<source src="');
    const sourceMatch = /<source src="([^"]+)"/.exec(playerHtml);
    assert.ok(sourceMatch?.[1], 'Demo player HTML missing <source> element');
    const mp4Url = new URL(sourceMatch[1], playbackUrl).toString();
    const mp4Res = await fetch(mp4Url);
    assert.equal(mp4Res.status, 200, `Demo MP4 returned ${mp4Res.status}`);
    assert.ok((mp4Res.headers.get('content-type') || '').includes('video/mp4'));
    const mp4Bytes = Buffer.from(await mp4Res.arrayBuffer());
    assert.ok(mp4Bytes.includes(Buffer.from('ftyp')), 'Demo MP4 missing ftyp box');
    const rangeRes = await fetch(mp4Url, { headers: { Range: 'bytes=0-63' } });
    assert.equal(rangeRes.status, 206, 'Demo MP4 must support HTTP 206 Range requests');

    const m3u8Url = `${mediaOrigin}/demo-stream-playback-token/manifest/video.m3u8`;
    const m3u8Body = await checkEndpoint(m3u8Url, 200, '#EXTM3U');
    const segmentRel = m3u8Body.split(/\r?\n/).find((line) => line && !line.startsWith('#'));
    assert.ok(segmentRel, 'HLS playlist missing media segment');
    const segmentRes = await fetch(new URL(segmentRel, m3u8Url));
    assert.equal(segmentRes.status, 200, `HLS segment returned ${segmentRes.status}`);
    assert.ok((segmentRes.headers.get('content-type') || '').includes('video/mp2t'));
    const segmentBytes = new Uint8Array(await segmentRes.arrayBuffer());
    assert.equal(segmentBytes[0], 0x47, 'HLS segment must start with MPEG-TS sync byte 0x47');

    const watchHtml = await checkEndpoint(`${mediaOrigin}/demo-stream-rdl/watch`, 200, '<source src="');
    assert.ok(watchHtml.includes('<video'), 'Demo /watch page must render <video> element');

    const mpdUrl = `${mediaOrigin}/demo-stream-playback-token/manifest/video.mpd`;
    const mpdBody = await checkEndpoint(mpdUrl, 200, '<MPD');
    const segTmplMatch = /<SegmentTemplate[^>]*initialization="([^"]+)"[^>]*media="([^"]+)"/.exec(mpdBody);
    assert.ok(segTmplMatch?.[1] && segTmplMatch?.[2], 'DASH MPD missing SegmentTemplate initialization/media attributes');
    const initRel = segTmplMatch[1].replaceAll('$RepresentationID$', '0');
    const chunkRel = segTmplMatch[2].replaceAll('$RepresentationID$', '0').replaceAll('$Number%05d$', '00001');
    const dashInitRes = await fetch(new URL(initRel, mpdUrl));
    assert.equal(dashInitRes.status, 200, `DASH init segment returned ${dashInitRes.status}`);
    assert.ok((dashInitRes.headers.get('content-type') || '').includes('video/mp4'));
    const dashInitBytes = Buffer.from(await dashInitRes.arrayBuffer());
    assert.ok(dashInitBytes.includes(Buffer.from('ftyp')) && dashInitBytes.includes(Buffer.from('moov')), 'DASH init missing ftyp/moov boxes');
    const dashChunkRes = await fetch(new URL(chunkRel, mpdUrl));
    assert.equal(dashChunkRes.status, 200, `DASH media segment returned ${dashChunkRes.status}`);
    assert.ok((dashChunkRes.headers.get('content-type') || '').includes('video/mp4'));
    const dashChunkBytes = Buffer.from(await dashChunkRes.arrayBuffer());
    assert.ok(dashChunkBytes.includes(Buffer.from('moof')) && dashChunkBytes.includes(Buffer.from('mdat')), 'DASH chunk missing moof/mdat boxes');

    await checkEndpoint(`${coachOsOrigin}/`, 200, 'Alex Rivera');
    await checkEndpoint(`${coachOsOrigin}/`, 200, 'Samira Patel');
    await checkEndpoint(`${coachOsOrigin}/clients`, 302);
    await checkEndpoint(`${coachOsOrigin}/library`, 200, 'Goblet Squat');
    await checkEndpoint(`${coachOsOrigin}/media`, 200, 'Media Catalogue');
    await checkEndpoint(`${coachOsOrigin}/builder/alex.rivera@example.com`, 200, 'Alex Rivera');
    await checkEndpoint(`${coachOsOrigin}/follow-ups`, 200, 'Send tempo pacing note before Friday session');

    // The seeded Instruction Vocabulary baseline must be the snapshot the Worker publishes.
    const publishedVocabulary = JSON.parse(await checkEndpoint(`${workerOrigin}/api/admin/instruction-vocabulary/snapshot`, 200));
    const localVocabulary = JSON.parse(await checkEndpoint(`${coachOsOrigin}/api/instruction-vocabulary-changes`, 200));
    assert.deepEqual(
      { version: localVocabulary.version, definitions: localVocabulary.baselineDefinitions },
      publishedVocabulary,
      'Seeded Instruction Vocabulary baseline differs from the published snapshot',
    );

    console.log('✅ Zero-account demo verification succeeded across Worker, Coach OS, and mock media endpoints.');
    await shutdown(0);
  } catch (error) {
    console.error('❌ Demo verification failed:', error);
    for (const { label, logs } of children) {
      if (logs) console.error(`\n--- ${label} log tail ---\n${logs}`);
    }
    await shutdown(1);
  }
} else {
  console.log(`\nCoach OS demo running:\n  Client App:  ${workerOrigin}/dashboard\n  Coach OS:    ${coachOsOrigin}/\n  Mock Media:  ${mediaOrigin}/health\n`);
}
