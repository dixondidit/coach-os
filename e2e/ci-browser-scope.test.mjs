import assert from 'node:assert/strict';
import { test } from 'node:test';
import { browserSuites, needsBrowserTests } from '../scripts/ci-browser-scope.mjs';

test('a change of only docs, skills, old plans or saved output skips the browser suites', () => {
  assert.equal(needsBrowserTests([
    'docs/testing.md',
    'docs/media/asset-backfill-decisions-2026-10.json',
    '.agents/skills/verify/SKILL.md',
    '.claude/skills/verify',
    '.old-plans/D1-MIGRATION-PLAN.md',
    'output/playwright/client-communication.png',
    'MAP.md',
    'tools/coach-os/README.md',
  ]), false);
});

test('any file the apps, tests or CI read runs the browser suites', () => {
  for (const file of [
    'src/pages/index.astro',
    'src/content/blog/a-post.md',
    'public/sw.js',
    'public/notes.md',
    'tools/coach-os/src/components/BuildDrag.tsx',
    'e2e/plan-builder.smoke.spec.ts',
    '.github/workflows/pr-checks.yml',
    'package-lock.json',
    'db/schema.sql',
    'scripts/ci-browser-scope.mjs',
  ]) {
    assert.equal(needsBrowserTests(['docs/testing.md', file]), true, file);
  }
});

test('an empty change list runs the browser suites', () => {
  assert.equal(needsBrowserTests([]), true);
});

test('the core stays on code PRs and only affected extended groups join it', () => {
  const names = files => browserSuites(files).map(suite => suite.name);
  assert.deepEqual(names(['docs/testing.md']), []);
  const core = names(['src/worker.ts']);
  assert.ok(core.includes('logging') && core.includes('sessions'));
  assert.deepEqual(names(['src/lib/mediaUploads.ts']), [...core, 'media', 'media-contract']);
  assert.deepEqual(names(['src/components/dashboard/SuggestedStills.tsx']), [...core, 'dashboard', 'media', 'media-contract']);
  assert.deepEqual(names(['src/components/dashboard/Nav.tsx']), [...core, 'dashboard']);
  assert.deepEqual(names(['e2e/always-notify-email.smoke.spec.ts']), [...core, 'messaging']);
  assert.deepEqual(names(['src/lib/workoutHistory.ts']), [...core, 'planning', 'reuse', 'dashboard']);
});

test('full CI selects unique existing specs and isolates stateful cases', async () => {
  const { existsSync } = await import('node:fs');
  const all = browserSuites(['docs/testing.md'], true);
  assert.deepEqual(browserSuites([]), all);
  assert.equal(all.find(suite => suite.name === 'media-contract')?.specs, 'e2e/media-contract.smoke.spec.ts');
  const specs = all.flatMap(suite => suite.specs.split(' ').filter(Boolean));
  assert.equal(new Set(specs).size, specs.length);
  for (const spec of specs) assert.ok(existsSync(new URL('../' + spec, import.meta.url)), spec);
  for (const name of ['catalogue', 'library', 'reuse', 'performance']) {
    assert.equal(all.find(suite => suite.name === name).specs.split(' ').length, 1);
  }
});
