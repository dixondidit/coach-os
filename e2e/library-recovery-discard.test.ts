// A Library publish that timed out before the Worker committed leaves a
// recovery receipt that blocks every later publish. Recover discards it once
// the attempt is long past and the Worker holds no matching publication;
// before that it keeps it. Staged changes are untouched either way.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const directory = mkdtempSync(join(tmpdir(), 'library-recovery-'));
process.env.COACH_OS_DB_PATH = join(directory, 'coach.sqlite');
process.env.DOTENV_CONFIG_PATH = join(directory, 'no-env');
process.env.COACH_OS_LIBRARY_API_URL = 'https://worker.invalid';
const local = new DatabaseSync(process.env.COACH_OS_DB_PATH);
local.exec(readFileSync('tools/coach-os/src/db/current-schema.sql', 'utf8'));
const { POST: recover } = await import('../tools/coach-os/src/pages/api/library-recovery');
const { db } = await import('../tools/coach-os/src/db');
test.after(() => { db.$client.close(); local.close(); rmSync(directory, { recursive: true, force: true }); });

const operation = { stableId: 'exercise:goblet-squat', field: 'canonicalName', baselineValue: 'Goblet Squat', proposedValue: 'Goblet Squat Hold', baselineVersion: 'v1' };
local.prepare('INSERT INTO library_change_fields(stable_id, field, baseline_value, proposed_value, baseline_version) VALUES(?,?,?,?,?)')
  .run(operation.stableId, operation.field, operation.baselineValue, operation.proposedValue, operation.baselineVersion);
const staged = () => local.prepare('SELECT * FROM library_change_fields').all();
const receipts = () => local.prepare('SELECT COUNT(*) AS count FROM library_publication_recovery').get() as { count: number };

async function recoverWithNoPublications(createdAt: number) {
  local.prepare('DELETE FROM library_publication_recovery').run();
  local.prepare('INSERT INTO library_publication_recovery(id, operations_json, publication_id, created_at) VALUES(1, ?, NULL, ?)').run(JSON.stringify([operation]), createdAt);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    assert.equal(new URL(String(input)).pathname, '/api/admin/library/publications');
    return Response.json({ publications: [] });
  };
  try { return await recover({} as Parameters<typeof recover>[0]); } finally { globalThis.fetch = originalFetch; }
}

test('a receipt with no matching publication is kept while the attempt is recent, and discarded once it is long past', async () => {
  const before = staged();

  const recent = await recoverWithNoPublications(Date.now() - 60_000);
  assert.equal(recent.status, 409);
  assert.equal(receipts().count, 1);

  const stale = await recoverWithNoPublications(Date.now() - 11 * 60_000);
  assert.equal(stale.status, 200, await stale.clone().text());
  assert.deepEqual(await stale.json(), { status: 'discarded' });
  assert.equal(receipts().count, 0);
  assert.deepEqual(staged(), before);
});
