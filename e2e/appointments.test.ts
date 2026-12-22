import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { requiresCloudflareAccess } from '../src/lib/accessPolicy';
import { adminAppointments, clientAppointments, writeAppointments } from '../src/lib/appointments';
import type { AppointmentWindow } from '../src/lib/appointmentTime';
import { migrationFiles } from './support/d1-migrations.mjs';
import { d1 } from './support/transactional-d1';

const email = 'first@example.com';
const other = 'second@example.com';
const service = { identity: { sub: 'service' }, serviceSub: 'service' };
const url = (query = '') => new URL(`https://example.test/api/communication/appointments?${query}`);
const instant = (date: string) => Date.parse(date) / 1000;
const before = instant('2027-03-01T00:00:00Z');
const slot = { date: '2027-03-07', time: '09:00', minutes: 50, timeZone: 'America/Chicago' };
const create = (count = 1) => ({ action: 'create', email, ...slot, count, requestId: crypto.randomUUID() });
const edit = (row: AppointmentWindow, scope: 'single' | 'future', move?: typeof slot) => ({
  requestId: crypto.randomUUID(), email, id: row.id, revision: row.revision, scope,
  ...(move ? { action: 'move', ...move } : { action: 'cancel' }),
});

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  for (const file of migrationFiles('db/migrations')) {
    sqlite.exec(readFileSync(`db/migrations/${file}`, 'utf8'));
    if (file.startsWith('0001')) {
      for (const client of [email, other]) sqlite.prepare("INSERT INTO clients (email, name) VALUES (?, 'Client')").run(client);
    }
  }
  const db = d1(sqlite);
  const write = (body: object, now = before, identity: object = service.identity) => writeAppointments({
    ...service, db, identity, now, request: new Request(url(), { method: 'POST', body: JSON.stringify(body) }),
  });
  const read = (client = email, query = '', now = before) =>
    clientAppointments({ db, identity: { email: client }, url: url(query), now });
  const list = async () => (await (await read()).json()).appointments as AppointmentWindow[];
  const lookup = async (id: string) => (await (await read(email, `id=${id}`)).json()).appointment as AppointmentWindow;
  return { db, sqlite, write, read, list, lookup };
}

test('weekly sessions follow wall time across DST, skipping deliberate exceptions on later series edits', async () => {
  const { write, list, lookup, read } = fixture();
  assert.equal((await write(create(5))).status, 200);
  const [past, anchor, moved, cancelled, last] = await list();
  assert.equal(past!.startsAt, instant('2027-03-07T15:00:00Z'));
  assert.equal(anchor!.startsAt, instant('2027-03-14T14:00:00Z'));
  const now = instant('2027-03-10T12:00:00Z');
  assert.equal((await write(edit(past!, 'future'), now)).status, 409);
  const single = edit(moved!, 'single', { ...slot, date: '2027-03-22', timeZone: 'Europe/London' });
  assert.equal((await write(single, now)).status, 200);
  assert.equal((await write(edit(cancelled!, 'single'), now)).status, 200);
  const change = edit(anchor!, 'future', { ...slot, date: '2027-03-15', minutes: 30, timeZone: 'Europe/London' });
  assert.equal((await write(change, now)).status, 200);
  assert.equal((await write(change, now)).status, 200);
  const current = await lookup(anchor!.id);
  assert.equal(current.startsAt, instant('2027-03-15T09:00:00Z'));
  assert.equal(current.endsAt, current.startsAt + 1800);
  assert.equal(current.revision, 2);
  assert.deepEqual(await lookup(past!.id), past);
  assert.equal((await lookup(moved!.id)).startsAt, instant('2027-03-22T09:00:00Z'));
  assert.equal((await lookup(cancelled!.id)).status, 'cancelled');
  assert.equal((await lookup(last!.id)).startsAt, instant('2027-04-05T08:00:00Z'));
  assert.equal((await write(edit(anchor!, 'future'), now)).status, 409);
  assert.equal((await write(edit(current, 'future'), now)).status, 200);
  assert.equal((await lookup(last!.id)).status, 'cancelled');
  assert.deepEqual((await (await read(email, '', now)).json()).appointments.map((row: AppointmentWindow) => row.id), [moved!.id]);
});

test('retries return the same occurrence without duplicating, reverting a move or reviving a cancellation', async () => {
  const { write, list, lookup } = fixture();
  const command = create();
  const results = await Promise.all([write(command), write(command)]);
  const { id } = await results[0].json();
  assert.deepEqual(await results[1].json(), { id });
  assert.equal((await list()).length, 1);
  assert.equal((await write({ ...command, time: '10:00' })).status, 409);
  const move = edit(await lookup(id), 'single', { ...slot, time: '10:00' });
  await write(move);
  const current = await lookup(id);
  assert.equal(current.startsAt, instant('2027-03-07T16:00:00Z'));
  const cancel = edit(current, 'single');
  for (const retry of [cancel, cancel, move, command]) assert.deepEqual(await (await write(retry)).json(), { id });
  assert.deepEqual(await lookup(id), { ...current, revision: 3, status: 'cancelled' });
  assert.deepEqual(await list(), []);
});

test('overlaps between clients reject the whole series, back-to-back times work and gaps or folds are explicit', async () => {
  const { write, list } = fixture();
  assert.equal((await write({ ...create(), email: other, date: '2027-03-21' })).status, 200);
  const rejected = await write(create(4));
  assert.equal(rejected.status, 409);
  assert.equal((await rejected.json()).conflict.clientEmail, other);
  assert.deepEqual(await list(), []);
  for (const [date, time] of [['2027-03-14', '02:30'], ['2027-11-07', '01:30']]) {
    const bad = await write({ ...create(), date, time });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /skipped or repeated/);
  }
  assert.equal((await write({ ...create(4), time: '09:50' })).status, 200);
  const rows = await list();
  assert.equal((await write(edit(rows[0]!, 'future', slot))).status, 409);
  assert.deepEqual(await list(), rows);
});

test('competing writes cannot double-book a slot or apply a stale series edit', async () => {
  const { write, list } = fixture();
  const competing = await Promise.all([write(create(3)), write(create(3))]);
  assert.deepEqual(competing.map(result => result.status).sort(), [200, 409]);
  const [first] = await list();
  // A shift by a full week may reuse the slots being vacated by this series.
  const move = { ...slot, date: '2027-03-14' };
  const edits = await Promise.all([
    write(edit(first!, 'future', move)),
    write(edit(first!, 'future', { ...move, time: '10:00' })),
  ]);
  assert.deepEqual(edits.map(result => result.status).sort(), [200, 409]);
  const rows = await list();
  assert.deepEqual(rows.map(row => row.revision), [2, 2, 2]);
  assert.equal(rows[0]!.id, first!.id);
});

test('only service calls can manage appointments and the signed-in active client can only read their own windows', async () => {
  const { db, sqlite, write, read, list } = fixture();
  assert.ok(requiresCloudflareAccess(url().pathname));
  assert.ok(requiresCloudflareAccess('/api/admin/appointments'));
  const admin = { db, timeZone: slot.timeZone, identity: { email }, url: url(), now: before };
  assert.equal((await adminAppointments(admin)).status, 401);
  assert.equal((await write(create(), before, { email })).status, 401);
  assert.equal((await read('')).status, 401);
  const { id } = await (await write(create())).json();
  const [own] = await list();
  assert.deepEqual(Object.keys(own!).sort(), ['clientEmail', 'endsAt', 'id', 'revision', 'startsAt', 'status']);
  assert.equal((await read(other, `id=${id}&email=${email}`)).status, 404);
  assert.deepEqual((await (await read(other, `email=${email}`)).json()).appointments, []);
  const week = await adminAppointments({ ...admin, ...service, url: url('week=2027-03-01') });
  assert.equal((await week.json()).appointments[0].id, id);
  assert.equal(week.headers.get('Cache-Control'), 'private, no-store');
  sqlite.prepare("UPDATE clients SET status = 'archived' WHERE email = ?").run(email);
  assert.equal((await read(email, `id=${id}`)).status, 403);
  assert.equal((await write(create())).status, 403);
  assert.equal((await write(edit(own!, 'single'))).status, 200);
  assert.equal((await write({ ...create(), email: other })).status, 200);
});
