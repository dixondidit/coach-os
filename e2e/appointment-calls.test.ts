import assert from 'node:assert/strict';
import test from 'node:test';
import { WAIT_SECONDS } from '../src/lib/appointmentTime';
import { callFixture, email, endsAt, opensAt, other, startsAt } from './support/appointment-calls';

test('only the signed-in client can enter in [start - 10 minutes, end), and waiting shares no media or device state', async () => {
  const { clock, calls, appointment, wait, start, upcoming } = callFixture();
  const body = { ...appointment, action: 'enter', waitId: crypto.randomUUID() };
  clock.time--;
  assert.equal((await wait(body)).status, 409);
  assert.equal((await start()).status, 409);
  clock.time = opensAt;
  assert.equal((await wait(body, { email: other, impersonating: false })).status, 404);
  assert.equal((await wait(body, { email, impersonating: true })).status, 403);
  assert.equal((await wait(body, undefined, 'https://another.test')).status, 403);
  assert.equal((await wait({ ...body, email: other })).status, 400);
  assert.equal((await start({ email: other, appointment })).status, 409);
  assert.deepEqual(await (await wait(body)).json(), { expiresIn: WAIT_SECONDS });
  const [row] = (await (await upcoming()).json()).appointments;
  assert.equal(row.waiting, 1);
  assert.ok(!JSON.stringify(row).includes(body.waitId));
  assert.deepEqual((await (await upcoming(other)).json()).appointments, []);
  clock.time = endsAt - 1;
  assert.deepEqual(await (await wait(body)).json(), { expiresIn: 1 });
  clock.time++;
  assert.equal((await wait({ ...body, action: 'refresh' })).status, 409);
  assert.equal((await wait(body)).status, 409);
  assert.equal((await start()).status, 409);
  assert.deepEqual((await (await upcoming()).json()).appointments, []);
  assert.deepEqual(calls, []);
});

test('leaving, tab replacement, expiry, rescheduling and cancellation invalidate only the affected wait', async () => {
  const { sqlite, clock, appointment, wait, start, upcoming } = callFixture();
  const waiting = async () => (await (await upcoming()).json()).appointments[0].waiting;
  const first = { ...appointment, waitId: crypto.randomUUID() };
  const next = { ...appointment, waitId: crypto.randomUUID() };
  await wait({ ...first, action: 'enter' });
  await wait({ ...next, action: 'enter' });
  await wait({ ...first, action: 'leave' });
  assert.equal((await wait({ ...first, action: 'refresh' })).status, 409);
  assert.equal(await waiting(), 1);
  clock.time += WAIT_SECONDS;
  assert.equal(await waiting(), 0);
  assert.equal((await wait({ ...next, action: 'refresh' })).status, 409);
  await wait({ ...next, action: 'enter' });
  await wait({ ...next, action: 'leave' });
  assert.equal(await waiting(), 0);
  await wait({ ...next, action: 'enter' });
  clock.time += 120;
  sqlite.exec('UPDATE session_appointments SET revision = 2, starts_at = starts_at + 60');
  assert.equal(await waiting(), 0);
  assert.equal((await wait({ ...next, action: 'refresh' })).status, 409);
  assert.equal((await start()).status, 409);
  assert.equal((await wait({ ...next, revision: 2, action: 'enter' })).status, 200);
  sqlite.exec("UPDATE session_appointments SET status = 'cancelled', revision = 3");
  assert.equal((await wait({ ...next, revision: 2, action: 'refresh' })).status, 409);
  assert.equal((await wait({ ...next, revision: 3, action: 'enter' })).status, 409);
});

test('only the matching coach connection releases a token, never a different appointment, client or unscheduled room', async () => {
  const { appointment, calls, wait, start, book, ready, active, join, upcoming, clock } = callFixture();
  // Back-to-back appointments have overlapping join windows.
  clock.time = endsAt - 300;
  const tab = { ...appointment, waitId: crypto.randomUUID() };
  await wait({ ...tab, action: 'enter' });
  const refresh = () => wait({ ...tab, action: 'refresh' }).then(response => response.json());
  const another = book(email, endsAt);
  const different = await (await start({ email, appointment: another })).json();
  await ready(different.session.id);
  await start({ email: other });
  assert.deepEqual(await refresh(), { expiresIn: WAIT_SECONDS });
  const unscheduled = await (await start({ email })).json();
  assert.equal((await (await active()).json()).session.id, unscheduled.session.id);
  assert.deepEqual(await refresh(), { expiresIn: WAIT_SECONDS });
  const responses = await Promise.all([start(), start()]);
  assert.deepEqual(responses.map(r => r.status).sort(), [201, 409]);
  const { session } = await responses.find(r => r.ok)!.json();
  assert.deepEqual(await refresh(), { expiresIn: WAIT_SECONDS });
  assert.equal((await ready(session.id)).status, 200);
  assert.equal((await start()).status, 409);
  assert.equal(calls.filter(c => c.startsWith('create')).length, 4);
  assert.equal((await (await active()).json()).session, null);
  assert.equal((await join(session.id)).status, 404);
  assert.ok(!calls.some(c => c.startsWith('client:')));
  const match = await refresh();
  assert.equal(match.token, 'client-room-4');
  assert.equal(match.sessionId, session.id);
  const connect = { ...tab, action: 'connect', sessionId: session.id };
  assert.equal((await wait({ ...connect, sessionId: different.session.id })).status, 409);
  assert.equal((await wait(connect)).status, 200);
  assert.equal((await wait(connect)).status, 409);
  assert.equal((await (await upcoming()).json()).appointments[0].waiting, 0);
  // A reconnect goes to the same room, but cannot publish once the wait expires.
  assert.equal((await (await wait({ ...tab, action: 'enter' })).json()).sessionId, session.id);
  clock.time += WAIT_SECONDS;
  assert.equal((await wait(connect)).status, 409);
});

test('after the booked end, only the client whose call is still running can get back into it', async () => {
  const running = async () => {
    const f = callFixture();
    f.clock.time = startsAt;
    const { session } = await (await f.start()).json();
    await f.ready(session.id);
    f.clock.time = endsAt;
    const access = async () => [(await (await f.active()).json()).session?.id === session.id, (await f.join(session.id)).status];
    return { ...f, access };
  };
  const f = await running();
  assert.deepEqual(await f.access(), [true, 200]);
  f.clock.time--;
  assert.deepEqual(await f.access(), [false, 404]);

  const closed: Array<(f: Awaited<ReturnType<typeof running>>) => unknown> = [
    f => f.sqlite.exec("UPDATE live_sessions SET status = 'ended', ended_at = 1"),
    f => f.sqlite.exec('UPDATE session_appointment_calls SET ready = 0'),
    f => f.sqlite.exec('UPDATE session_appointments SET revision = 2'),
    f => f.sqlite.exec("UPDATE session_appointments SET status = 'cancelled'"),
    f => f.sqlite.prepare('UPDATE session_appointments SET client_email = ?').run(other),
    f => f.start({ email }),
  ];
  for (const close of closed) {
    const f = await running();
    await close(f);
    assert.deepEqual(await f.access(), [false, 404], String(close));
  }
});

test('cancellation during provider setup or while joining cannot publish a room or connect a waiting camera', async () => {
  const { sqlite, calls, kit, start, ready, appointment, wait, active } = callFixture();
  const cancel = () => sqlite.exec("UPDATE session_appointments SET status = 'cancelled', revision = revision + 1");
  const original = kit.addCoach;
  kit.addCoach = async (...args) => { cancel(); return original(...args); };
  assert.equal((await start()).status, 409);
  assert.ok(calls.includes('end:room-1'));
  assert.equal(sqlite.prepare('SELECT id FROM live_sessions').get(), undefined);
  kit.addCoach = original;
  const next = { ...appointment, revision: 3 };
  sqlite.exec("UPDATE session_appointments SET status = 'scheduled', revision = 3");
  const { session } = await (await start({ email, appointment: next })).json();
  await ready(session.id);
  const tab = { ...next, waitId: crypto.randomUUID() };
  const token = await (await wait({ ...tab, action: 'enter' })).json();
  assert.equal(token.sessionId, session.id);
  cancel();
  assert.equal((await wait({ ...tab, action: 'connect', sessionId: session.id })).status, 409);
  assert.equal((await (await active()).json()).session, null);
});

test('a closed appointment room can be restarted without moving a waiting tab to an on-demand call', async () => {
  const { appointment, start, ready, wait, calls, sqlite } = callFixture();
  const tab = { ...appointment, waitId: crypto.randomUUID() };
  const { session } = await (await start()).json();
  await ready(session.id);
  await start({ email });
  assert.deepEqual(await (await wait({ ...tab, action: 'enter' })).json(), { expiresIn: WAIT_SECONDS });
  const restarted = await (await start()).json();
  await ready(restarted.session.id);
  assert.equal((await (await wait({ ...tab, action: 'refresh' })).json()).sessionId, restarted.session.id);
  sqlite.prepare("UPDATE clients SET status = 'archived' WHERE email = ?").run(email);
  assert.equal((await wait({ ...tab, action: 'connect', sessionId: restarted.session.id })).status, 403);
  assert.deepEqual(calls.filter(c => c.startsWith('client:')), ['client:room-3']);
});

test('a client arriving at 09:50 can wait until 10:02, but a late token cannot outlive the tab', async () => {
  const { clock, kit, calls, appointment, wait, start, ready } = callFixture();
  const tab = { ...appointment, waitId: crypto.randomUUID() };
  assert.equal((await wait({ ...tab, action: 'enter' })).status, 200);
  while (clock.time < startsAt + 120) {
    clock.time += 15;
    assert.deepEqual(await (await wait({ ...tab, action: 'refresh' })).json(), { expiresIn: WAIT_SECONDS });
  }
  assert.deepEqual(calls, []);
  const { session } = await (await start()).json();
  await ready(session.id);
  assert.equal((await (await wait({ ...tab, action: 'refresh' })).json()).sessionId, session.id);
  const addClient = kit.addClient;
  kit.addClient = async (...args) => {
    await wait({ ...tab, action: 'leave' });
    return addClient(...args);
  };
  assert.equal((await wait({ ...tab, action: 'refresh' })).status, 409);
});
