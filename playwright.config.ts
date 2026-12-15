import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';
import { SAMPLE_DASHBOARD_GUIDES } from './e2e/support/sample-guides';
import { serviceIdentity } from './e2e/support/service-identity';

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const stateDir = path.join(rootDir, '.e2e-state');

const ossTenantEnv: Record<string, string> = {
  COACH_EMAIL: 'coach@example.com',
  COACH_DISPLAY_NAME: 'Coach',
  COACH_APP_NAME: 'Coach OS',
  COACH_BRAND_TITLE: 'Coach OS',
  COACH_APP_SHORT_NAME: 'Coach',
  PUBLIC_ORIGIN: 'https://coaching.example',
  COACH_DASHBOARD_ADDRESS: 'coaching.example/dashboard',
  PUBLIC_HOME_URL: '/',
  LOGIN_REDIRECT_URL: '/',
  SUPPORT_URL: '/dashboard/guides/install',
  SUPPORT_EMAIL: 'coach@example.com',
  PRIVACY_URL: '/privacy',
  COACH_STORAGE_PREFIX: 'coach-os',
  EMAIL_FROM: 'notifications@coaching.example',
  COACH_ALERT_EMAIL: 'coach@example.com',
  VAPID_SUBJECT: 'https://coaching.example',
  COACH_DEFAULT_TIME_ZONE: 'America/Chicago',
  MEDIA_METADATA_PREFIX: 'coachOs',
  MEDIA_LEGACY_METADATA_PREFIX: 'legacyBrand',
  CLIENT_SESSION_FILENAME_PATTERN: '^pl[_-]',
  COACH_DASHBOARD_GUIDES: JSON.stringify(SAMPLE_DASHBOARD_GUIDES),
  ANATOMY_RIG_ASSET_BASE_URL: 'https://anatomy-assets.example/v0.1.0',
};

const childEnv: Record<string, string> = {
  ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
  ASTRO_DEV_BACKGROUND: '1',
};

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.spec.ts',
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: [['list']],
  use: {
    baseURL: 'http://127.0.0.1:4322',
    trace: 'retain-on-failure',
  },
  webServer: [
    {
      command: './node_modules/.bin/wrangler dev --config e2e/support/wrangler.jsonc --local --persist-to .e2e-state/d1 --ip 127.0.0.1 --port 4321 --log-level error',
      url: 'http://127.0.0.1:4321/health',
      reuseExistingServer: false,
      timeout: 120_000,
      env: {
        ...childEnv,
        E2E_D1_PERSIST_PATH: path.join(stateDir, 'd1'),
        WRANGLER_LOG_PATH: path.join(stateDir, 'logs', 'library-api.log'),
      },
    },
    {
      command: 'npm run dev -- --ignore-lock --host 127.0.0.1 --port 4323',
      url: 'http://127.0.0.1:4323',
      reuseExistingServer: false,
      timeout: 120_000,
      env: {
        ...childEnv,
        ...ossTenantEnv,
        CF_ACCESS_MOCK_MODE: 'true',
        CF_ACCESS_LIBRARY_SERVICE_SUB: 'mock-user-id',
        MEDIA_SIGNED_DELIVERY_ENABLED: 'true',
        CF_MEDIA_ACCOUNT_ID: 'e2e-account',
        CF_STREAM_API_TOKEN: 'e2e-stream-token',
        CF_MEDIA_API_BASE_URL: 'http://127.0.0.1:4321/test/cloudflare',
        CF_IMAGES_SIGNING_KEY: 'e2e-signing-key',
        MEDIA_STILL_TRANSFORM_ORIGIN: 'http://127.0.0.1:4323',
        E2E_WRANGLER_CONFIG_PATH: path.join(rootDir, 'e2e', 'support', 'wrangler-main-disabled.jsonc'),
        E2E_D1_PERSIST_PATH: path.join(stateDir, 'd1'),
      },
    },
    {
      command: 'npm --prefix tools/coach-os run dev -- --host 127.0.0.1 --port 4322',
      url: 'http://127.0.0.1:4322',
      reuseExistingServer: false,
      timeout: 120_000,
      env: {
        ...childEnv,
        ...ossTenantEnv,
        COACH_OS_DB_PATH: path.join(stateDir, 'coach.db'),
        COACH_OS_FOLLOW_UPS_DIR: path.join(stateDir, 'follow-ups'),
        COACH_OS_LIBRARY_API_URL: 'http://127.0.0.1:4321',
        COACH_OS_SERVICE_ID: serviceIdentity.id,
        COACH_OS_SERVICE_SECRET: serviceIdentity.secret,
      },
    },
    {
      command: 'npm run dev -- --ignore-lock --host 127.0.0.1 --port 4324',
      url: 'http://127.0.0.1:4324',
      reuseExistingServer: false,
      timeout: 120_000,
      env: {
        ...childEnv,
        ...ossTenantEnv,
        CF_ACCESS_MOCK_MODE: 'true',
        CF_ACCESS_MOCK_SERVICE_SUB: 'coach-os-e2e-service',
        CF_ACCESS_LIBRARY_SERVICE_SUB: 'coach-os-e2e-service',
        MEDIA_CATALOGUE_READ_ENABLED: 'true',
        MEDIA_CATALOGUE_MANAGE_ENABLED: 'true',
        MEDIA_SIGNED_DELIVERY_ENABLED: 'true',
        CF_MEDIA_ACCOUNT_ID: 'e2e-account',
        CF_IMAGES_API_TOKEN: 'e2e-images-token',
        CF_IMAGES_SIGNING_KEY: 'e2e-signing-key',
        MEDIA_STILL_TRANSFORM_ORIGIN: 'https://127.0.0.1:4324',
        CF_STREAM_API_TOKEN: 'e2e-stream-token',
        CF_STREAM_WEBHOOK_SECRET: 'e2e-stream-webhook-secret',
        CF_MEDIA_API_BASE_URL: 'http://127.0.0.1:4321/test/cloudflare',
        E2E_WRANGLER_CONFIG_PATH: path.join(rootDir, 'e2e', 'support', 'wrangler-main-enabled.jsonc'),
        E2E_D1_PERSIST_PATH: path.join(stateDir, 'd1'),
      },
    },
    {
      command: 'npm run dev -- --ignore-lock --host 127.0.0.1 --port 4325',
      url: 'http://127.0.0.1:4325',
      reuseExistingServer: false,
      timeout: 120_000,
      env: {
        ...childEnv,
        ...ossTenantEnv,
        CF_ACCESS_MOCK_MODE: 'true',
        CF_ACCESS_LIBRARY_SERVICE_SUB: 'mock-user-id',
        MEDIA_CATALOGUE_READ_ENABLED: 'false',
        MEDIA_CATALOGUE_MANAGE_ENABLED: 'false',
        MEDIA_SIGNED_DELIVERY_ENABLED: 'false',
        CF_MEDIA_ACCOUNT_ID: 'e2e-account',
        CF_STREAM_API_TOKEN: 'e2e-stream-token',
        CF_MEDIA_API_BASE_URL: 'http://127.0.0.1:4321/test/cloudflare',
        CF_IMAGES_SIGNING_KEY: 'e2e-signing-key',
        MEDIA_STILL_TRANSFORM_ORIGIN: 'http://127.0.0.1:4325',
        E2E_WRANGLER_CONFIG_PATH: path.join(rootDir, 'e2e', 'support', 'wrangler-main-all-disabled.jsonc'),
        E2E_D1_PERSIST_PATH: path.join(stateDir, 'd1'),
      },
    },
  ],
});
