import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveConfig } from 'vite';
import { productionEnvironmentGuard } from '../scripts/production-env.mjs';

async function fixture(files, envKey, run) {
  const root = mkdtempSync(join(tmpdir(), 'twd-production-env-'));
  const previous = process.env.PUBLIC_TURNSTILE_SITE_KEY;
  delete process.env.PUBLIC_TURNSTILE_SITE_KEY;
  if (envKey !== undefined) process.env.PUBLIC_TURNSTILE_SITE_KEY = envKey;
  try {
    for (const [name, value] of Object.entries(files)) writeFileSync(join(root, name), value);
    await run((command = 'build', mode = 'production') => resolveConfig({
      root, configFile: false, mode, plugins: [productionEnvironmentGuard()], logLevel: 'silent',
    }, command));
  } finally {
    if (previous === undefined) delete process.env.PUBLIC_TURNSTILE_SITE_KEY;
    else process.env.PUBLIC_TURNSTILE_SITE_KEY = previous;
    rmSync(root, { recursive: true, force: true });
  }
}

const required = /production PUBLIC_TURNSTILE_SITE_KEY is required/;

test('production builds reject a missing site key', async () => {
  await fixture({}, undefined, async resolve => assert.rejects(resolve(), required));
});

test('production builds reject blank and whitespace-padded site keys', async () => {
  for (const key of ['', '  ', ' example-production-site-key ']) {
    await fixture({}, key, async resolve => assert.rejects(resolve(), required));
  }
});

test('production builds reject every documented Turnstile test site key', async () => {
  for (const key of ['1x00000000000000000000AA', '2x00000000000000000000AB', '1x00000000000000000000BB', '2x00000000000000000000BB', '3x00000000000000000000FF']) {
    await fixture({ '.env.production': `PUBLIC_TURNSTILE_SITE_KEY=${key}\n` }, undefined,
      async resolve => assert.rejects(resolve(), required));
  }
});

test('production mode env file overrides a generic test key', async () => {
  await fixture({
    '.env': 'PUBLIC_TURNSTILE_SITE_KEY=1x00000000000000000000AA\n',
    '.env.production': 'PUBLIC_TURNSTILE_SITE_KEY=example-production-site-key\n',
  }, undefined, async resolve => assert.doesNotReject(resolve()));
});

test('process environment overrides dotenv files, including invalid overrides', async () => {
  await fixture({ '.env.production': 'PUBLIC_TURNSTILE_SITE_KEY=1x00000000000000000000AA\n' },
    'example-production-site-key', async resolve => assert.doesNotReject(resolve()));
  await fixture({ '.env.production': 'PUBLIC_TURNSTILE_SITE_KEY=example-production-site-key\n' },
    '', async resolve => assert.rejects(resolve(), required));
});

test('dev server and explicit test builds allow local dummy configuration', async () => {
  await fixture({}, undefined, async resolve => {
    await assert.doesNotReject(resolve('serve', 'development'));
    await assert.doesNotReject(resolve('build', 'test'));
    await assert.rejects(resolve('build', 'staging'), required);
  });
});
