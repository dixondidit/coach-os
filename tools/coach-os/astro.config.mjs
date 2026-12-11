// @ts-check
// Load tools/coach-os/.env into process.env so the SSR dev server sees
// COACH_OS_LIBRARY_API_URL and the service token, matching how the CLI
// scripts load them. Without this the Build page falls back to wrangler.
import 'dotenv/config';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseDotenv } from 'dotenv';
import { defineConfig } from 'astro/config';

import react from '@astrojs/react';
import tailwindcss from '@tailwindcss/vite';

import node from '@astrojs/node';

function loadDefaultTenantEnv() {
  const configured = process.env.COACH_OS_DEFAULTS_ENV?.trim();
  if (configured === 'none') return;
  let candidate = null;
  if (configured) {
    if (path.isAbsolute(configured)) {
      candidate = existsSync(configured) ? configured : null;
    } else {
      let dir = process.cwd();
      for (let depth = 0; depth < 5; depth += 1) {
        const resolved = path.resolve(dir, configured);
        if (existsSync(resolved)) { candidate = resolved; break; }
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    }
  } else {
    const fallback = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'tenant.defaults.env');
    if (existsSync(fallback)) candidate = fallback;
  }
  if (!candidate) return;
  const defaults = parseDotenv(readFileSync(candidate, 'utf8'));
  for (const [key, value] of Object.entries(defaults)) {
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

loadDefaultTenantEnv();

// https://astro.build/config
// When Coach OS sits behind an HTTPS reverse proxy forwarding X-Forwarded-Host,
// Astro 7 ignores that header unless the host is allowed here. PM2 or runtime
// config supplies COACH_OS_PUBLIC_ORIGIN (or comma-separated COACH_OS_ALLOWED_HOSTS).
export const allowedDomains = publicOriginAllowedDomains(
  process.env.COACH_OS_PUBLIC_ORIGIN,
  process.env.COACH_OS_ALLOWED_HOSTS,
);

/**
 * @param {string | undefined} publicOrigin
 * @param {string | undefined} [extraHosts]
 * @returns {{ hostname: string; protocol?: string }[]}
 */
export function publicOriginAllowedDomains(publicOrigin, extraHosts) {
  /** @type {{ hostname: string; protocol?: string }[]} */
  const patterns = [];
  if (publicOrigin) {
    try {
      const url = new URL(publicOrigin);
      patterns.push({ hostname: url.hostname, protocol: url.protocol.replace(/:$/, '') });
    } catch {
      // Invalid URL in COACH_OS_PUBLIC_ORIGIN is ignored.
    }
  }
  if (extraHosts) {
    for (const raw of extraHosts.split(',').map((item) => item.trim()).filter(Boolean)) {
      const entry = raw.includes('://') ? (() => {
        try {
          const parsed = new URL(raw);
          return { hostname: parsed.hostname, protocol: parsed.protocol.replace(/:$/, '') };
        } catch {
          return null;
        }
      })() : { hostname: raw, protocol: 'https' };
      if (entry && !patterns.some((existing) => existing.hostname === entry.hostname && existing.protocol === entry.protocol)) {
        patterns.push(entry);
      }
    }
  }
  return patterns;
}

export default defineConfig({
  output: 'server',
  server: { port: 4322 },
  security: { allowedDomains },
  integrations: [react()],

  vite: {
    plugins: [tailwindcss()]
  },

  adapter: node({
    mode: 'standalone'
  })
});