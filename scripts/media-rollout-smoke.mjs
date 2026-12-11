import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const COACH_OS_ENV_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../tools/coach-os/.env');

const REQUIRED_CONFIRMATION = 'DISPOSABLE_ISOLATED_SCOPE';
const REQUIRED_TAG_PREFIX = 'twd-disposable-smoke-';

export function readMediaRolloutSmokeConfiguration(environment = process.env) {
  const required = (name) => {
    const value = environment[name]?.trim();
    if (!value) throw new Error(`${name} is required`);
    return value;
  };
  const baseUrl = new URL(required('MEDIA_SMOKE_BASE_URL'));
  if (baseUrl.protocol !== 'https:' || baseUrl.username || baseUrl.password) {
    throw new Error('MEDIA_SMOKE_BASE_URL must be an HTTPS origin without embedded credentials');
  }
  const productionBaseUrl = new URL(required('MEDIA_SMOKE_PRODUCTION_BASE_URL'));
  if (productionBaseUrl.protocol !== 'https:' || productionBaseUrl.username || productionBaseUrl.password) {
    throw new Error('MEDIA_SMOKE_PRODUCTION_BASE_URL must be an HTTPS origin without embedded credentials');
  }
  if (baseUrl.origin === productionBaseUrl.origin) {
    throw new Error('Media rollout smoke must not use the production application origin');
  }
  const isolatedAccountId = required('MEDIA_SMOKE_ISOLATED_ACCOUNT_ID');
  const productionAccountId = required('MEDIA_SMOKE_PRODUCTION_ACCOUNT_ID');
  if (isolatedAccountId === productionAccountId) {
    throw new Error('Media rollout smoke must not use the production Cloudflare account');
  }
  if (required('MEDIA_SMOKE_CONFIRM') !== REQUIRED_CONFIRMATION) {
    throw new Error(`MEDIA_SMOKE_CONFIRM must equal ${REQUIRED_CONFIRMATION}`);
  }
  const tagPrefix = required('MEDIA_SMOKE_TAG_PREFIX');
  if (tagPrefix !== REQUIRED_TAG_PREFIX) {
    throw new Error(`MEDIA_SMOKE_TAG_PREFIX must equal ${REQUIRED_TAG_PREFIX}`);
  }
  return {
    baseUrl: baseUrl.origin,
    productionBaseUrl: productionBaseUrl.origin,
    isolatedAccountId,
    productionAccountId,
    serviceId: required('MEDIA_SMOKE_SERVICE_ID'),
    serviceSecret: required('MEDIA_SMOKE_SERVICE_SECRET'),
    tagPrefix,
  };
}

/**
 * The signed-delivery check deliberately points at production, which is why it
 * reads its own configuration rather than the disposable-scope one above: the
 * question is what Cloudflare Pages serves, not what an isolated environment or
 * the repository declares.
 */
export function readSignedDeliveryVerificationConfiguration(environment = process.env) {
  // Coach OS already holds a production Access service token, and this check
  // wants the same one. Falling back to it means the command runs bare; an
  // explicit MEDIA_SMOKE_PRODUCTION_* value still wins, so a different token
  // can be pointed at a different origin without editing Coach OS.
  const required = (...names) => {
    for (const name of names) {
      const value = environment[name]?.trim();
      if (value) return value;
    }
    throw new Error(`${names[0]} is required (or ${names[1]} in tools/coach-os/.env)`);
  };
  const productionBaseUrl = new URL(required('MEDIA_SMOKE_PRODUCTION_BASE_URL', 'COACH_OS_LIBRARY_API_URL'));
  if (productionBaseUrl.protocol !== 'https:' || productionBaseUrl.username || productionBaseUrl.password) {
    throw new Error('MEDIA_SMOKE_PRODUCTION_BASE_URL must be an HTTPS origin without embedded credentials');
  }
  return {
    productionBaseUrl: productionBaseUrl.origin,
    serviceId: required('MEDIA_SMOKE_PRODUCTION_SERVICE_ID', 'COACH_OS_SERVICE_ID'),
    serviceSecret: required('MEDIA_SMOKE_PRODUCTION_SERVICE_SECRET', 'COACH_OS_SERVICE_SECRET'),
  };
}

/**
 * Read Coach OS's local environment file, if it exists. Nothing else in the
 * main app depends on it, so a missing file is simply no fallback values.
 */
export function readCoachOsEnvironmentFile(filePath) {
  let contents;
  try { contents = readFileSync(filePath, 'utf8'); }
  catch { return {}; }
  const values = {};
  for (const line of contents.split('\n')) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    values[match[1]] = match[2].trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  return values;
}

export async function verifySignedDeliveryConfiguration(config, fetchImplementation = fetch) {
  const endpoint = `${config.productionBaseUrl}/api/admin/media/signed-delivery`;
  const unreachable = (detail) => ({
    source: 'production',
    origin: config.productionBaseUrl,
    reachable: false,
    detail,
    signedDeliveryEnabled: 'unknown',
    imagesSigningKeyPresent: 'unknown',
    streamSigningAvailable: 'unknown',
    streamLocalSigning: 'unknown',
  });

  let response;
  try {
    response = await fetchImplementation(endpoint, {
      method: 'GET',
      headers: { 'CF-Access-Client-Id': config.serviceId, 'CF-Access-Client-Secret': config.serviceSecret },
    });
  } catch (error) {
    return unreachable(`Production admin surface is unreachable: ${error instanceof Error ? error.message : String(error)}`);
  }

  const text = await response.text();
  let body;
  try { body = JSON.parse(text); }
  catch { return unreachable(`Production returned HTTP ${response.status} with a non-JSON response`); }
  if (!response.ok) return unreachable(`Production returned HTTP ${response.status}: ${body.error || 'unknown error'}`);
  if (!body.signedDelivery) return unreachable('Production answered without a signed-delivery report');

  return {
    source: 'production',
    origin: config.productionBaseUrl,
    reachable: true,
    detail: null,
    signedDeliveryEnabled: Boolean(body.signedDelivery.enabled),
    imagesSigningKeyPresent: Boolean(body.signedDelivery.imagesSigningKeyPresent),
    streamSigningAvailable: Boolean(body.signedDelivery.streamSigningAvailable),
    streamLocalSigning: body.signedDelivery.streamLocalSigning || 'unknown',
  };
}

export function buildMediaRolloutSmokePlan(config, now = new Date()) {
  const timestamp = now.toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/[-:]/g, '').toLowerCase();
  const runTag = `${config.tagPrefix}${timestamp}`;
  return {
    isolatedOrigin: config.baseUrl,
    productionOrigin: config.productionBaseUrl,
    isolatedAccountId: config.isolatedAccountId,
    productionAccountId: config.productionAccountId,
    runTag,
    automatedActions: ['Read protected media contract readiness'],
    manualChecklist: [
      `Confirm every new title/source note starts with ${runTag}.`,
      `Complete one disposable image upload, verify its signed preview, and edit its catalogue information.`,
      `Complete one disposable Stream upload, wait for ready state, and verify four-hour playback without download.`,
      `Generate or upload a disposable caption track, verify it, then remove only that tagged track.`,
      `Publish the tagged image as Primary Demo and the tagged video as ordered Supplemental Media.`,
      `Verify an authorized disposable client can render both assets and an unauthorized client receives the fail-closed response.`,
      `Run Media Reconciliation and confirm the tagged assets have fresh matching provider facts.`,
      `Detach and retire the tagged assets; permanently delete only never-published tagged fixtures that the lifecycle guard declares eligible.`,
    ],
  };
}

export async function verifyMediaContractReadiness(config, fetchImplementation = fetch) {
  const response = await fetchImplementation(`${config.baseUrl}/api/admin/media/contract-readiness`, {
    method: 'GET',
    headers: {
      'CF-Access-Client-Id': config.serviceId,
      'CF-Access-Client-Secret': config.serviceSecret,
    },
  });
  const text = await response.text();
  let body;
  try { body = JSON.parse(text); }
  catch { throw new Error(`Media contract readiness returned HTTP ${response.status} with an invalid response`); }
  if (!response.ok) throw new Error(`Media contract readiness returned HTTP ${response.status}: ${body.error || 'unknown error'}`);
  const readiness = body.readiness;
  if (!readiness?.ready
    || readiness.urlOnlyManagedDependencies !== 0
    || readiness.managedRawUrlProjections !== 0
    || readiness.unreconciledManagedAssociations !== 0
    || readiness.managedProviderErrorAssets !== 0) {
    throw new Error('Media contract is not ready; stop the disposable rollout smoke');
  }
  return readiness;
}

const SUPPORTED_OPTIONS = ['--execute-readiness', '--verify-signed-delivery'];

async function main() {
  const args = process.argv.slice(2);
  if (args.some((arg) => !SUPPORTED_OPTIONS.includes(arg))) {
    throw new Error(`The supported options are ${SUPPORTED_OPTIONS.join(' and ')}`);
  }

  // Asking production about its own configuration changes nothing and adopts
  // nothing, so it stands alone rather than behind the disposable-scope guards.
  if (args.includes('--verify-signed-delivery')) {
    const environment = { ...readCoachOsEnvironmentFile(COACH_OS_ENV_PATH), ...process.env };
    const verification = await verifySignedDeliveryConfiguration(readSignedDeliveryVerificationConfiguration(environment));
    process.stdout.write(`${JSON.stringify({ signedDelivery: verification }, null, 2)}\n`);
    if (!args.includes('--execute-readiness')) return;
  }

  const config = readMediaRolloutSmokeConfiguration();
  const plan = buildMediaRolloutSmokePlan(config);
  const result = args.includes('--execute-readiness')
    ? { ...plan, readiness: await verifyMediaContractReadiness(config) }
    : plan;
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
