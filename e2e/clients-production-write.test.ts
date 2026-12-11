import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import test from 'node:test';

// /api/clients writes production through productionD1.execute (#505): a new
// client's registry row and empty plan, then the local mirror, and a refused
// production write leaves the mirror alone. Synthetic SQLite behind a stubbed
// D1 REST API; nothing reaches Cloudflare.
const directory = mkdtempSync(join(tmpdir(), 'clients-production-write-'));
process.env.COACH_OS_DB_PATH = join(directory, 'coach.sqlite');
process.env.DOTENV_CONFIG_PATH = join(directory, 'no-env');
delete process.env.COACH_OS_LIBRARY_API_URL;
process.env.CLOUDFLARE_ACCOUNT_ID = 'synthetic';
process.env.CLOUDFLARE_API_TOKEN = 'synthetic';
process.env.PRODUCTION_D1_DATABASE_NAME = 'synthetic-db';
process.env.PRODUCTION_D1_DATABASE_ID = 'synthetic-db-id';
const local = new DatabaseSync(process.env.COACH_OS_DB_PATH);
local.exec(readFileSync('tools/coach-os/src/db/current-schema.sql', 'utf8'));
const { POST, PUT } = await import('../tools/coach-os/src/pages/api/clients');
const { db } = await import('../tools/coach-os/src/db');
test.after(() => { db.$client.close(); local.close(); rmSync(directory, { recursive: true, force: true }); });

const remote = new DatabaseSync(':memory:');
remote.exec(readFileSync('db/schema.sql', 'utf8'));
for (const file of readdirSync('db/migrations').sort()) remote.exec(readFileSync(`db/migrations/${file}`, 'utf8'));

const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.hostname !== 'api.cloudflare.com') throw new Error(`Unexpected transport ${url.href}`);
  const { sql, params } = JSON.parse(String(init?.body)) as { sql: string; params: SQLInputValue[] };
  try {
    return Response.json({ success: true, result: [{ success: true, results: remote.prepare(sql).all(...params) }] });
  } catch (error) {
    return Response.json({ success: false, errors: [{ message: (error as Error).message }] }, { status: 400 });
  }
};
test.after(() => { globalThis.fetch = originalFetch; });

const call = (route: typeof POST, body: unknown) =>
  route({ request: new Request('https://coach.invalid/api/clients', { method: 'POST', body: JSON.stringify(body) }) } as Parameters<typeof POST>[0]);

test('a new client gets a production registry row and empty plan, then a local row', async () => {
  const response = await call(POST, { email: 'New@Example.test', name: 'New Client', displayOrder: 1.5 });
  assert.equal(response.status, 201, await response.clone().text());
  assert.deepEqual({ ...remote.prepare('SELECT name, display_order FROM clients WHERE email = ?').get('new@example.test') }, { name: 'New Client', display_order: 1.5 });
  assert.equal(JSON.parse((remote.prepare('SELECT data FROM client_plans WHERE email = ?').get('new@example.test') as { data: string }).data).name, 'New Client');
  assert.ok(local.prepare('SELECT 1 FROM clients WHERE email = ?').get('new@example.test'));

  const renamed = await call(PUT, { email: 'new@example.test', name: 'Renamed Client' });
  assert.equal(renamed.status, 200, await renamed.clone().text());
  assert.equal(JSON.parse((remote.prepare('SELECT data FROM client_plans WHERE email = ?').get('new@example.test') as { data: string }).data).name, 'Renamed Client');
});

test('a production refusal (duplicate client) is a 409 and writes nothing locally', async () => {
  remote.prepare("INSERT INTO clients (email, name) VALUES ('taken@example.test', 'Taken')").run();
  const response = await call(POST, { email: 'taken@example.test', name: 'Someone Else' });
  assert.equal(response.status, 409);
  assert.equal(local.prepare('SELECT 1 FROM clients WHERE email = ?').get('taken@example.test'), undefined);
});
