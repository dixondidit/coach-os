#!/usr/bin/env node
/**
 * Generate English caption tracks for spoken-instruction videos through the
 * production admin API (Cloudflare Stream speech-to-text; ADR 0011).
 *
 *   node scripts/media-captions.mjs               # preview: which videos are eligible
 *   node scripts/media-captions.mjs --execute     # request generation for all eligible
 *   node scripts/media-captions.mjs --status      # caption track state for every spoken video
 *   node scripts/media-captions.mjs --refresh     # re-read Cloudflare for every track still processing
 *
 * Eligible = Stream video, managed, active, provider-ready, flagged as spoken
 * instruction, and no English track that is not in error. Each video gets its
 * own command key (see captionCommandKey), so a re-run with the same label
 * replays instead of generating twice. Credentials come from
 * tools/coach-os/.env (COACH_OS_LIBRARY_API_URL, COACH_OS_SERVICE_ID,
 * COACH_OS_SERVICE_SECRET) or the environment.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCoachOsEnvironmentFile } from './media-rollout-smoke.mjs';

const COACH_OS_ENV_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../tools/coach-os/.env');
// Cloudflare rate-limits caption generation; the route fires a chunk in
// parallel, so keep chunks small and pause between them.
const BATCH = 4;
const PAUSE_MS = 4000;

function readConfiguration(environment) {
  const required = (name) => {
    const value = environment[name]?.trim();
    if (!value) throw new Error(`${name} is required (tools/coach-os/.env or the environment)`);
    return value;
  };
  const baseUrl = new URL(required('COACH_OS_LIBRARY_API_URL'));
  if (baseUrl.protocol !== 'https:') throw new Error('COACH_OS_LIBRARY_API_URL must be https');
  return { baseUrl: baseUrl.origin, headers: { 'Content-Type': 'application/json', 'CF-Access-Client-Id': required('COACH_OS_SERVICE_ID'), 'CF-Access-Client-Secret': required('COACH_OS_SERVICE_SECRET') } };
}

async function listSpokenVideos(config, fetchImplementation = fetch) {
  const assets = [];
  let cursor = null;
  do {
    const url = new URL('/api/admin/media/catalogue', config.baseUrl);
    url.searchParams.set('pageSize', '200');
    if (cursor) url.searchParams.set('cursor', cursor);
    const response = await fetchImplementation(url, { headers: config.headers });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`catalogue: HTTP ${response.status} ${payload.error || ''}`);
    assets.push(...(payload.assets || []));
    cursor = payload.nextCursor || payload.cursor || null;
    if (!payload.assets?.length) break;
  } while (cursor);
  return assets.filter((asset) => asset.provider === 'cloudflare-stream' && asset.containsSpokenInstruction);
}

function englishTrack(asset) {
  return (asset.captionTracks || []).find((track) => track.language === 'en');
}

export function eligibleForGeneration(asset) {
  const track = englishTrack(asset);
  return asset.managementStatus === 'managed' && asset.lifecycleStatus === 'active' && asset.processingState === 'ready' && (!track || track.status === 'error');
}

// The generate-batch command key for one eligible video. A video with no
// English track gets `media-captions:<label>:<stableId>`. A track Cloudflare
// later marked as error may already carry a succeeded action under that key,
// so its retry gets `media-captions:<label>:retry:<stableId>` and reaches
// Cloudflare instead of replaying the old success. Both keys are stable, so a
// same-label re-run after a crash replays; another deliberate retry of the
// same video needs a new --label.
export function captionCommandKey(asset, label) {
  return englishTrack(asset)?.status === 'error'
    ? `media-captions:${label}:retry:${asset.stableId}`
    : `media-captions:${label}:${asset.stableId}`;
}

async function main() {
  const args = process.argv.slice(2);
  const execute = args.includes('--execute');
  const status = args.includes('--status');
  const refresh = args.includes('--refresh');
  const labelIndex = args.indexOf('--label');
  const label = labelIndex >= 0 ? args[labelIndex + 1] : new Date().toISOString().slice(0, 10);
  if (!/^[A-Za-z0-9._-]{1,60}$/.test(label || '')) throw new Error('--label must be 1-60 plain characters');
  const config = readConfiguration({ ...readCoachOsEnvironmentFile(COACH_OS_ENV_PATH), ...process.env });
  const spoken = await listSpokenVideos(config);
  spoken.sort((a, b) => (a.title || '').localeCompare(b.title || ''));

  if (refresh) {
    // Track state only changes when something re-reads it from Cloudflare;
    // nothing refreshes automatically, so this is how processing becomes ready.
    const pending = spoken.filter((asset) => englishTrack(asset)?.status === 'processing');
    process.stdout.write(`${pending.length} tracks still processing; refreshing from Cloudflare\n`);
    const counts = {};
    for (const asset of pending) {
      const response = await fetch(`${config.baseUrl}/api/admin/media/assets/${encodeURIComponent(asset.stableId)}/captions/refresh`, {
        method: 'POST', headers: config.headers, body: JSON.stringify({ commandKey: `media-captions:refresh:${label}:${Date.now()}:${asset.stableId}` }),
      });
      const payload = await response.json().catch(() => ({}));
      const track = (payload.state?.tracks || payload.state?.captionTracks || []).find((candidate) => candidate.language === 'en');
      const state = response.ok ? (track?.status || 'none') : `error ${response.status}`;
      counts[state] = (counts[state] || 0) + 1;
      process.stdout.write(`${state.padEnd(12)} ${asset.title}${payload.error ? `  (${payload.error})` : ''}\n`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    process.stdout.write(`\n${JSON.stringify(counts)}\n`);
    return;
  }

  if (status) {
    for (const asset of spoken) {
      const track = englishTrack(asset);
      process.stdout.write(`${track ? `${track.status.padEnd(10)} ${track.origin}` : 'none      '.padEnd(20)}  ${asset.title}\n`);
    }
    const counts = spoken.reduce((acc, asset) => { const key = englishTrack(asset)?.status || 'none'; acc[key] = (acc[key] || 0) + 1; return acc; }, {});
    process.stdout.write(`\n${spoken.length} spoken videos: ${JSON.stringify(counts)}\n`);
    return;
  }

  const eligible = spoken.filter(eligibleForGeneration);
  process.stdout.write(`${spoken.length} spoken-instruction videos, ${eligible.length} eligible for English caption generation\n`);
  for (const asset of spoken) {
    const track = englishTrack(asset);
    const why = eligibleForGeneration(asset) ? 'eligible' : track ? `has en track (${track.status})` : `${asset.managementStatus}/${asset.lifecycleStatus}/${asset.processingState}`;
    process.stdout.write(`${eligibleForGeneration(asset) ? '✓' : '·'} ${(asset.durationSeconds ?? 0).toFixed(0).padStart(4)}s  ${asset.title}  [${why}]\n`);
  }
  if (!execute) { process.stdout.write('\nPreview only. Re-run with --execute to request generation.\n'); return; }

  const outcomes = [];
  for (let index = 0; index < eligible.length; index += BATCH) {
    const chunk = eligible.slice(index, index + BATCH);
    const response = await fetch(`${config.baseUrl}/api/admin/media/captions/generate-batch`, {
      method: 'POST', headers: config.headers,
      body: JSON.stringify({ language: 'en', confirmedCostAndAccuracy: true, items: chunk.map((asset) => ({ stableId: asset.stableId, commandKey: captionCommandKey(asset, label) })) }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!payload.outcomes) throw new Error(`generate-batch: HTTP ${response.status} ${payload.error || ''}`);
    outcomes.push(...payload.outcomes);
    if (index + BATCH < eligible.length) await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
    for (const outcome of payload.outcomes) {
      const asset = chunk.find((candidate) => candidate.stableId === outcome.stableId);
      process.stdout.write(`${outcome.status === 'succeeded' ? '✓' : '✗'} ${asset?.title || outcome.stableId}  ${outcome.status}${outcome.track ? ` → ${outcome.track.status}` : ''}${outcome.error ? `: ${outcome.error}` : ''}\n`);
    }
  }
  const bad = outcomes.filter((outcome) => outcome.status !== 'succeeded');
  process.stdout.write(`\n${outcomes.length - bad.length} requested, ${bad.length} failed or indeterminate. Cloudflare processes asynchronously; check with --status.\n`);
  if (bad.length) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; });
}
