#!/usr/bin/env node
// Every `astro:env` field declared { context: 'server', access: 'public' } is
// inlined into the bundle at BUILD time. A Worker secret only exists at
// RUNTIME, so provisioning one of these as a secret compiles it to undefined
// and nothing reads the secret — silently, with no build error.
//
// That is how CF_ACCESS_AUDIENCE_TAG went empty on the first Workers Build:
// under Pages the value happened to be present in the build environment, so
// the mismatch stayed hidden until CI built it without one. Every logged-in
// request then failed JWT verification.
//
// This asserts each such field is supplied by wrangler.toml [vars], where the
// build can see it, or carries a default. Run via `npm run check:env`.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const config = readFileSync(new URL('../astro.config.mjs', import.meta.url), 'utf8');
const defaultWrangler = new URL('../wrangler.toml', import.meta.url);
const exampleWrangler = new URL('../wrangler.example.toml', import.meta.url);
const wranglerPath = process.env.ASTRO_WRANGLER_CONFIG
  ? path.resolve(process.env.ASTRO_WRANGLER_CONFIG)
  : (existsSync(defaultWrangler) ? defaultWrangler : exampleWrangler);
const wrangler = readFileSync(wranglerPath, 'utf8');

const varsBlock = wrangler.split(/^\[vars\]$/m)[1]?.split(/^\[/m)[0] ?? '';
const provided = new Set([...varsBlock.matchAll(/^\s*([A-Z_][A-Z0-9_]*)\s*=/gm)].map((m) => m[1]));

// Fields knowingly left unset in production, with the consequence of leaving
// them that way. Deliberately noisy rather than silent — remove an entry the
// moment its value is provisioned.
const ACKNOWLEDGED = new Map([
  ['CF_ACCESS_LIBRARY_SERVICE_SUB', 'has never been set in production; Coach OS service identity falls back to the coach email'],
]);

const missing = [];
const acknowledged = [];
for (const [, name, options] of config.matchAll(/(\w+):\s*envField\.\w+\(\{([^}]*)\}\)/g)) {
  if (!/context:\s*'server'/.test(options)) continue;
  if (!/access:\s*'public'/.test(options)) continue;
  if (/default:/.test(options)) continue;
  if (/MOCK/.test(name)) continue; // mock-mode fields are read only under import.meta.env.DEV
  if (provided.has(name)) continue;
  if (ACKNOWLEDGED.has(name)) acknowledged.push(`${name} — ${ACKNOWLEDGED.get(name)}`);
  else missing.push(name);
}

for (const note of acknowledged) console.warn(`warning: ${note}`);

if (missing.length > 0) {
  console.error('These astro:env fields are inlined at build time but wrangler.toml [vars] does not supply them:\n');
  for (const name of missing) console.error(`  - ${name}`);
  console.error('\nThey will compile to undefined in a clean CI build. Add them to [vars]');
  console.error('(they are public by declaration), or redeclare them as access: "secret"');
  console.error('so they are read from the Worker at runtime instead.');
  process.exit(1);
}

console.log('Build-inlined astro:env fields are all supplied by wrangler.toml [vars].');
