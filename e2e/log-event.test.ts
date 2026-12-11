import assert from 'node:assert/strict';
import test from 'node:test';
import { clientRef, logEvent } from '../src/lib/logEvent';

// Captures what logEvent hands each console method, restoring them afterwards.
function capture(run: () => void) {
  const calls: { method: 'error' | 'warn' | 'log'; args: unknown[] }[] = [];
  const originals = { error: console.error, warn: console.warn, log: console.log };
  for (const method of ['error', 'warn', 'log'] as const) console[method] = (...args: unknown[]) => { calls.push({ method, args }); };
  try { run(); } finally { Object.assign(console, originals); }
  return calls;
}

test('logs one flat, JSON-safe object that Workers Logs can index by field', () => {
  const error = new TypeError('D1_ERROR: no such table: feedback');
  const [call, ...rest] = capture(() => logEvent('feedback.failed', { route: '/api/feedback', status: 500, retryable: false, skipped: undefined }, error));
  assert.equal(rest.length, 0);
  assert.equal(call.method, 'error');
  assert.equal(call.args.length, 1, 'a single object argument, not a message plus an error');
  const entry = call.args[0] as Record<string, unknown>;
  assert.deepEqual(JSON.parse(JSON.stringify(entry)), entry, 'survives a JSON round trip unchanged');
  assert.deepEqual({ ...entry, errorStack: undefined }, {
    event: 'feedback.failed', level: 'error', route: '/api/feedback', status: 500, retryable: false,
    errorName: 'TypeError', errorMessage: 'D1_ERROR: no such table: feedback', errorStack: undefined,
  });
  assert.match(String(entry.errorStack), /TypeError: D1_ERROR/);
});

test('level picks the console method and cannot be overridden by a field named event', () => {
  const calls = capture(() => {
    logEvent('reminders.run', { level: 'info', sent: 2, event: 'spoofed' });
    logEvent('feedback.email-skipped', { level: 'warn' });
  });
  assert.deepEqual(calls.map(({ method, args }) => [method, args[0]]), [
    ['log', { event: 'reminders.run', level: 'info', sent: 2 }],
    ['warn', { event: 'feedback.email-skipped', level: 'warn' }],
  ]);
});

test('email addresses never reach a field, even inside an error or a thrown string', () => {
  const calls = capture(() => {
    logEvent('reminders.client-failed', { note: 'for Client.Name+tag@example.co.uk' }, new Error('no device for anna@example.com'));
    logEvent('contact.failed', {}, 'bounced: peter@example.org');
  });
  const text = JSON.stringify(calls.map(({ args }) => args));
  assert.doesNotMatch(text, /@example/);
  assert.equal((calls[0].args[0] as Record<string, unknown>).note, 'for [email]');
  assert.deepEqual(calls[1].args[0], { event: 'contact.failed', level: 'error', errorName: 'string', errorMessage: 'bounced: [email]' });
});

test('clientRef is a stable 12-hex pseudonym that ignores case and spacing', async () => {
  const ref = await clientRef(' Anna@Example.com ');
  assert.match(ref, /^[0-9a-f]{12}$/);
  assert.equal(await clientRef('anna@example.com'), ref);
  assert.notEqual(await clientRef('peter@example.com'), ref);
});
