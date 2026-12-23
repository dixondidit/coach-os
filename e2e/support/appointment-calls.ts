import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { adminAppointments, clientAppointments } from '../../src/lib/appointments';
import { readyAppointment } from '../../src/lib/appointmentCalls';
import { activeLiveSession, joinLiveSession, startLiveSession, waitForLiveSession } from '../../src/lib/liveSessions';
import type { RealtimeKit } from '../../src/lib/realtimeKit';
import { d1 } from './transactional-d1';

export const email = 'browser.fixture@example.com';
export const other = 'second@example.com';
export const startsAt = Date.parse('2027-01-04T10:00:00Z') / 1000;
export const opensAt = startsAt - 600;
export const endsAt = startsAt + 3000;
const origin = 'https://coaching.test';
const service = { identity: { sub: 'service' }, serviceSub: 'service' };

// The browser tests and the route tests share the real appointment and call
// handlers, with a disposable database, fixed clock and no provider traffic.
export function callFixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync('db/schema.sql', 'utf8'));
  for (const client of [email, other]) sqlite.prepare("INSERT INTO clients (email, name) VALUES (?, 'Fixture')").run(client);
  const db = d1(sqlite);
  const book = (owner = email, time = startsAt) => {
    const id = crypto.randomUUID();
    sqlite.prepare(`INSERT INTO session_appointments (id, client_email, starts_at, ends_at, time_zone, status, series_index, series_length)
      VALUES (?, ?, ?, ?, 'UTC', 'scheduled', 0, 1)`).run(id, owner, time, time + 3000);
    return { id, revision: 1 };
  };
  const appointment = book();
  const clock = { time: opensAt };
  const now = () => clock.time;
  const calls: string[] = [];
  let meetings = 0;
  const kit: RealtimeKit = {
    async createMeeting(_, transcribe) { calls.push(`create:${transcribe}`); return `room-${++meetings}`; },
    async addCoach(id) { calls.push(`coach:${id}`); return 'coach'; },
    async addClient(id) { calls.push(`client:${id}`); return `client-${id}`; },
    async deactivateMeeting(id) { calls.push(`end:${id}`); },
    async disableTranscription() {},
    async fetchTranscriptCsv() { throw new Error('Unexpected transcript'); },
  };
  function post(body: unknown, from = origin) {
    const url = new URL('/api/communication/live-sessions/wait', origin);
    return { url, request: new Request(url, { method: 'POST', body: JSON.stringify(body), headers: { Origin: from } }) };
  }
  const start = (body: object = { email, appointment }) =>
    startLiveSession({ db, kit, ...service, now, ...post(body) });
  const ready = (sessionId: string) => readyAppointment({ db, ...service, now: now(), ...post({ sessionId }) });
  const wait = (body: object, user = { email, impersonating: false }, from?: string) =>
    waitForLiveSession({ db, kit, user, now, ...post(body, from) });
  const active = () => activeLiveSession({ db, kit, user: { email }, now });
  const join = (id: string) => joinLiveSession({ db, kit, user: { email }, now, id, ...post({}) });
  const upcoming = (client = email) => adminAppointments({
    db, ...service, now: now(), timeZone: 'UTC', url: new URL(`/api/admin/appointments?email=${client}`, origin),
  });
  const schedule = () => clientAppointments({ db, now: now(), identity: { email }, url: new URL(origin), configured: true });
  return { sqlite, kit, clock, calls, book, appointment, start, ready, wait, active, join, upcoming, schedule };
}
