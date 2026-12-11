const fs = require('node:fs');
const path = require('node:path');
const dotenv = require('dotenv');
const runtimeDir = process.env.COACH_OS_RUNTIME_DIR || __dirname;
const envFile = path.join(runtimeDir, '.env');
const defaultsFile = path.join(__dirname, 'tenant.defaults.env');
// Secrets stay out of this config on purpose: PM2 copies `env` into every
// release's web.config.json, rollback.config.json and dump.pm2, and a plain
// `pm2 restart` would keep stale values. Node loads optional release defaults
// first and .env second so .env always takes precedence without writing secrets
// to disk (--env-file never overrides the explicit values below). Parse the
// files here only for the one non-secret value when configured.
const defaultsEnv = fs.existsSync(defaultsFile)
  ? dotenv.parse(fs.readFileSync(defaultsFile))
  : {};
const fileEnv = fs.existsSync(envFile)
  ? dotenv.parse(fs.readFileSync(envFile))
  : {};
const publicOrigin = Object.prototype.hasOwnProperty.call(fileEnv, 'COACH_OS_PUBLIC_ORIGIN')
  ? fileEnv.COACH_OS_PUBLIC_ORIGIN
  : defaultsEnv.COACH_OS_PUBLIC_ORIGIN;

module.exports = {
  apps: [
    {
      name: 'coach-os',
      // Immutable code with the legacy mutable cwd for SQLite and session data.
      script: process.env.COACH_OS_ENTRY_PATH || path.join(__dirname, 'dist/server/entry.mjs'),
      cwd: runtimeDir,
      interpreter: '/usr/bin/node',
      // A missing .env is a fatal startup error, which is intended.
      interpreter_args: [
        ...(fs.existsSync(defaultsFile) ? [`--env-file=${defaultsFile}`] : []),
        `--env-file=${envFile}`,
      ],
      watch: false,
      autorestart: true,
      max_memory_restart: '300M',
      env: {
        // Keep Astro listening on loopback behind the host's HTTPS ingress.
        ...(publicOrigin ? { COACH_OS_PUBLIC_ORIGIN: publicOrigin } : {}),
        HOST: '127.0.0.1',
        PORT: '4322',
      },
    },
  ],
};
