import { expect, test, type APIRequestContext } from '@playwright/test';
import { serviceIdentity } from './support/service-identity';

// The synthetic proxy forwards to the actual local Astro Worker and migrated D1.
const origin = 'http://127.0.0.1:4321';
const endpoint = `${origin}/api/admin/save-plan`;
const headers = { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret };
const clientEmail = (label: string) => `e2e-plan-${label}-${crypto.randomUUID()}@example.test`;
const plan = (email: string, date = '2026-10-14', title = 'Synthetic session') => JSON.stringify({
  name: 'Plan publication fixture', email, joined: '2026-10-01',
  coachNotes: 'Synthetic coach notes',
  trainingPlan: [{ date, title, nodes: [{ kind: 'prescription', name: 'Synthetic exercise',
    uniform: true, perRound: [{ reps: '8', load: '', rpe: '' }], notes: '' }] }],
});

async function currentPlan(request: APIRequestContext, email: string) {
  const response = await request.get(`${origin}/api/admin/client-plan?email=${encodeURIComponent(email)}`, { headers });
  expect(response.status(), await response.text()).toBe(200);
  const body = await response.json() as { data: string | null; publicationPrecondition: string };
  expect(body.publicationPrecondition).toBe('raw-json-v1');
  return body.data;
}

test('actual plan APIRoute advertises CAS and rejects missing or invalid preconditions on PUT and POST', async ({ request }) => {
  const email = clientEmail('preconditions');
  const data = plan(email);
  expect(await currentPlan(request, email)).toBeNull();
  for (const method of ['PUT', 'POST']) {
    const missing = await request.fetch(endpoint, { method, headers, data: { email, data } });
    expect(missing.status(), await missing.text()).toBe(428);
    for (const expectedData of [0, false, {}, []]) {
      const invalid = await request.fetch(endpoint, { method, headers, data: { email, data, expectedData } });
      expect(invalid.status(), await invalid.text()).toBe(400);
    }
  }
  expect(await currentPlan(request, email)).toBeNull();
});

test('actual local Worker/D1 CAS accepts one concurrent existing-plan writer and preserves that winner', async ({ request }) => {
  const email = clientEmail('existing');
  const expectedData = plan(email, '2026-10-07', 'Original session');
  const created = await request.put(endpoint, { headers, data: { email, data: expectedData, expectedData: null } });
  expect(created.status(), await created.text()).toBe(200);
  const proposals = [plan(email, '2026-10-14', 'Writer A'), plan(email, '2026-10-21', 'Writer B')];
  const responses = await Promise.all(proposals.map((data) => request.put(endpoint, { headers, data: { email, data, expectedData } })));
  expect(responses.map((response) => response.status()).sort()).toEqual([200, 409]);
  const winner = proposals[responses.findIndex((response) => response.status() === 200)];
  expect(await currentPlan(request, email)).toBe(winner);
  const stale = await request.put(endpoint, { headers, data: { email, data: expectedData, expectedData } });
  expect(stale.status(), await stale.text()).toBe(409);
  expect(await currentPlan(request, email)).toBe(winner);
});

test('actual local Worker/D1 CAS permits only one concurrent null-precondition first creator', async ({ request }) => {
  const email = clientEmail('first');
  expect(await currentPlan(request, email)).toBeNull();
  const proposals = [plan(email, '2026-10-14', 'First creator A'), plan(email, '2026-10-21', 'First creator B')];
  const responses = await Promise.all(proposals.map((data) => request.put(endpoint, { headers, data: { email, data, expectedData: null } })));
  expect(responses.map((response) => response.status()).sort()).toEqual([200, 409]);
  const winner = proposals[responses.findIndex((response) => response.status() === 200)];
  expect(await currentPlan(request, email)).toBe(winner);
});

test('actual plan publication returns 409 for unknown managed or thumbnail identities and preserves the prior plan', async ({ request }) => {
  const email = clientEmail('media');
  const expectedData = plan(email);
  const created = await request.put(endpoint, { headers, data: { email, data: expectedData, expectedData: null } });
  expect(created.status(), await created.text()).toBe(200);
  for (const reference of ['managed', 'thumbnail']) {
    const changed = JSON.parse(expectedData);
    changed.trainingPlan[0].nodes[0].exerciseMedia = [{
      exerciseMediaStableId: `exercise-media:e2e-${reference}`,
      mediaAssetStableId: reference === 'managed' ? 'media-asset:e2e-plan-unknown-managed' : null,
      mediaType: reference === 'managed' ? 'image' : 'external',
      ...(reference === 'thumbnail' ? { url: 'https://example.test/synthetic-demo' } : {}),
      isPrimary: true, displayOrder: 0, caption: null, accessibilityDescription: null,
      thumbnail: reference === 'thumbnail' ? { mediaAssetStableId: 'media-asset:e2e-plan-unknown-thumbnail', timeSeconds: null } : null,
    }];
    const rejected = await request.put(endpoint, { headers, data: { email, data: JSON.stringify(changed), expectedData } });
    expect(rejected.status(), await rejected.text()).toBe(409);
    expect((await rejected.json()).error).toContain('Media Asset is unavailable for publication');
    expect(await currentPlan(request, email)).toBe(expectedData);
  }
});
