import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseDotenv } from 'dotenv';

const DEFAULT_FILENAME = 'tenant.defaults.env';
const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

/**
 * Locate the deployment's non-secret defaults file (`tenant.defaults.env` inside
 * a built release or `COACH_OS_DEFAULTS_ENV`), returning `null` when absent or
 * explicitly disabled with `COACH_OS_DEFAULTS_ENV=none`.
 */
export function resolveCoachDefaultsEnvPath(
  env: Record<string, string | undefined> = typeof process !== 'undefined' ? process.env : {},
): string | null {
  const configured = env.COACH_OS_DEFAULTS_ENV?.trim();
  if (configured === 'none') return null;
  if (configured) {
    if (path.isAbsolute(configured)) return existsSync(configured) ? configured : null;
    let dir = process.cwd();
    for (let depth = 0; depth < 5; depth += 1) {
      const candidate = path.resolve(dir, configured);
      if (existsSync(candidate)) return candidate;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return null;
  }

  let dir = MODULE_DIR;
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = path.join(dir, DEFAULT_FILENAME);
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  const cwdCandidate = path.resolve(process.cwd(), DEFAULT_FILENAME);
  return existsSync(cwdCandidate) ? cwdCandidate : null;
}

/** Parse the deployment defaults file without mutating `process.env`. */
export function readCoachDefaultsEnv(
  env: Record<string, string | undefined> = typeof process !== 'undefined' ? process.env : {},
): Record<string, string> {
  const filePath = resolveCoachDefaultsEnvPath(env);
  if (!filePath) return {};
  return parseDotenv(readFileSync(filePath, 'utf8'));
}

/**
 * Populate unset keys in `targetEnv` from the deployment defaults file
 * so explicit environment variables and `.env` (including explicit blank strings)
 * always take precedence.
 */
export function applyCoachDefaults(
  targetEnv: Record<string, string | undefined> = typeof process !== 'undefined' ? process.env : {},
): Record<string, string> {
  const defaults = readCoachDefaultsEnv(targetEnv);
  for (const [key, value] of Object.entries(defaults)) {
    if (targetEnv[key] === undefined) {
      targetEnv[key] = value;
    }
  }
  return defaults;
}
