import assert from 'node:assert/strict';
import { test } from 'node:test';
import { needsBrowserTests } from '../scripts/ci-browser-scope.mjs';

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
