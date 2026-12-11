import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { DEFAULT_INTAKE_FORM_CONFIG, getIntakeFields } from '../src/lib/intakeConfig';
import { verifyTurnstile } from '../src/lib/turnstile';

// The public intake form stores whatever a stranger sends, so
// Turnstile must refuse it unless Cloudflare vouches for the token on this
// hostname (#379). The real route runs here against db/schema.sql and every
// migration in node:sqlite; `cloudflare:workers` is swapped for an `env` the test controls
// and `fetch` stands in for siteverify and Resend.

const cfEnv: Record<string, unknown> = {};
(globalThis as any).__publicFormTestEnv = cfEnv;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== 'cloudflare:workers') return next(specifier, context);
    return { url: 'data:text/javascript,export const env = globalThis.__publicFormTestEnv;', shortCircuit: true };
  },
});

const { POST: intake } = await import('../src/pages/api/intake');

const SCHEMA = readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8');
const MIGRATIONS = new URL('../db/migrations/', import.meta.url);
const SITE = 'https://coaching.example';
const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const RESEND = 'https://api.resend.com/emails';
const TOKEN = 'intake-token-123456';
const LINK = '<a href="https://evil.test/">x</a>';

function d1(sqlite: DatabaseSync): any {
  const plain = (row: unknown) => (row ? { ...(row as Record<string, unknown>) } : null);
  const wrap = (statement: ReturnType<DatabaseSync['prepare']>, values: SQLInputValue[] = []) => ({
    bind: (...next: SQLInputValue[]) => wrap(statement, next),
    first: async () => plain(statement.get(...values)),
    all: async () => ({ results: statement.all(...values).map(plain) }),
    run: async () => { const result = statement.run(...values); return { success: true, meta: { changes: Number(result.changes) } }; },
    runSync: () => ({ success: true, meta: { changes: Number(statement.run(...values).changes) } }),
  });
  return {
    prepare: (sql: string) => wrap(sqlite.prepare(sql)),
    batch: async (statements: Array<{ runSync: () => unknown }>) => {
      sqlite.exec('BEGIN');
      try {
        const results = statements.map((statement) => statement.runSync());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

let sqlite: DatabaseSync;
let siteverify: () => Response | Promise<Response>;
let calls: Array<{ url: string; body: any }>;
const realFetch = globalThis.fetch;
const realConsoleError = console.error;

test.beforeEach(() => {
  sqlite = new DatabaseSync(':memory:');
  sqlite.exec(SCHEMA);
  for (const file of readdirSync(MIGRATIONS).sort()) sqlite.exec(readFileSync(new URL(file, MIGRATIONS), 'utf8'));
  sqlite.prepare('INSERT INTO intake_links (token, prospect_email, expires_at) VALUES (?, ?, ?)')
    .run(TOKEN, 'prospect@example.com', Math.floor(Date.now() / 1000) + 3600);
  for (const key of Object.keys(cfEnv)) delete cfEnv[key];
  Object.assign(cfEnv, {
    DB: d1(sqlite),
    TURNSTILE_SECRET_KEY: 'secret',
    RESEND_API_KEY: 're_test',
    EMAIL_FROM: 'notifications@coaching.example',
    COACH_ALERT_EMAIL: 'coach@example.com',
    COACH_DEFAULT_TIME_ZONE: 'America/Chicago',
  });
  siteverify = () => Response.json({ success: true, hostname: 'coaching.example' });
  calls = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url);
    if (target === SITEVERIFY) {
      calls.push({ url: target, body: Object.fromEntries(init?.body as FormData) });
      return siteverify();
    }
    assert.equal(target, RESEND, 'only siteverify and Resend are called');
    calls.push({ url: target, body: JSON.parse(String(init?.body)) });
    return Response.json({ id: 'test' });
  }) as typeof fetch;
  console.error = () => {};
});

test.afterEach(() => {
  globalThis.fetch = realFetch;
  console.error = realConsoleError;
  sqlite.close();
});

const post = (path: string, body: Record<string, unknown>) => new Request(`${SITE}${path}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.7', 'user-agent': 'test-agent' },
  body: JSON.stringify(body),
});

const answers = Object.fromEntries(getIntakeFields(DEFAULT_INTAKE_FORM_CONFIG).map((field) => [
  field.id, field.type === 'select' ? field.options![0]!.value : `Answer ${LINK}`,
]));

async function postIntake(body: Record<string, unknown> = {}) {
  const response = await intake({ request: post('/api/intake', {
    token: TOKEN, name: `Bea ${LINK}`, email: 'Bea@Example.com', phone: '555-0100', answers,
    pricingInterest: DEFAULT_INTAKE_FORM_CONFIG.pricing.options[0]!.value, pricingAck: true, consent: true,
    cf_turnstile_token: 'turnstile-token', ...body,
  }), locals: {} } as any);
  return { status: response.status, body: await response.json() as any };
}

const count = (table: string) => (sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const linkUsedAt = () => (sqlite.prepare('SELECT used_at FROM intake_links WHERE token = ?').get(TOKEN) as { used_at: number | null }).used_at;
const siteverifyCalls = () => calls.filter((call) => call.url === SITEVERIFY);
const emails = () => calls.filter((call) => call.url === RESEND);

function assertNothingStored() {
  assert.equal(count('intake_submissions'), 0, 'no intake is stored');
  assert.equal(linkUsedAt(), null, 'the intake link is still unused');
  assert.equal(emails().length, 0, 'nothing is emailed');
}

const routes = [['intake', postIntake]] as const;

test('a valid intake is verified, stored with its consent version, spends its link and sends a short alert', async () => {
  const { status, body } = await postIntake();
  assert.equal(status, 200);
  assert.deepEqual(body, { success: true });

  assert.equal(siteverifyCalls().length, 1);
  const row = { ...sqlite.prepare('SELECT token, name, email, phone, data, pricing_ack, consent_version, ip, user_agent, status FROM intake_submissions').get() as Record<string, unknown> };
  const data = JSON.parse(String(row.data));
  delete row.data;
  assert.deepEqual(row, {
    token: TOKEN, name: `Bea ${LINK}`, email: 'bea@example.com', phone: '555-0100', pricing_ack: 1, consent_version: '2026-11',
    ip: '203.0.113.7', user_agent: 'test-agent', status: 'new',
  });
  assert.deepEqual(data.answers, answers);
  assert.equal(data.pricingInterest, DEFAULT_INTAKE_FORM_CONFIG.pricing.options[0]!.value);
  assert.equal(count('intake_submissions'), 1);
  assert.equal(typeof linkUsedAt(), 'number', 'the intake link is spent');

  // The privacy notice promises a short alert: no answers, phone or pricing choice (#383).
  const [email] = emails();
  assert.ok(email, 'the notification was sent');
  const date = new Date().toLocaleDateString('en-US', { timeZone: 'America/Chicago', dateStyle: 'long' });
  assert.equal(email.body.subject, `New intake from Bea ${LINK}`);
  assert.equal(email.body.text, `Bea ${LINK} submitted the intake form on ${date}.`);
  assert.equal(email.body.html, undefined, 'plain text only, so the name cannot become markup');
  const sent = JSON.stringify(email.body);
  for (const secret of ['Answer', '555-0100', DEFAULT_INTAKE_FORM_CONFIG.pricing.options[0]!.label]) {
    assert.ok(!sent.includes(secret), `the email leaves out ${secret}`);
  }

  // When COACH_OS_PUBLIC_ORIGIN is configured, the intake alert appends the Coach OS link.
  cfEnv.COACH_OS_PUBLIC_ORIGIN = 'https://coach.example.com';
  sqlite.prepare('UPDATE intake_links SET used_at = NULL WHERE token = ?').run(TOKEN);
  assert.equal((await postIntake()).status, 200);
  const linkedEmail = emails().at(-1)!;
  assert.equal(
    linkedEmail.body.text,
    `Bea ${LINK} submitted the intake form on ${date}.\nOpen it in Coach OS: https://coach.example.com/`,
  );
});

test('two submits of one intake link that both pass the link check store and email only one intake', async () => {
  // Hold each batch until both submits reach it, so both have already read the link as unused.
  const db = cfEnv.DB as { batch: (statements: unknown[]) => Promise<unknown> };
  const batch = db.batch;
  let release!: () => void;
  const bothArrived = new Promise<void>((resolve) => { release = resolve; });
  let arrived = 0;
  db.batch = async (statements) => {
    if (++arrived === 2) release();
    await bothArrived;
    return batch(statements);
  };

  const results = await Promise.all([postIntake(), postIntake()]);
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 410]);
  assert.equal(count('intake_submissions'), 1);
  assert.equal(emails().length, 1);
});

test('an intake without consent is refused and nothing is stored or emailed', async () => {
  for (const consent of [false, undefined]) {
    const { status, body } = await postIntake({ consent });
    assert.equal(status, 400);
    assert.equal(body.error, 'Please agree to the privacy statement before submitting.');
  }
  assertNothingStored();
});

for (const [name, send] of routes) {
  test(`${name}: a missing Turnstile secret refuses the form with 503`, async () => {
    delete cfEnv.TURNSTILE_SECRET_KEY;
    const { status, body } = await send();
    assert.equal(status, 503);
    assert.equal(body.error, 'Form verification is not configured');
    assert.equal(siteverifyCalls().length, 0);
    assertNothingStored();
  });

  test(`${name}: a token Cloudflare rejects is refused with 400`, async () => {
    siteverify = () => Response.json({ success: false, 'error-codes': ['invalid-input-response'] });
    const { status, body } = await send();
    assert.equal(status, 400);
    assert.equal(body.error, 'Invalid CAPTCHA');
    assertNothingStored();
  });

  test(`${name}: a token solved on another hostname is refused with 400`, async () => {
    siteverify = () => Response.json({ success: true, hostname: 'example.com' });
    const { status, body } = await send();
    assert.equal(status, 400);
    assert.equal(body.error, 'Invalid CAPTCHA');
    assertNothingStored();
  });

  test(`${name}: a missing token is refused without calling siteverify`, async () => {
    const { status } = await send({ cf_turnstile_token: undefined });
    assert.equal(status, 400);
    assert.equal(siteverifyCalls().length, 0);
    assertNothingStored();
  });

  test(`${name}: siteverify failing or answering garbage refuses the form`, async () => {
    for (const failure of [
      () => { throw new TypeError('fetch failed'); },
      () => new Response('<html>502 Bad Gateway</html>', { status: 502 }),
    ]) {
      siteverify = failure;
      const { status } = await send();
      assert.equal(status, 503);
    }
    assertNothingStored();
  });

  test(`${name}: the honeypot still answers success without verifying or storing`, async () => {
    const { status, body } = await send({ confirm_email: 'bot@example.com' });
    assert.equal(status, 200);
    assert.deepEqual(body, { success: true });
    assert.equal(siteverifyCalls().length, 0);
    assertNothingStored();
  });
}

test('under astro dev, a missing secret skips verification and the test-key hostname is accepted', async () => {
  const request = new Request(`${SITE}/api/intake`, { method: 'POST' });
  assert.equal(await verifyTurnstile({ request, token: 't', secret: undefined, dev: true }), null);
  assert.equal(siteverifyCalls().length, 0);

  // Cloudflare's test secrets always report example.com.
  siteverify = () => Response.json({ success: true, hostname: 'example.com' });
  const local = new Request('http://localhost:4321/api/intake', { method: 'POST' });
  assert.equal(await verifyTurnstile({ request: local, token: 't', secret: 'test-secret', dev: true }), null);
  assert.equal((await verifyTurnstile({ request: local, token: 't', secret: 'test-secret', dev: false }))?.status, 400);
});

test('INTAKE_TURNSTILE_OPTIONAL=true without TURNSTILE_SECRET_KEY skips Turnstile on intake', async () => {
  delete cfEnv.TURNSTILE_SECRET_KEY;
  cfEnv.INTAKE_TURNSTILE_OPTIONAL = 'true';

  const intakeRes = await postIntake({ cf_turnstile_token: '' });
  assert.equal(intakeRes.status, 200);
  assert.deepEqual(intakeRes.body, { success: true });
  assert.equal(siteverifyCalls().length, 0);
  assert.equal(count('intake_submissions'), 1);
});
