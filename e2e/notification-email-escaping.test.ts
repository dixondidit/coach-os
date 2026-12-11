import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

// Feedback sends plain-text alerts without the visitor's words (#383; see
// public-form-routes and feedback-origin). The route runs here for real:
// `cloudflare:workers` is swapped for an `env` the test controls, and `fetch`
// is caught before anything leaves the machine.

const cfEnv: Record<string, unknown> = {};
(globalThis as any).__notificationTestEnv = cfEnv;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== 'cloudflare:workers') return next(specifier, context);
    return { url: 'data:text/javascript,export const env = globalThis.__notificationTestEnv;', shortCircuit: true };
  },
});

const { POST: feedback } = await import('../src/pages/api/feedback');

const LINK = '<a href="https://evil.test/login">Reset your password</a>';
const ESCAPED_LINK = '&lt;a href=&quot;https://evil.test/login&quot;&gt;Reset your password&lt;/a&gt;';

const fakeDb = (rows: Record<string, unknown> = {}) => ({
  prepare: (sql: string) => {
    const statement = {
      bind: () => statement,
      first: async () => Object.entries(rows).find(([table]) => sql.includes(table))?.[1] ?? null,
      run: async () => ({ success: true }),
    };
    return statement;
  },
  batch: async () => [],
});

// Runs one request with a fake Resend and returns the email it would send.
async function captureEmail(send: () => Response | Promise<Response>) {
  const emails: Array<{ subject: string; html: string }> = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url) === 'https://challenges.cloudflare.com/turnstile/v0/siteverify') return Response.json({ success: true, hostname: 'coaching.example' });
    assert.equal(String(url), 'https://api.resend.com/emails', 'only Resend is called');
    emails.push(JSON.parse(String(init?.body)));
    return Response.json({ id: 'test' });
  }) as typeof fetch;
  try {
    const response = await send();
    return { status: response.status, email: emails[0] };
  } finally {
    globalThis.fetch = realFetch;
  }
}

const json = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

const postFeedback = (body: Record<string, unknown>, email = 'client@example.com') => feedback({
  request: json('https://coaching.example/api/feedback', { message: 'Felt good', workout_date: '2026-11-10', ...body }, { Origin: 'https://coaching.example' }),
  url: new URL('https://coaching.example/api/feedback'),
  locals: { user: { email } },
} as any);

test.beforeEach(() => {
  for (const key of Object.keys(cfEnv)) delete cfEnv[key];
  Object.assign(cfEnv, {
    RESEND_API_KEY: 're_test',
    TURNSTILE_SECRET_KEY: 'turnstile-test',
    EMAIL_FROM: 'notifications@coaching.example',
    COACH_ALERT_EMAIL: 'coach@example.com',
    DB: fakeDb({ 'AS active': { active: 1 } }),
  });
});

test('feedback exercise name is capped at 200 characters', async () => {
  assert.equal((await captureEmail(() => postFeedback({ exercise_name: 'x'.repeat(200) }))).status, 200);
  const tooLong = await captureEmail(() => postFeedback({ exercise_name: 'x'.repeat(201) }));
  assert.equal(tooLong.status, 400);
  assert.equal(tooLong.email, undefined, 'nothing is emailed for rejected feedback');
});
