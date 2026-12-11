import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { loadEnv } from 'vite';

// https://developers.cloudflare.com/turnstile/troubleshooting/testing/
const testSiteKeys = new Set([
  '1x00000000000000000000AA',
  '2x00000000000000000000AB',
  '1x00000000000000000000BB',
  '2x00000000000000000000BB',
  '3x00000000000000000000FF',
]);

function wranglerDeclaresIntakeTurnstileOptional(rootDir) {
  const tomlPath = path.join(rootDir, 'wrangler.toml');
  if (!existsSync(tomlPath)) return false;
  const text = readFileSync(tomlPath, 'utf8');
  const varsMatch = /(?:^|\n)\s*\[vars\]([\s\S]*?)(?=\n\s*\[|$)/.exec(text);
  if (!varsMatch) return false;
  return /^\s*INTAKE_TURNSTILE_OPTIONAL\s*=\s*["']true["']\s*(?:#.*)?$/m.test(varsMatch[1]);
}

/** Validate the same public environment Vite/Astro will inline into the build. */
export function productionEnvironmentGuard() {
  return {
    name: 'coach-os:production-environment',
    apply: 'build',
    configResolved(config) {
      // Explicit test builds may use dummy keys; npm run deploy uses production.
      if (config.mode === 'test') return;
      const rootDir = config.root || config.envDir || process.cwd();
      const envDir = config.envDir || rootDir;
      const env = loadEnv(config.mode, envDir, '');
      const key = env.PUBLIC_TURNSTILE_SITE_KEY ?? process.env.PUBLIC_TURNSTILE_SITE_KEY;
      const hasContactRoute = existsSync(path.join(rootDir, 'src/pages/api/contact.ts'));
      const turnstileOptional =
        !hasContactRoute
        && (env.INTAKE_TURNSTILE_OPTIONAL ?? process.env.INTAKE_TURNSTILE_OPTIONAL) === 'true'
        && wranglerDeclaresIntakeTurnstileOptional(rootDir);
      if (turnstileOptional && (!key || !key.trim())) return;
      if (!key || !key.trim() || key !== key.trim() || testSiteKeys.has(key)) {
        throw new Error(
          'A production PUBLIC_TURNSTILE_SITE_KEY is required before building. '
          + 'Supply the public site key in the build environment or .env.production. '
          + 'Missing, blank, and Turnstile test keys cannot be deployed. '
          + 'Use astro dev or an explicit --mode test build for local testing.',
        );
      }
    },
  };
}
