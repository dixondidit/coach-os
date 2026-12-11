import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeTargets, parseArguments, readConfiguration, runCleanup } from '../scripts/media-cleanup.mjs';

// #507: the cleanup command must pass Coach OS's real local references to
// production, delete nothing when Coach OS cannot supply them, and delete only
// after the operator acknowledges unknown external consumers. Every request
// goes to a stub; nothing here reaches production, Coach OS or Cloudflare.

const config = readConfiguration({
  COACH_OS_LIBRARY_API_URL: 'https://production.test',
  COACH_OS_SERVICE_ID: 'service-id',
  COACH_OS_SERVICE_SECRET: 'service-secret',
  COACH_OS_URL: 'http://coach-os.test:4322',
});
const targets = normalizeTargets([
  { provider: 'cloudflare-images', providerAssetId: 'discovered-1' },
  { stableId: 'media-asset:managed-1' },
]);
const draftReference = { class: 'draft-prescription', count: 1, labels: ['client@example.com'] };
const warning = 'Unknown external consumers cannot be disproven. Permanent deletion may break links outside Coach OS.';

/** Records every request; Coach OS answers from `local`, production says every target is eligible. */
function stub({ local = () => [] } = {}) {
  const calls = [];
  const fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ origin: url.origin, method: init.method || 'GET', path: url.pathname, query: Object.fromEntries(url.searchParams), body });
    if (url.origin === 'http://coach-os.test:4322') {
      const localReferences = local(url.searchParams);
      if (localReferences instanceof Error) throw localReferences;
      return Response.json({ localReferences });
    }
    if (url.pathname.endsWith('deletion-checks')) {
      const blockers = body.localReferences.map((reference) => `${reference.class}: ${reference.count} known reference`);
      return Response.json({ inspection: {
        asset: { providerAssetId: body.providerAssetId || 'provider-managed-1' },
        eligibility: { eligible: blockers.length === 0, blockers, warnings: [] },
        references: body.localReferences, provider: { exists: true }, warning,
      } });
    }
    return Response.json({ deleted: true, recordedOutcome: false });
  };
  const production = (predicate) => calls.filter((call) => call.origin === 'https://production.test' && predicate(call));
  const deletions = () => production((call) => !call.path.endsWith('deletion-checks'));
  return { fetch, calls, production, deletions };
}

async function run(argv, network) {
  let output = '';
  const report = await runCleanup({ options: parseArguments(['targets.json', ...argv]), config, targets, fetch: network.fetch, write: (text) => { output += text; } });
  return { report, output };
}

test('local references from Coach OS reach production and block a draft-held asset', async () => {
  const network = stub({ local: (query) => (query.get('stableId') === 'media-asset:managed-1' ? [draftReference] : []) });
  const { report } = await run([], network);
  const coachOs = network.calls.filter((call) => call.origin === 'http://coach-os.test:4322');
  // A managed target is scanned again with the provider id production reports.
  assert.deepEqual(coachOs.map((call) => call.query), [
    { providerAssetId: 'discovered-1' },
    { stableId: 'media-asset:managed-1' },
    { stableId: 'media-asset:managed-1', providerAssetId: 'provider-managed-1' },
  ]);
  assert.ok(coachOs.every((call) => call.path === '/api/media-assets/local-references'));
  assert.deepEqual(network.production(() => true).map((call) => call.body.localReferences), [[], [draftReference], [draftReference]]);
  assert.deepEqual(report.inspections.map((row) => row.eligible), [true, false]);
});

test('a draft holding a managed asset only by raw URL blocks it, found through the provider id production reports', async () => {
  const network = stub({ local: (query) => (query.get('providerAssetId') === 'provider-managed-1' ? [draftReference] : []) });
  const { report } = await run([], network);
  assert.deepEqual(report.inspections.map((row) => row.eligible), [true, false]);
  assert.deepEqual(report.inspections[1].references, [draftReference]);
});

test('--execute deletes nothing when Coach OS cannot supply local references', async () => {
  const network = stub({ local: (query) => (query.get('stableId') ? new TypeError('fetch failed') : []) });
  const { report, output } = await run(['--execute', '--acknowledge-external-consumers'], network);
  assert.equal(network.deletions().length, 0);
  assert.equal(report.executed, false);
  assert.match(report.refused, /could not supply local references for 1 target/);
  assert.match(output, /could not inspect: Coach OS at http:\/\/coach-os\.test:4322 is unreachable/);
  assert.match(output, /Refusing to delete.*Nothing was deleted/);
});

test('the preview prints the external-consumer warning, and --execute without the acknowledgement deletes nothing', async () => {
  const preview = await run([], stub());
  assert.match(preview.output, new RegExp(`Warning: ${warning}`));
  assert.match(preview.output, /--execute --acknowledge-external-consumers/);

  const network = stub();
  const { report, output } = await run(['--execute'], network);
  assert.equal(network.deletions().length, 0);
  assert.equal(report.refused, 'External consumers were not acknowledged');
  assert.match(output, new RegExp(`Warning: ${warning}`));
});

test('--execute with the acknowledgement deletes with fresh local references and records the acknowledgement', async () => {
  let reads = 0;
  // A draft naming the discovered asset appears between the preview and the delete.
  const network = stub({ local: (query) => (query.get('providerAssetId') === 'discovered-1' && ++reads > 1 ? [draftReference] : []) });
  const { report } = await run(['--execute', '--acknowledge-external-consumers', '--label', 'test'], network);
  const deletions = network.deletions();
  assert.deepEqual(deletions.map((call) => [call.method, call.path]), [
    ['POST', '/api/admin/media/discovered/deletions'],
    ['DELETE', '/api/admin/media/assets/media-asset%3Amanaged-1'],
  ]);
  assert.deepEqual(deletions.map((call) => call.body.acknowledgedExternalConsumers), [true, true]);
  assert.deepEqual(deletions[0].body.localReferences, [draftReference]);
  const lastCoachOsRead = network.calls.filter((call) => call.origin === 'http://coach-os.test:4322').at(-1);
  assert.deepEqual(lastCoachOsRead.query, { stableId: 'media-asset:managed-1', providerAssetId: 'provider-managed-1' });
  assert.equal(deletions[0].body.commandKey, 'media-cleanup:test:discovered-1');
  assert.deepEqual(report.deletions.map((outcome) => outcome.status), ['deleted', 'deleted']);
});

test('readConfiguration requires COACH_OS_URL or COACH_OS_PUBLIC_ORIGIN and supports COACH_OS_PUBLIC_ORIGIN fallback', () => {
  assert.throws(
    () => readConfiguration({
      COACH_OS_LIBRARY_API_URL: 'https://production.test',
      COACH_OS_SERVICE_ID: 'service-id',
      COACH_OS_SERVICE_SECRET: 'service-secret',
    }),
    /COACH_OS_URL or COACH_OS_PUBLIC_ORIGIN is required/,
  );

  const fromPublicOrigin = readConfiguration({
    COACH_OS_LIBRARY_API_URL: 'https://production.test',
    COACH_OS_SERVICE_ID: 'service-id',
    COACH_OS_SERVICE_SECRET: 'service-secret',
    COACH_OS_PUBLIC_ORIGIN: 'https://coach.example.test/ignored-path',
  });
  assert.equal(fromPublicOrigin.coachOsUrl, 'https://coach.example.test');
});

test('a Coach OS outage between preview and delete stops that deletion before production is called', async () => {
  let reads = 0;
  const network = stub({ local: () => (++reads > 3 ? new TypeError('fetch failed') : []) });
  const { report } = await run(['--execute', '--acknowledge-external-consumers'], network);
  assert.equal(network.deletions().length, 0);
  assert.deepEqual(report.deletions.map((outcome) => outcome.status), ['failed', 'failed']);
  assert.match(report.deletions[0].error, /unreachable/);
});
