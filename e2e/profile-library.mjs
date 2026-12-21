// Run against the built Studio. All timings are diagnostics, never pass/fail thresholds.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from '@playwright/test';

const target = 'Wall Supported Ankle Rotation with Cuff';
const positions = ['Standing', 'Seated', 'Supine', 'Prone', 'Tall Kneeling', 'Half Kneeling', 'Side Lying', 'Quadruped', 'Supported', 'Inclined'];
const movements = ['Hip Rotation', 'Knee Extension', 'Shoulder Flexion', 'Leg Raise', 'Wrist Curl', 'Ankle Inversion', 'Arm Reach', 'Trunk Rotation'];
const variants = ['Isometric', 'with Band', 'Left', 'Right', 'with Cable', 'Assisted', 'Slow Eccentric'];
const names = positions.flatMap(p => movements.flatMap(m => variants.map(v => `${p} ${m} ${v}`)));
const videoCount = 24;

function seed(db, count) {
  const tag = { stableId: 'tag:mobility', type: 'tag', name: 'Mobility', governanceStatus: 'canonical' };
  const modality = { stableId: 'modality:strength', type: 'modality', name: 'Strength', governanceStatus: 'canonical' };
  const mediaAssetTypes = {};
  const exercises = Array.from({ length: count + videoCount }, (_, i) => {
    const animated = i < count;
    const media = Array.from({ length: !animated || i % 5 === 0 || i === count - 1 ? 2 : 0 }, (_, order) => {
      const id = `video-${i}-${order}`;
      mediaAssetTypes[id] = 'video';
      return {
        stableId: `item-${id}`, mediaAssetStableId: id, mediaType: 'video', url: `https://media.example/${id}`,
        displayOrder: order, isPrimary: order === 1, caption: null, accessibilityDescription: null, thumbnail: null,
      };
    });
    return {
      stableId: `exercise:${i}`, sourceId: i + 1, canonicalName: animated ? names[i] : `Video Drill ${i - count}`,
      aliases: [`Alternate name ${i}`], tags: [tag], modalities: [modality], guides: [],
      isActive: i !== count + videoCount - 1, historicalPrescriptionCount: i % 3, directAssignmentCount: 0,
      anatomyDemo: animated ? { motionId: `movement-${i}`, cameraPreset: 'front', playbackConfig: {}, defaultPhase: null, poster: null } : null,
      media, primaryDemo: media[1] ?? null, malformedLegacyFields: [],
    };
  });
  const version = `synthetic-${count}`;
  const snapshot = { version, exercises, vocabulary: [tag, modality], mediaAssetTypes, resolutions: [], unresolvedPrescriptions: [] };
  db.prepare('INSERT INTO library_baselines (version, snapshot_json, pulled_at) VALUES (?, ?, ?)').run(version, JSON.stringify(snapshot), count);
  db.exec('DELETE FROM library_change_fields');
  const last = exercises[count - 1];
  db.prepare("INSERT INTO library_change_fields (stable_id, field, baseline_value, proposed_value, baseline_version) VALUES (?, 'canonicalName', ?, ?, ?)")
    .run(last.stableId, last.canonicalName, target, version);
}

async function measure(page, origin) {
  // The work-state request is issued by LibraryManager's first React effect.
  const [workState] = await Promise.all([
    page.waitForResponse('**/api/exercise-work-state'),
    page.goto(origin + '/library', { waitUntil: 'commit' }).then(response => assert.equal(response.status(), 200)),
  ]);
  await workState.finished();
  await page.locator('#exercise-search').fill(target);
  const result = page.getByRole('button', { name: target, exact: true });
  await result.waitFor();
  const searchMs = await page.evaluate(() => performance.now());
  await result.click();
  await page.waitForFunction(name => document.querySelector('input[aria-label="Exercise name"]')?.value === name, target);
  const timings = await page.evaluate(searchMs => {
    const openMs = performance.now() - searchMs;
    const [nav] = performance.getEntriesByType('navigation');
    const effect = performance.getEntriesByType('resource').find(entry => entry.name.endsWith('/api/exercise-work-state'));
    const props = document.querySelector('#exercise-search').closest('astro-island').getAttribute('props');
    return {
      prepMs: nav.serverTiming.find(t => t.name === 'library-prep').duration,
      responseEndMs: nav.responseEnd, hydratedMs: effect.startTime, searchMs, openMs,
      htmlBytes: nav.decodedBodySize, propsBytes: new TextEncoder().encode(props).length,
    };
  }, searchMs);
  const start = performance.now();
  const index = await fetch(origin + '/api/library-exercise-index');
  const body = await index.text();
  const showIndexMs = performance.now() - start;
  const { exercises } = JSON.parse(body);
  assert.equal(exercises.find(item => item.canonicalName === target).demo.kind, 'anatomy');
  assert.equal(exercises.find(item => item.canonicalName === 'Video Drill 0').demo.id, `video-${exercises.length - videoCount}-1`);
  return { ...timings, showIndexMs, indexBytes: Buffer.byteLength(body) };
}

const dir = mkdtempSync(join(tmpdir(), 'library-profile-'));
process.env.COACH_OS_DB_PATH = join(dir, 'fixture.db');
process.env.COACH_OS_DEFAULTS_ENV = 'none';
process.env.ASTRO_NODE_AUTOSTART = 'disabled';
let browser, server, db;
try {
  execFileSync(process.execPath, ['--import', 'tsx', 'tools/coach-os/src/scripts/upgrade-database.ts']);
  db = new DatabaseSync(process.env.COACH_OS_DB_PATH);
  db.exec("INSERT INTO library_draft_exercises (stable_id, canonical_name) VALUES ('draft-edited', 'Edited local draft')");
  const { handler } = await import('../tools/coach-os/dist/server/entry.mjs');
  server = createServer((req, res) => {
    // Keep thumbnail signing local without disabling Chromium's HTTP cache via page.route().
    if (req.url === '/api/media-assets/previews') {
      res.setHeader('Content-Type', 'application/json');
      return res.end('{"results":[]}');
    }
    handler(req, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch();
  console.log({ node: process.version, chromium: browser.version(), cpu: cpus()[0].model, videoCount });
  for (const count of [56, 560]) {
    seed(db, count);
    for (let run = 1; run <= 3; run++) {
      const page = await browser.newPage();
      for (const cache of ['cold', 'warm']) {
        const metrics = await measure(page, origin);
        const rounded = Object.fromEntries(Object.entries(metrics).map(([key, value]) => [key, Math.round(value * 10) / 10]));
        console.log(JSON.stringify({ count, run, cache, ...rounded }));
      }
      await page.close();
    }
  }
} finally {
  await browser?.close();
  server?.close();
  db?.close();
  rmSync(dir, { recursive: true, force: true });
}
