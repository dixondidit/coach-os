import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { savePlan } from '../scripts/plan-demo-cleanup';

const config = { baseUrl: 'https://example.test', headers: { 'Content-Type': 'application/json', 'CF-Access-Client-Id': 'id', 'CF-Access-Client-Secret': 'secret' } };

test('the relink save sends the backed-up plan as expectedData', async (t) => {
  const fetchMock = mock.method(globalThis, 'fetch', async () => Response.json({ success: true }));
  t.after(() => fetchMock.mock.restore());
  await savePlan(config, 'client@example.com', '{"after":1}', '{"before":1}');
  const [url, init] = fetchMock.mock.calls[0].arguments as [string, RequestInit];
  assert.equal(url, 'https://example.test/api/admin/save-plan');
  assert.equal(init.method, 'POST');
  assert.deepEqual(JSON.parse(String(init.body)), { email: 'client@example.com', data: '{"after":1}', expectedData: '{"before":1}' });
});

test('a plan changed since the read says to re-run', async (t) => {
  const fetchMock = mock.method(globalThis, 'fetch', async () => Response.json({ error: 'changed' }, { status: 409 }));
  t.after(() => fetchMock.mock.restore());
  await assert.rejects(savePlan(config, 'client@example.com', '{}', '{}'), /nothing was written for this client\. Re-run the dry run/);
});
