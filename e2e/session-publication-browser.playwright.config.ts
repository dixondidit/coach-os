import { defineConfig } from '@playwright/test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquirePlaywrightSlot } from './support/browser-slot.mjs';

acquirePlaywrightSlot();
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export default defineConfig({
  testDir: '.',
  testMatch: ['session-publication-browser.spec.ts', 'live-session-browser.spec.ts', 'appointment-call-browser.spec.ts', 'live-consent-browser.spec.ts'],
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: { baseURL: 'http://127.0.0.1:4397', trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  webServer: {
    command: `${root}/node_modules/.bin/vite --config ${root}/e2e/session-publication-browser/vite.config.ts`,
    url: 'http://127.0.0.1:4397',
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
