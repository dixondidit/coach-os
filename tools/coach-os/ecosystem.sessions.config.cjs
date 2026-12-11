const path = require('node:path');

// The session worker runs the active release's code, the way the cron jobs
// do: PM2 starts the active release's scripts/coach-os-run-active.sh, which
// resolves <deploy-root>/active once and execs that release's tsx and
// src/scripts/process-session-jobs.ts. Every restart therefore picks up the
// current release; the deploy script restarts it after moving `active`. The
// cwd stays the stable tree, so coach.db and `.session-data` stay put.
//
// Secrets stay out of this config on purpose, as in ecosystem.config.cjs:
// PM2 keeps `env` in its saved process list, so a plain `pm2 restart` would
// keep a rotated key. Node loads .env itself at each start instead. With no
// COACH_OS_SESSION_DATA_DIR in .env, the worker uses `<cwd>/.session-data`.
//
// Start it once from the stable tree (INSTALL.md, "Session worker"):
//   pm2 start ecosystem.sessions.config.cjs --only coach-os-session-worker && pm2 save
const runtimeDir = process.env.COACH_OS_RUNTIME_DIR || __dirname;

module.exports = {
  apps: [{
    name: 'coach-os-session-worker',
    script: path.resolve(runtimeDir, '../../active/scripts/coach-os-run-active.sh'),
    // A missing .env is a fatal startup error, which is intended.
    args: ['--env-file', path.join(runtimeDir, '.env'), 'process-session-jobs'],
    cwd: runtimeDir,
    interpreter: '/bin/bash',
    watch: false,
    autorestart: true,
    // SIGINT lets the current job finish before the worker exits. Signal the
    // worker only: PM2's default treekill would also interrupt the job's FFmpeg.
    treekill: false,
    kill_timeout: 15 * 60 * 1000,
    max_memory_restart: '500M',
  }],
};
