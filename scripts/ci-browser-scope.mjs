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

// Each group gets a separate disposable database. Only fixed test names
// enter the matrix, never content from the changed paths.
const core = {
  core: 'dashboard-preview public-forms install-guide offline-app client-communication today-dashboard session-schedule plan-builder follow-up-triage guide-links plan-publication',
  logging: 'logged-sets',
  catalogue: 'media-catalogue',
  library: 'exercise-library',
  anatomy: 'anatomy-rig',
  sessions: '',
};

const mediaChanges = /media|video|recording|markup|attachment|suggested|footage|brief/i;
const extended = {
  planning: [/build|plan|program|exercise|workout/i,
    'audit-p2-build-controls build-cleared-day build-draft-revision build-recorded-history build-week-start exercise-library-workspace exercise-media-editor'],
  reuse: [/reuse|workouthistory/i, 'workout-reuse'],
  dashboard: [/dashboard|workout|progress|runs|timer|feedback|week/i,
    'client-progress client-progress-dashboard client-runs client-workspace-navigation dashboard-plan-weeks feedback-dialog print-session rest-timer rounds-written-out touch-targets week-strip-midnight workout-side-order workout-step-through'],
  messaging: [/communication|message|notif|push|reminder|habit|session/i,
    'always-notify-email coach-reply-attachments habit-prompts message-hierarchy message-later push-subscriptions push-toggle reply-drafts session-agenda-cockpit session-closeout workout-reminders'],
  media: [mediaChanges,
    'client-message-video client-video-marks frame-markup frame-markup-compare frame-markup-overlay frame-markup-path frame-markup-phone media-composition media-image-upload media-reconciliation media-remote-import review-brief still-timestamp-chip suggested-stills voice-over-recording'],
  'media-contract': [mediaChanges, 'media-contract'],
  performance: [/exercise-library-performance/, 'exercise-library-performance'],
};

export function browserSuites(files, full = false) {
  if (!full && !needsBrowserTests(files)) return [];
  const suites = { ...core };
  const all = full || !files.length || files.some(file => [
    '.github/workflows/pr-checks.yml', 'scripts/ci-browser-scope.mjs', 'e2e/run.mjs', 'playwright.config.ts',
    'e2e/support/browser-slot.mjs',
  ].includes(file));
  for (const [name, [pattern, specs]] of Object.entries(extended)) {
    if (all || files.some(file => browserCanReach(file) && (pattern.test(file) ||
      specs.split(' ').some(spec => file === 'e2e/' + spec + '.smoke.spec.ts')))) {
      suites[name] = specs;
    }
  }
  return Object.entries(suites).map(([name, specs]) => ({
    name, specs: specs ? specs.split(' ').map(spec => 'e2e/' + spec + '.smoke.spec.ts').join(' ') : '',
  }));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = readFileSync(0, 'utf8').split('\0').filter(Boolean);
  const suites = browserSuites(files, process.argv.includes('--full'));
  console.log('Browser groups:', suites.map(group => group.name).join(', ') || 'none');
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, 'build=' + (suites.length > 0) + '\nrun=' + (suites.length > 0) + '\nsuites=' + JSON.stringify(suites) + '\n');
  }
}
