#!/usr/bin/env node
/**
 * Preview and execute permanent Media Asset deletions through the production
 * admin API (ADR 0037). Nothing here talks to Cloudflare directly: production
 * holds the provider tokens, re-runs every safety check immediately before the
 * provider call, and records a Media Action Record per deletion.
 *
 *   node scripts/media-cleanup.mjs <targets.json>                 # preview only
 *   node scripts/media-cleanup.mjs <targets.json> --execute --acknowledge-external-consumers
 *   node scripts/media-cleanup.mjs <targets.json> --report out.json
 *
 * targets.json is an array. Each entry is one of:
 *   { "provider": "cloudflare-images" | "cloudflare-stream", "providerAssetId": "…", "note": "…" }
 *       a Discovered asset with no catalogue row
 *   { "stableId": "media-asset:…", "acknowledgeHistoricalPublication": true, "note": "…" }
 *       a Managed asset; the acknowledgement is required when it was ever published
 *
 * Production cannot see Coach OS's unpublished drafts, so every inspection and
 * every deletion first asks Coach OS (`GET /api/media-assets/local-references`
 * on the Coach OS host configured via `COACH_OS_URL` or `COACH_OS_PUBLIC_ORIGIN`) what its drafts still point at.
 * A target whose local references cannot be read is blocked, and `--execute`
 * refuses to delete anything while any target is in that state.
 *
 * Deleting may break links outside Coach OS that no scan can see. The preview
 * prints that warning; `--execute` deletes only with
 * `--acknowledge-external-consumers`, which is what the delete routes record.
 *
 * Credentials come from tools/coach-os/.env (COACH_OS_LIBRARY_API_URL,
 * COACH_OS_SERVICE_ID, COACH_OS_SERVICE_SECRET) or the same names in the
 * environment. Command keys are `media-cleanup:<label>:<id>`, so re-running the
 * same label replays finished deletions instead of repeating them.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCoachOsEnvironmentFile } from './media-rollout-smoke.mjs';

const COACH_OS_ENV_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../tools/coach-os/.env');
const PRIVATE_DEFAULTS_ENV_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/private/coach-os.defaults.env');
// Shown when production's inspection did not carry its own warning text.
const EXTERNAL_CONSUMER_WARNING = 'Unknown external consumers cannot be disproven. Permanent deletion may break links outside Coach OS.';
const USAGE = 'Usage: node scripts/media-cleanup.mjs <targets.json> [--execute --acknowledge-external-consumers] [--label <label>] [--report <file>]';

export function readConfiguration(environment) {
  const required = (name) => {
    const value = environment[name]?.trim();
    if (!value) throw new Error(`${name} is required (set it in tools/coach-os/.env or the environment)`);
    return value;
  };
  const baseUrl = new URL(required('COACH_OS_LIBRARY_API_URL'));
  if (baseUrl.protocol !== 'https:' || baseUrl.username || baseUrl.password) {
    throw new Error('COACH_OS_LIBRARY_API_URL must be an HTTPS origin without embedded credentials');
  }
  const rawCoachOsUrl = environment.COACH_OS_URL?.trim() || environment.COACH_OS_PUBLIC_ORIGIN?.trim();
  if (!rawCoachOsUrl) {
    throw new Error('COACH_OS_URL or COACH_OS_PUBLIC_ORIGIN is required (set it in tools/coach-os/.env or the environment)');
  }
  const coachOsUrl = new URL(rawCoachOsUrl);
  if (!['https:', 'http:'].includes(coachOsUrl.protocol) || coachOsUrl.username || coachOsUrl.password) {
    throw new Error('COACH_OS_URL must be an HTTP(S) origin without embedded credentials');
  }
  return {
    baseUrl: baseUrl.origin,
    coachOsUrl: coachOsUrl.origin,
    headers: {
      'Content-Type': 'application/json',
      'CF-Access-Client-Id': required('COACH_OS_SERVICE_ID'),
      'CF-Access-Client-Secret': required('COACH_OS_SERVICE_SECRET'),
    },
  };
}

export function parseArguments(argv) {
  const [targetsPath, ...rest] = argv;
  if (!targetsPath || targetsPath.startsWith('--')) throw new Error(USAGE);
  const options = { targetsPath, execute: false, acknowledgeExternalConsumers: false, label: new Date().toISOString().slice(0, 10), report: null };
  for (let index = 0; index < rest.length; index += 1) {
    const argument = rest[index];
    if (argument === '--execute') options.execute = true;
    else if (argument === '--acknowledge-external-consumers') options.acknowledgeExternalConsumers = true;
    else if (argument === '--label' || argument === '--report') {
      const value = rest[++index];
      if (!value || value.startsWith('--')) throw new Error(`${argument} needs a value`);
      if (argument === '--label') options.label = value; else options.report = value;
    }
    else throw new Error(`Unknown option ${argument}`);
  }
  if (!options.label || !/^[A-Za-z0-9._-]{1,60}$/.test(options.label)) throw new Error('--label must be 1-60 plain characters');
  return options;
}

export function normalizeTargets(raw) {
  if (!Array.isArray(raw)) throw new Error('targets.json must be a JSON array');
  return raw.map((entry, index) => {
    if (entry && typeof entry.stableId === 'string') {
      return { kind: 'managed', id: entry.stableId, stableId: entry.stableId, acknowledgeHistoricalPublication: entry.acknowledgeHistoricalPublication === true, note: entry.note || '' };
    }
    if (entry && (entry.provider === 'cloudflare-images' || entry.provider === 'cloudflare-stream') && typeof entry.providerAssetId === 'string') {
      return { kind: 'discovered', id: entry.providerAssetId, provider: entry.provider, providerAssetId: entry.providerAssetId, note: entry.note || '' };
    }
    throw new Error(`targets[${index}] is neither a managed { stableId } nor a discovered { provider, providerAssetId } entry`);
  });
}

async function callProduction(config, method, pathname, body, fetchImplementation) {
  const response = await fetchImplementation(`${config.baseUrl}${pathname}`, { method, headers: config.headers, body: JSON.stringify(body) });
  const text = await response.text();
  let payload;
  try { payload = JSON.parse(text); }
  catch { payload = { error: `HTTP ${response.status} with a non-JSON response` }; }
  return { ok: response.ok, status: response.status, payload };
}

/**
 * What Coach OS's unpublished drafts still point at for one target, by stable
 * id and by provider id (raw delivery URLs). Throws when Coach OS cannot
 * answer; callers treat that as a blocker, never as "none".
 */
export async function fetchLocalReferences(config, target, fetchImplementation = fetch) {
  const url = new URL('/api/media-assets/local-references', config.coachOsUrl);
  if (target.kind === 'managed') url.searchParams.set('stableId', target.stableId);
  if (target.providerAssetId) url.searchParams.set('providerAssetId', target.providerAssetId);
  let response;
  try {
    response = await fetchImplementation(url, { headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(30_000) });
  } catch (cause) {
    throw new Error(`Coach OS at ${config.coachOsUrl} is unreachable: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  const payload = await response.json().catch(() => null);
  if (!response.ok || !Array.isArray(payload?.localReferences)) {
    throw new Error(`Coach OS local references failed: ${typeof payload?.error === 'string' ? payload.error : `HTTP ${response.status}`}`);
  }
  return payload.localReferences;
}

/**
 * Production's deletion check for one target, with Coach OS's local
 * references. A managed target's provider id comes from production's first
 * answer, so a second pass also scans drafts for its raw delivery URLs, even
 * when Coach OS's catalogue copy has not caught up with the asset.
 */
export async function inspectTarget(config, initialTarget, fetchImplementation = fetch) {
  let target = initialTarget;
  const uninspected = (error) => ({ ...target, inspected: false, eligible: false, error, blockers: [], warnings: [], references: [] });
  let inspection;
  for (;;) {
    let localReferences;
    try { localReferences = await fetchLocalReferences(config, target, fetchImplementation); }
    catch (error) { return { ...uninspected(error.message), localReferencesUnavailable: true }; }
    const result = target.kind === 'managed'
      ? await callProduction(config, 'POST', `/api/admin/media/assets/${encodeURIComponent(target.stableId)}/deletion-checks`, { localReferences }, fetchImplementation)
      : await callProduction(config, 'POST', '/api/admin/media/discovered/deletion-checks', { provider: target.provider, providerAssetId: target.providerAssetId, localReferences }, fetchImplementation);
    if (!result.ok || !result.payload.inspection) return uninspected(result.payload.error || `HTTP ${result.status}`);
    inspection = result.payload.inspection;
    if (target.providerAssetId) break;
    const providerAssetId = inspection.asset?.providerAssetId;
    if (typeof providerAssetId !== 'string' || !providerAssetId) return uninspected('Production did not report the provider asset id');
    target = { ...target, providerAssetId };
  }
  const needsAcknowledgement = inspection.eligibility.requiresHistoricalPublicationAcknowledgement === true;
  const blockers = [...inspection.eligibility.blockers];
  if (needsAcknowledgement && !target.acknowledgeHistoricalPublication) {
    blockers.push('Previously published: add "acknowledgeHistoricalPublication": true to this target to delete it anyway');
  }
  return {
    ...target,
    inspected: true,
    eligible: inspection.eligibility.eligible && blockers.length === 0,
    blockers,
    warnings: inspection.eligibility.warnings || [],
    externalConsumerWarning: inspection.warning || EXTERNAL_CONSUMER_WARNING,
    references: inspection.references,
    providerExists: inspection.provider.exists,
  };
}

/**
 * Deletes one eligible target. Local references are read again right before
 * the call, so a draft saved since the preview still blocks; if Coach OS
 * cannot answer, production is never called.
 */
export async function deleteTarget(config, target, label, acknowledgedExternalConsumers, fetchImplementation = fetch) {
  const commandKey = `media-cleanup:${label}:${target.id}`;
  let localReferences;
  try { localReferences = await fetchLocalReferences(config, target, fetchImplementation); }
  catch (error) { return { id: target.id, status: 'failed', commandKey, error: error.message }; }
  const result = target.kind === 'managed'
    ? await callProduction(config, 'DELETE', `/api/admin/media/assets/${encodeURIComponent(target.stableId)}`, {
      commandKey, confirmedStableId: target.stableId, acknowledgedExternalConsumers,
      acknowledgedHistoricalPublication: target.acknowledgeHistoricalPublication, localReferences,
    }, fetchImplementation)
    : await callProduction(config, 'POST', '/api/admin/media/discovered/deletions', {
      provider: target.provider, providerAssetId: target.providerAssetId, commandKey,
      confirmedProviderAssetId: target.providerAssetId, acknowledgedExternalConsumers, localReferences,
    }, fetchImplementation);
  if (result.ok) return { id: target.id, status: result.payload.recordedOutcome ? 'replayed' : 'deleted', commandKey };
  return { id: target.id, status: result.status === 503 ? 'indeterminate' : 'failed', commandKey, error: result.payload.error || `HTTP ${result.status}` };
}

function printInspection(row) {
  const head = `${row.kind === 'managed' ? 'managed   ' : row.provider === 'cloudflare-images' ? 'images    ' : 'stream    '} ${row.id}`;
  if (!row.inspected) return `✗ ${head}  could not inspect: ${row.error}`;
  if (row.eligible) return `✓ ${head}  eligible${row.warnings.length ? `  (warning: ${row.warnings.join('; ')})` : ''}${row.note ? `  — ${row.note}` : ''}`;
  const refs = row.references.map((reference) => `${reference.class}=${reference.count}${reference.labels.length ? `[${reference.labels.join(',')}]` : ''}`).join(' ');
  return `✗ ${head}  blocked: ${row.blockers.join('; ')}${refs ? `  refs: ${refs}` : ''}`;
}

/**
 * Inspects every target, then deletes the eligible ones when `--execute` is
 * given with `--acknowledge-external-consumers` and Coach OS answered for
 * every target. Returns the report; sets no exit code itself.
 */
export async function runCleanup({ options, config, targets, fetch: fetchImplementation = fetch, write = (text) => process.stdout.write(text) }) {
  const ids = targets.map((target) => target.id);
  if (new Set(ids).size !== ids.length) throw new Error('targets.json lists the same asset more than once');

  write(`Inspecting ${targets.length} target${targets.length === 1 ? '' : 's'} against ${config.baseUrl}, with local references from Coach OS at ${config.coachOsUrl}\n`);
  const inspections = [];
  for (const target of targets) {
    const row = await inspectTarget(config, target, fetchImplementation);
    inspections.push(row);
    write(`${printInspection(row)}\n`);
  }
  const eligible = inspections.filter((row) => row.eligible);
  const withoutLocalReferences = inspections.filter((row) => row.localReferencesUnavailable);
  write(`\n${eligible.length} eligible, ${inspections.length - eligible.length} blocked or uninspectable.\n`);
  const warning = inspections.find((row) => row.externalConsumerWarning)?.externalConsumerWarning || EXTERNAL_CONSUMER_WARNING;
  write(`\nWarning: ${warning}\n`);

  const report = { baseUrl: config.baseUrl, coachOsUrl: config.coachOsUrl, label: options.label, executed: false, inspectedAt: new Date().toISOString(), inspections, deletions: [] };
  if (!options.execute) {
    write('Preview only. Re-run with --execute --acknowledge-external-consumers to delete the eligible targets.\n');
    return report;
  }
  if (withoutLocalReferences.length) {
    report.refused = `Coach OS could not supply local references for ${withoutLocalReferences.length} target${withoutLocalReferences.length === 1 ? '' : 's'}`;
    write(`\nRefusing to delete: ${report.refused}. Nothing was deleted.\n`);
    return report;
  }
  if (!options.acknowledgeExternalConsumers) {
    report.refused = 'External consumers were not acknowledged';
    write('\nRefusing to delete: read the warning above, then re-run with --acknowledge-external-consumers. Nothing was deleted.\n');
    return report;
  }
  report.executed = true;
  write(`\nDeleting ${eligible.length} eligible target${eligible.length === 1 ? '' : 's'} with command keys media-cleanup:${options.label}:<id>\n`);
  for (const target of eligible) {
    const outcome = await deleteTarget(config, target, options.label, true, fetchImplementation);
    report.deletions.push(outcome);
    write(`${outcome.status === 'deleted' || outcome.status === 'replayed' ? '✓' : '✗'} ${target.id}  ${outcome.status}${outcome.error ? `: ${outcome.error}` : ''}\n`);
  }
  const bad = report.deletions.filter((outcome) => outcome.status === 'failed' || outcome.status === 'indeterminate');
  write(`\n${report.deletions.length - bad.length} deleted or replayed, ${bad.length} failed or indeterminate.\n`);
  return report;
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  const privateDefaults = existsSync(PRIVATE_DEFAULTS_ENV_PATH)
    ? readCoachOsEnvironmentFile(PRIVATE_DEFAULTS_ENV_PATH)
    : {};
  const config = readConfiguration({ ...privateDefaults, ...readCoachOsEnvironmentFile(COACH_OS_ENV_PATH), ...process.env });
  const targets = normalizeTargets(JSON.parse(readFileSync(options.targetsPath, 'utf8')));
  const report = await runCleanup({ options, config, targets });
  if (report.refused || report.deletions.some((outcome) => outcome.status === 'failed' || outcome.status === 'indeterminate')) process.exitCode = 1;
  if (options.report) {
    writeFileSync(options.report, `${JSON.stringify(report, null, 2)}\n`);
    process.stdout.write(`Report written to ${options.report}\n`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
