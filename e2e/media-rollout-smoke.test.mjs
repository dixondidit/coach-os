import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildMediaRolloutSmokePlan,
  readMediaRolloutSmokeConfiguration,
  readCoachOsEnvironmentFile,
  readSignedDeliveryVerificationConfiguration,
  verifyMediaContractReadiness,
  verifySignedDeliveryConfiguration,
} from '../scripts/media-rollout-smoke.mjs';

const safeEnvironment = {
  MEDIA_SMOKE_BASE_URL: 'https://isolated-smoke.example.com',
  MEDIA_SMOKE_PRODUCTION_BASE_URL: 'https://coaching.example',
  MEDIA_SMOKE_ISOLATED_ACCOUNT_ID: 'isolated-account',
  MEDIA_SMOKE_PRODUCTION_ACCOUNT_ID: 'production-account',
  MEDIA_SMOKE_SERVICE_ID: 'smoke-service-id',
  MEDIA_SMOKE_SERVICE_SECRET: 'smoke-service-secret',
  MEDIA_SMOKE_CONFIRM: 'DISPOSABLE_ISOLATED_SCOPE',
  MEDIA_SMOKE_TAG_PREFIX: 'twd-disposable-smoke-',
};

test('media rollout smoke refuses production account scope', () => {
  assert.throws(() => readMediaRolloutSmokeConfiguration({
    ...safeEnvironment,
    MEDIA_SMOKE_ISOLATED_ACCOUNT_ID: safeEnvironment.MEDIA_SMOKE_PRODUCTION_ACCOUNT_ID,
  }), /must not use the production Cloudflare account/);
});

test('media rollout smoke refuses the production application origin', () => {
  assert.throws(() => readMediaRolloutSmokeConfiguration({
    ...safeEnvironment,
    MEDIA_SMOKE_BASE_URL: safeEnvironment.MEDIA_SMOKE_PRODUCTION_BASE_URL,
  }), /must not use the production application origin/);
});

test('media rollout smoke requires an explicit disposable-scope acknowledgement', () => {
  assert.throws(() => readMediaRolloutSmokeConfiguration({
    ...safeEnvironment,
    MEDIA_SMOKE_CONFIRM: '',
  }), /MEDIA_SMOKE_CONFIRM/);
});

test('media rollout smoke plan uses a conspicuous disposable tag without exposing credentials', () => {
  const config = readMediaRolloutSmokeConfiguration(safeEnvironment);
  const plan = buildMediaRolloutSmokePlan(config, new Date('2026-07-15T12:34:56Z'));
  assert.equal(plan.runTag, 'twd-disposable-smoke-20260715t123456z');
  assert.deepEqual(plan.automatedActions, ['Read protected media contract readiness']);
  assert.match(plan.manualChecklist.join('\n'), /image upload/i);
  assert.match(plan.manualChecklist.join('\n'), /Stream upload/i);
  assert.match(plan.manualChecklist.join('\n'), /caption/i);
  assert.match(plan.manualChecklist.join('\n'), /Supplemental Media/i);
  assert.doesNotMatch(JSON.stringify(plan), /smoke-service-secret/);
});

test('media rollout smoke readiness verification performs one authenticated GET and requires a ready contract', async () => {
  const config = readMediaRolloutSmokeConfiguration(safeEnvironment);
  const requests = [];
  const readiness = await verifyMediaContractReadiness(config, async (url, init) => {
    requests.push({ url, init });
    return new Response(JSON.stringify({
      readiness: {
        managedAssociations: 4,
        urlOnlyManagedDependencies: 0,
        managedRawUrlProjections: 0,
        unreconciledManagedAssociations: 0,
        managedProviderErrorAssets: 0,
        successfulReconciliationRuns: 1,
        ready: true,
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0], {
    url: 'https://isolated-smoke.example.com/api/admin/media/contract-readiness',
    init: {
      method: 'GET',
      headers: {
        'CF-Access-Client-Id': 'smoke-service-id',
        'CF-Access-Client-Secret': 'smoke-service-secret',
      },
    },
  });
  assert.equal(readiness.ready, true);
});

test('media rollout smoke readiness verification fails closed on an unready contract', async () => {
  const config = readMediaRolloutSmokeConfiguration(safeEnvironment);
  await assert.rejects(
    verifyMediaContractReadiness(config, async () => Response.json({
      readiness: {
        managedAssociations: 4,
        urlOnlyManagedDependencies: 1,
        managedRawUrlProjections: 0,
        unreconciledManagedAssociations: 0,
        managedProviderErrorAssets: 0,
        successfulReconciliationRuns: 1,
        ready: false,
      },
    })),
    /contract is not ready/,
  );
});

// --- Verifying signed media delivery configuration in production (#88) ---

const productionEnvironment = {
  MEDIA_SMOKE_PRODUCTION_BASE_URL: 'https://coaching.example',
  MEDIA_SMOKE_PRODUCTION_SERVICE_ID: 'production-service-id',
  MEDIA_SMOKE_PRODUCTION_SERVICE_SECRET: 'production-service-secret',
};

const productionConfig = readSignedDeliveryVerificationConfiguration(productionEnvironment);

function respondWith(status, body) {
  return async () => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) });
}

test('signed delivery verification requires the production service token', () => {
  assert.throws(
    () => readSignedDeliveryVerificationConfiguration({ ...productionEnvironment, MEDIA_SMOKE_PRODUCTION_SERVICE_SECRET: '' }),
    /MEDIA_SMOKE_PRODUCTION_SERVICE_SECRET is required/,
  );
});

test('signed delivery verification reports the production facts independently', async () => {
  const verification = await verifySignedDeliveryConfiguration(
    productionConfig,
    respondWith(200, { signedDelivery: { enabled: true, imagesSigningKeyPresent: false, streamSigningAvailable: true, streamLocalSigning: 'ready' } }),
  );

  assert.deepEqual(verification, {
    source: 'production',
    origin: 'https://coaching.example',
    reachable: true,
    detail: null,
    signedDeliveryEnabled: true,
    imagesSigningKeyPresent: false,
    streamSigningAvailable: true,
    streamLocalSigning: 'ready',
  });
});

test('signed delivery verification asks the production origin with the production service token', async () => {
  const calls = [];
  const verification = await verifySignedDeliveryConfiguration(productionConfig, async (url, options) => {
    calls.push({ url, headers: options.headers });
    return { ok: true, status: 200, text: async () => JSON.stringify({ signedDelivery: { enabled: false, imagesSigningKeyPresent: false, streamSigningAvailable: false } }) };
  });

  assert.equal(calls[0].url, 'https://coaching.example/api/admin/media/signed-delivery');
  assert.equal(calls[0].headers['CF-Access-Client-Id'], 'production-service-id');
  // A deployment from before #504 does not report local Stream signing.
  assert.equal(verification.streamLocalSigning, 'unknown');
});

test('an unauthorized production admin surface reports unknown rather than disabled', async () => {
  const verification = await verifySignedDeliveryConfiguration(productionConfig, respondWith(401, { error: 'Unauthorized' }));

  assert.equal(verification.reachable, false);
  assert.equal(verification.signedDeliveryEnabled, 'unknown');
  assert.equal(verification.imagesSigningKeyPresent, 'unknown');
  assert.equal(verification.streamSigningAvailable, 'unknown');
  assert.equal(verification.streamLocalSigning, 'unknown');
  assert.match(verification.detail, /HTTP 401/);
});

test('an unreachable production admin surface reports unknown rather than disabled', async () => {
  const verification = await verifySignedDeliveryConfiguration(productionConfig, async () => { throw new Error('ECONNREFUSED'); });

  assert.equal(verification.reachable, false);
  assert.equal(verification.signedDeliveryEnabled, 'unknown');
  assert.match(verification.detail, /unreachable/);
});


test('signed delivery verification falls back to the Coach OS production service token', () => {
  const config = readSignedDeliveryVerificationConfiguration({
    COACH_OS_LIBRARY_API_URL: 'https://coaching.example',
    COACH_OS_SERVICE_ID: 'coach-os-id',
    COACH_OS_SERVICE_SECRET: 'coach-os-secret',
  });

  assert.deepEqual(config, {
    productionBaseUrl: 'https://coaching.example',
    serviceId: 'coach-os-id',
    serviceSecret: 'coach-os-secret',
  });
});

test('an explicit production token still wins over the Coach OS fallback', () => {
  const config = readSignedDeliveryVerificationConfiguration({
    ...productionEnvironment,
    COACH_OS_LIBRARY_API_URL: 'https://wrong.example.com',
    COACH_OS_SERVICE_ID: 'coach-os-id',
    COACH_OS_SERVICE_SECRET: 'coach-os-secret',
  });

  assert.equal(config.productionBaseUrl, 'https://coaching.example');
  assert.equal(config.serviceId, 'production-service-id');
});

test('the failure names both the explicit variable and the Coach OS fallback', () => {
  assert.throws(
    () => readSignedDeliveryVerificationConfiguration({}),
    /MEDIA_SMOKE_PRODUCTION_BASE_URL is required \(or COACH_OS_LIBRARY_API_URL in tools\/coach-os\/\.env\)/,
  );
});

test('a missing Coach OS environment file is simply no fallback values', () => {
  assert.deepEqual(readCoachOsEnvironmentFile('/nonexistent/tools/coach-os/.env'), {});
});
