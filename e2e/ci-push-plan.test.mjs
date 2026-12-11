import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BROWSER_CHECK, BUILD_CHECK, planPush } from '../scripts/ci-push-plan.mjs';

const repo = 'owner/repo';
const before = 'b'.repeat(40);
const sha = 'c'.repeat(40);
const head = 'd'.repeat(40);

/** A fake GitHub API: one merged PR whose head is `behind` commits behind main. */
function github({ behind = 0, files = ['src/pages/index.astro'], passed = [BUILD_CHECK, BROWSER_CHECK], pulls } = {}) {
  const calls = [];
  const routes = {
    [`repos/${repo}/commits/${sha}/pulls`]: pulls ?? [
      { number: 7, merged_at: null, merge_commit_sha: 'e'.repeat(40), head: { sha: 'f'.repeat(40) } },
      { number: 9, merged_at: '2026-11-11T00:00:00Z', merge_commit_sha: sha, head: { sha: head } },
    ],
    [`repos/${repo}/compare/${before}...${head}`]: { behind_by: behind },
    [`repos/${repo}/compare/${before}...${sha}`]: { files: files.map((filename) => ({ filename })) },
  };
  for (const name of [BUILD_CHECK, BROWSER_CHECK]) {
    routes[`repos/${repo}/commits/${head}/check-runs?check_name=${encodeURIComponent(name)}`] = {
      check_runs: [{ conclusion: 'failure' }, ...(passed.includes(name) ? [{ conclusion: 'success' }] : [])],
    };
  }
  const api = async (path) => {
    calls.push(path);
    if (!(path in routes)) throw new Error(`unexpected API call ${path}`);
    return routes[path];
  };
  return { api, calls };
}

test('a merge from a stale base reruns the build and the browser suites', async () => {
  const plan = await planPush({ repo, sha, before, api: github({ behind: 4 }).api });
  assert.equal(plan.build, true);
  assert.equal(plan.browser, true);
  assert.match(plan.reasons[0], /PR #9 \(head ddddddd\) was 4 commits behind main/);
});

test('a merge that already contained main skips the checks its head passed', async () => {
  const plan = await planPush({ repo, sha, before, api: github({ behind: 0 }).api });
  assert.deepEqual([plan.build, plan.browser], [false, false]);
});

test('an up-to-date merge reruns a check its head never passed', async () => {
  const onlyBuilt = await planPush({ repo, sha, before, api: github({ passed: [BUILD_CHECK] }).api });
  assert.deepEqual([onlyBuilt.build, onlyBuilt.browser], [false, true]);
  const onlyBrowser = await planPush({ repo, sha, before, api: github({ passed: [BROWSER_CHECK] }).api });
  assert.deepEqual([onlyBrowser.build, onlyBrowser.browser], [true, false]);
});

test('a stale merge of only docs rebuilds but skips the browser suites', async () => {
  const plan = await planPush({ repo, sha, before, api: github({ behind: 2, files: ['docs/testing.md', 'MAP.md'] }).api });
  assert.deepEqual([plan.build, plan.browser], [true, false]);
});

test('a change too large for the compare API to list runs the browser suites', async () => {
  const files = Array.from({ length: 300 }, (_, index) => `docs/note-${index}.md`);
  const plan = await planPush({ repo, sha, before, api: github({ behind: 1, files }).api });
  assert.equal(plan.browser, true);
});

test('a direct push with no merged pull request runs every check', async () => {
  const { api, calls } = github({ pulls: [] });
  assert.deepEqual(await planPush({ repo, sha, before, api }), {
    build: true,
    browser: true,
    reasons: [`ccccccc was pushed directly, not merged from a pull request; running every check.`],
  });
  assert.equal(calls.length, 1);
});

test('a push with no previous main commit runs every check without asking GitHub', async () => {
  for (const missing of [undefined, '', '0'.repeat(40)]) {
    const { api, calls } = github();
    const plan = await planPush({ repo, sha, before: missing, api });
    assert.deepEqual([plan.build, plan.browser], [true, true]);
    assert.equal(calls.length, 0);
  }
});
