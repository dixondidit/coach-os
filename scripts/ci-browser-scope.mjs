// Decides whether a pull request's changed files can reach the browser
// suites. Docs, agent skills, retired plans and saved output (screenshots,
// reports) cannot, so a PR that changes only those skips the browser jobs and
// the aggregate "Browser regression tests" check passes within seconds.
//
// Usage: git diff --name-only BASE HEAD | node scripts/ci-browser-scope.mjs [NAME]
// Prints the decision, and appends NAME=true|false (NAME defaults to run) to
// $GITHUB_OUTPUT when set. scripts/ci-push-plan.mjs reuses it after a merge.
import { appendFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const browserIrrelevantDirectories = ['docs/', '.agents/', '.claude/', '.old-plans/', 'output/'];

/** Markdown under src/ (blog posts) or public/ is served, so only Markdown elsewhere is safe to skip. */
export function browserCanReach(file) {
  if (browserIrrelevantDirectories.some((directory) => file.startsWith(directory))) return false;
  if (file.endsWith('.md') && !file.startsWith('src/') && !file.startsWith('public/')) return false;
  return true;
}

/** An empty list runs the suites: nothing to judge is no reason to skip. */
export function needsBrowserTests(files) {
  return files.length === 0 || files.some(browserCanReach);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = readFileSync(0, 'utf8').split('\n').map((line) => line.trim()).filter(Boolean);
  const run = needsBrowserTests(files);
  const reaching = files.filter(browserCanReach);
  console.log(run
    ? `Browser suites run: ${files.length === 0 ? 'no changed files were listed' : `${reaching.length} of ${files.length} changed files can reach them, e.g. ${reaching.slice(0, 5).join(', ')}`}.`
    : `Browser suites skipped: all ${files.length} changed files are docs, skills or saved output.`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${process.argv[2] ?? 'run'}=${run}\n`);
}
