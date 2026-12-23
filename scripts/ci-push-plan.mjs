// On a push to main, reuse checks only for an up-to-date, tested PR.
// Verify direct pushes, stale merges and incomplete PR runs independently.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { browserSuites, needsBrowserTests } from './ci-browser-scope.mjs';

export const BUILD_CHECK = 'Build, Unit Tests & Demo Boot';
export const BROWSER_CHECK = 'Core E2E Browser Suite';
// GitHub's compare API lists at most 300 changed files.
const COMPARE_FILE_LIMIT = 300;
const NO_COMMIT = /^0+$/;

/**
 * @param {{ repo: string, sha: string, before: string, api: (path: string) => Promise<any> }} input
 * @returns {Promise<{ build: boolean, browser: boolean, reasons: string[], files?: string[] }>}
 */
export async function planPush({ repo, sha, before, api }) {
  if (!before || NO_COMMIT.test(before)) {
    return { build: true, browser: true, reasons: ['Main had no previous commit to compare with; running every check.'] };
  }

  const pulls = await api(`repos/${repo}/commits/${sha}/pulls`);
  const merged = pulls.find((pull) => pull.merged_at && pull.merge_commit_sha === sha);
  if (!merged) {
    return { build: true, browser: true, reasons: [`${short(sha)} was pushed directly, not merged from a pull request; running every check.`] };
  }

  const head = merged.head.sha;
  const [staleness, change, buildPassed, browserPassed] = await Promise.all([
    api(`repos/${repo}/compare/${before}...${head}`),
    api(`repos/${repo}/compare/${before}...${sha}`),
    passed(api, repo, head, BUILD_CHECK),
    passed(api, repo, head, BROWSER_CHECK),
  ]);
  const behind = staleness.behind_by;
  const upToDate = behind === 0;
  const changed = change.files ?? [];
  const files = changed.length >= COMPARE_FILE_LIMIT ? [] :
    changed.flatMap(file => [file.filename, file.previous_filename].filter(Boolean));
  const reachable = needsBrowserTests(files);

  const pr = `PR #${merged.number} (head ${short(head)})`;
  const reasons = [upToDate
    ? `${pr} already contained main, so main now has the tree its checks ran on.`
    : `${pr} was ${behind} commit${behind === 1 ? '' : 's'} behind main, so main now has a tree no check has seen.`];

  const build = reachable && !(upToDate && buildPassed);
  reasons.push(build
    ? `Build job runs${upToDate ? ' (it never passed on that head)' : ''}.`
    : 'Build skipped for documentation or an already tested head.');

  let browser;
  if (!reachable) {
    browser = false;
    reasons.push(`Browser suites skipped: all ${files.length} changed files are docs, skills or saved output.`);
  } else if (upToDate && browserPassed) {
    browser = false;
    reasons.push('Browser suites skipped: they passed on that head.');
  } else {
    browser = true;
    reasons.push(`Browser suites run${upToDate ? ' (they never passed on that head)' : ''}.`);
  }
  return { build, browser, reasons, files };
}

async function passed(api, repo, sha, checkName) {
  const runs = await api(`repos/${repo}/commits/${sha}/check-runs?check_name=${encodeURIComponent(checkName)}`);
  return runs.check_runs.some((run) => run.conclusion === 'success');
}

function short(sha) {
  return sha.slice(0, 7);
}

function ghApi(path) {
  return Promise.resolve(JSON.parse(execFileSync('gh', ['api', path], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { GITHUB_REPOSITORY: repo, GITHUB_SHA: sha, PUSH_BEFORE: before, GITHUB_OUTPUT: output } = process.env;
  if (!repo || !sha) throw new Error('GITHUB_REPOSITORY and GITHUB_SHA must be set.');
  const plan = await planPush({ repo, sha, before, api: ghApi });
  for (const reason of plan.reasons) console.log(reason);
  const suites = plan.browser ? browserSuites(plan.files ?? []) : [];
  if (output) appendFileSync(output, 'build=' + plan.build + '\nrun=' + plan.browser + '\nsuites=' + JSON.stringify(suites) + '\n');
}
