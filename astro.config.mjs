import fs from 'node:fs';
import { defineConfig, envField } from 'astro/config';
import react from '@astrojs/react';
import cloudflare from '@astrojs/cloudflare';
import tailwindcss from '@tailwindcss/vite';
import { productionEnvironmentGuard } from './scripts/production-env.mjs';

const e2eD1PersistPath = process.env.E2E_D1_PERSIST_PATH;
const wranglerConfigPath = process.env.E2E_WRANGLER_CONFIG_PATH
  || process.env.ASTRO_WRANGLER_CONFIG
  || (fs.existsSync('wrangler.toml') ? undefined : 'wrangler.example.toml');

export default defineConfig({
  site: process.env.ASTRO_SITE || process.env.PUBLIC_ORIGIN || 'https://coaching.example',
  build: {
    assets: process.env.ASTRO_BUILD_ASSETS || '_astro',
  },
  output: 'server',
  adapter: cloudflare(
    e2eD1PersistPath
      ? {
          configPath: wranglerConfigPath,
          persistState: { path: e2eD1PersistPath },
          remoteBindings: false,
        }
      : wranglerConfigPath
        ? {
            configPath: wranglerConfigPath,
          }
        : undefined,
  ),
  integrations: [react()],
  vite: {
    plugins: [
      {
        name: 'anatomy-rig-ssr-exclude',
        enforce: 'pre',
        resolveId(source, _importer, options) {
          const envName = this?.environment?.name;
          const isServer = Boolean(options?.ssr) || (Boolean(envName) && envName !== 'client');
          if (isServer && /(?:^|\/)AnatomyRigCanvas(?:\.tsx)?$/.test(source)) {
            return '\0virtual:anatomy-rig-canvas-ssr';
          }
          return null;
        },
        load(id) {
          if (id === '\0virtual:anatomy-rig-canvas-ssr') {
            return 'export default function AnatomyRigCanvas() { return null; }';
          }
          return null;
        },
      },
      productionEnvironmentGuard(),
      tailwindcss(),
    ],
  },
  env: {
    schema: {
      CF_ACCESS_AUDIENCE_TAG: envField.string({ context: 'server', access: 'public', optional: true }),
      CF_ACCESS_LIBRARY_AUDIENCE_TAG: envField.string({ context: 'server', access: 'public', optional: true }),
      CF_ACCESS_TEAM_DOMAIN: envField.string({ context: 'server', access: 'public', optional: true }),
      CF_ACCESS_LIBRARY_SERVICE_SUB: envField.string({ context: 'server', access: 'public', optional: true }),
      CF_ACCESS_MOCK_SERVICE_SUB: envField.string({ context: 'server', access: 'public', optional: true }),
      CF_ACCESS_MOCK_MODE: envField.boolean({ context: 'server', access: 'public', default: false }),
      MEDIA_CATALOGUE_READ_ENABLED: envField.boolean({ context: 'server', access: 'public', default: false }),
      MEDIA_CATALOGUE_MANAGE_ENABLED: envField.boolean({ context: 'server', access: 'public', default: false }),
      MEDIA_SIGNED_DELIVERY_ENABLED: envField.boolean({ context: 'server', access: 'public', default: false }),
      MEDIA_STILL_TRANSFORM_ORIGIN: envField.string({ context: 'server', access: 'public', optional: true }),
      CF_MEDIA_ACCOUNT_ID: envField.string({ context: 'server', access: 'secret', optional: true }),
      CF_IMAGES_API_TOKEN: envField.string({ context: 'server', access: 'secret', optional: true }),
      CF_IMAGES_SIGNING_KEY: envField.string({ context: 'server', access: 'secret', optional: true }),
      CF_STREAM_API_TOKEN: envField.string({ context: 'server', access: 'secret', optional: true }),
      CF_STREAM_WEBHOOK_SECRET: envField.string({ context: 'server', access: 'secret', optional: true }),
      CF_STREAM_SIGNING_KEY_ID: envField.string({ context: 'server', access: 'secret', optional: true }),
      CF_STREAM_SIGNING_KEY_JWK: envField.string({ context: 'server', access: 'secret', optional: true }),
      MEDIA_STREAM_MAX_SIZE_BYTES: envField.number({ context: 'server', access: 'public', default: 2 * 1024 * 1024 * 1024 }),
      MEDIA_STREAM_MAX_DURATION_SECONDS: envField.number({ context: 'server', access: 'public', default: 10 * 60 }),
      CF_MEDIA_API_BASE_URL: envField.string({ context: 'server', access: 'secret', optional: true }),
      CF_REALTIME_APP_ID: envField.string({ context: 'server', access: 'secret', optional: true }),
      CF_REALTIME_API_TOKEN: envField.string({ context: 'server', access: 'secret', optional: true }),
      CF_REALTIME_HOST_PRESET: envField.string({ context: 'server', access: 'secret', optional: true }),
      CF_REALTIME_CLIENT_PRESET: envField.string({ context: 'server', access: 'secret', optional: true }),
      CF_REALTIME_API_BASE_URL: envField.string({ context: 'server', access: 'secret', optional: true }),
      CF_REALTIME_WEBHOOK_PUBLIC_KEY: envField.string({ context: 'server', access: 'secret', optional: true }),
      CF_REALTIME_WEBHOOK_KEY_URL: envField.string({ context: 'server', access: 'secret', optional: true }),
      PUBLIC_TURNSTILE_SITE_KEY: envField.string({ context: 'client', access: 'public', optional: true }),
    },
  },
});
