import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

// /api/feedback is a cookie-authenticated write, so it must only accept the
// site's own origin. It used to trust any *.legacybrand.pages.dev host,
// which anyone could claim once the Pages project was deleted (#370). The
// route runs here for real against a fake D1; RESEND_API_KEY is unset unless a
// test sets it, so the origin tests attempt no email.

const cfEnv: Record<string, unknown> = {};
(globalThis as any).__feedbackOriginTestEnv = cfEnv;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== 'cloudflare:workers') return next(specifier, context);
    return { url: 'data:text/javascript,export const env = globalThis.__feedbackOriginTestEnv;', shortCircuit: true };
  },
});

const { POST: feedback } = await import('../src/pages/api/feedback');

let inserts = 0;
// The active-client guard (#379) finds an active client and lets them through.
const fakeDb = {
  prepare: (sql: string) => {
    const statement = {
      bind: () => statement,
      first: async () => (sql.includes('AS active') ? { active: 1 } : null),
      run: async () => { inserts += 1; return { success: true }; },
    };
    return statement;
  },
};

test.beforeEach(() => {
  inserts = 0;
  for (const key of Object.keys(cfEnv)) delete cfEnv[key];
  cfEnv.DB = fakeDb;
});

async function postFeedback(origin: string | null, siteOrigin = 'https://coaching.example') {
  const url = new URL('/api/feedback', siteOrigin);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (origin !== null) headers.Origin = origin;
  const request = new Request(url, { method: 'POST', headers, body: JSON.stringify({ message: 'Felt good', workout_date: '2026-11-11' }) });
  const response = await feedback({ request, url, locals: { user: { email: 'client@example.com' } } } as any);
  return { status: response.status, body: await response.json() };
}

test('production accepts feedback from https://coaching.example', async () => {
  const { status } = await postFeedback('https://coaching.example');
  assert.equal(status, 200);
  assert.equal(inserts, 1, 'the feedback is stored');
});

test('production rejects any *.pages.dev origin with 403', async () => {
  for (const origin of ['https://legacybrand.pages.dev', 'https://abc123.legacybrand.pages.dev', 'https://evil.pages.dev']) {
    const { status, body } = await postFeedback(origin);
    assert.equal(status, 403, origin);
    assert.equal(body.error, 'Forbidden: Origin mismatch');
  }
  assert.equal(inserts, 0, 'nothing is stored');
});

test('production rejects a request with no Origin header', async () => {
  assert.equal((await postFeedback(null)).status, 403);
  assert.equal(inserts, 0);
});

test('production rejects a localhost origin; only the dev server itself accepts one', async () => {
  assert.equal((await postFeedback('http://localhost:4321')).status, 403);
  assert.equal(inserts, 0);
  assert.equal((await postFeedback('http://localhost:4321', 'http://localhost:4321')).status, 200);
  assert.equal(inserts, 1);
});

// The privacy notice promises Coach only a short alert, never the message
// itself (#383).
test('the feedback email says who wrote and links to Coach OS when COACH_OS_PUBLIC_ORIGIN is set, without the message', async () => {
  cfEnv.RESEND_API_KEY = 're_test';
  cfEnv.EMAIL_FROM = 'notifications@coaching.example';
  cfEnv.COACH_ALERT_EMAIL = 'coach@example.com';
  cfEnv.COACH_OS_PUBLIC_ORIGIN = 'https://coach.example.com';
  const sent: any[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    assert.equal(String(url), 'https://api.resend.com/emails');
    sent.push(JSON.parse(String(init?.body)));
    return Response.json({ id: 'test' });
  }) as typeof fetch;
  try {
    const url = new URL('/api/feedback', 'https://coaching.example');
    const request = new Request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://coaching.example' },
      body: JSON.stringify({ message: 'My left knee ached after the split squats', workout_date: '2026-11-11', exercise_name: 'Split squat' }),
    });
    const response = await feedback({ request, url, locals: { user: { email: 'client@example.com' } } } as any);
    assert.equal(response.status, 200);
  } finally { globalThis.fetch = realFetch; }

  assert.equal(sent.length, 1);
  assert.equal(sent[0].subject, 'New feedback from client@example.com');
  assert.equal(sent[0].text, 'client@example.com sent feedback on their 2026-11-11 workout.\nOpen it in Coach OS: https://coach.example.com/');
  assert.equal(sent[0].html, undefined);
  assert.doesNotMatch(JSON.stringify(sent[0]), /knee|Split squat/);
});
