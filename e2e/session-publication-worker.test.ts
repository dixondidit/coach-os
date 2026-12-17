import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { requiresCloudflareAccess } from '../src/lib/accessPolicy';
import { isLibraryServiceIdentity } from '../src/lib/libraryServiceAuth';
import { parseSessionPublicationPayload } from '../src/lib/sessionPublication';
import { deliverSessionPublication, type PublicationTransport } from '../tools/coach-os/src/lib/sessionPublicationDelivery';
import { emptySessionDraft } from '../tools/coach-os/src/lib/sessionReview';
import { SessionStore } from '../tools/coach-os/src/lib/sessionStore';
import {
  getPublishedSessionRecaps,
  latestCoachNote,
  getSessionPublicationReceipt,
  sessionPublicationRead,
  publishSessionRecap,
  sessionPublicationAdminGet,
  sessionPublicationAdminPost,
  sessionPublicationClientGet,
  unreadSessionRecapCount,
} from '../src/lib/sessionPublicationRoute';
import { applySchemaOrMigrations, readMigrationOrInitial } from './support/d1-migrations.mjs';

const migrationsDir = fileURLToPath(new URL('../db/migrations', import.meta.url));
const migration = readMigrationOrInitial(migrationsDir, '0015_publish_session_recaps.sql');

function d1(sqlite: DatabaseSync): any {
  let batchTail = Promise.resolve();
  const wrap = (statement: ReturnType<DatabaseSync['prepare']>, values: SQLInputValue[] = []) => ({
    bind: (...next: SQLInputValue[]) => wrap(statement, next),
    first: async () => statement.get(...values) || null,
    all: async () => ({ results: statement.all(...values) }),
    run: async () => { const result = statement.run(...values); return { success: true, meta: { changes: Number(result.changes) } }; },
  });
  return {
    prepare: (sql: string) => wrap(sqlite.prepare(sql)),
    batch: (statements: Array<{ run: () => Promise<unknown> }>) => {
      const execute = async () => {
        sqlite.exec('BEGIN');
        try {
          const result = [];
          for (const statement of statements) result.push(await statement.run());
          sqlite.exec('COMMIT');
          return result;
        } catch (error) {
          sqlite.exec('ROLLBACK');
          throw error;
        }
      };
      const pending = batchTail.then(execute, execute);
      batchTail = pending.then(() => undefined, () => undefined);
      return pending;
    },
  };
}

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  applySchemaOrMigrations(sqlite, migrationsDir, ['0015_publish_session_recaps.sql', '0040_session_recaps_read_at.sql'], () => {
    sqlite.exec('CREATE TABLE clients (email TEXT PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT \'active\')');
    sqlite.exec('CREATE TABLE client_plans (email TEXT PRIMARY KEY, data TEXT NOT NULL)');
  });
  sqlite.exec(readMigrationOrInitial(migrationsDir, '0005_session_recap_reads.sql'));
  sqlite.prepare('INSERT INTO clients (email, name, status) VALUES (?, ?, ?)').run('client@example.com', 'Client', 'active');
  sqlite.prepare('INSERT INTO clients (email, name, status) VALUES (?, ?, ?)').run('other@example.com', 'Other', 'active');
  sqlite.prepare('INSERT INTO client_plans (email, data) VALUES (?, ?)').run('client@example.com', '{}');
  sqlite.prepare('INSERT INTO client_plans (email, data) VALUES (?, ?)').run('other@example.com', '{}');
  return { sqlite, db: d1(sqlite) };
}

const base = {
  publicationId: '11111111-1111-4111-8111-111111111111',
  sessionId: 'session:one',
  clientEmail: 'client@example.com',
  revision: 1,
  date: '2026-09-15',
  overview: 'We reviewed progress and set the next focus.',
  topics: ['Strength', 'Recovery'],
  recap: { takeaways: 'Keep the tempo controlled.', feedback: 'Energy felt good.', nextSteps: 'Train twice before we meet.' },
};

test('strict browser-safe payload parser rejects private and nested unknown fields', () => {
  assert.deepEqual(parseSessionPublicationPayload(base), base);
  assert.throws(() => parseSessionPublicationPayload({ ...base, privateNote: 'never publish' }));
  assert.throws(() => parseSessionPublicationPayload({ ...base, recap: { ...base.recap, transcript: 'private' } }));
  assert.throws(() => parseSessionPublicationPayload({ ...base, clientEmail: 'Client@Example.com' }));
  assert.throws(() => parseSessionPublicationPayload({ ...base, overview: 'x'.repeat(501) }));
  assert.throws(() => parseSessionPublicationPayload({ ...base, topics: ['x'.repeat(61)] }));
  assert.doesNotThrow(() => parseSessionPublicationPayload({ ...base, recap: { ...base.recap, feedback: '', nextSteps: '' } }));
  assert.throws(() => parseSessionPublicationPayload({ ...base, recap: { ...base.recap, takeaways: '' } }));
});

test('client and admin publication routes remain behind Access and service identity excludes clients', () => {
  assert.equal(requiresCloudflareAccess('/api/session-recaps'), true);
  assert.equal(requiresCloudflareAccess('/api/admin/session-recaps'), true);
  assert.equal(isLibraryServiceIdentity({ email: 'client@example.com', sub: 'client' }), false);
  assert.equal(isLibraryServiceIdentity({ sub: '', common_name: 'coach.access' }), true);
});

test('actual handlers enforce service identity, known clients, and locals-only client scope', async () => {
  const { db } = fixture();
  const post = (body: unknown) => new Request('https://example.com/api/admin/session-recaps', {
    method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' },
  });
  assert.equal((await sessionPublicationAdminPost({ db, identity: { email: 'client@example.com', sub: 'client' }, request: post(base) })).status, 401);
  assert.equal((await sessionPublicationAdminGet({ db, identity: { email: 'client@example.com', sub: 'client' }, url: new URL(`https://example.com/api/admin/session-recaps?email=${base.clientEmail}&id=${base.publicationId}`) })).status, 401);
  const service = { sub: '', common_name: 'coach.access' };
  assert.equal((await sessionPublicationAdminPost({ db, identity: service, request: post({ ...base, clientEmail: 'missing@example.com' }) })).status, 404);
  assert.equal((await sessionPublicationAdminPost({ db, identity: service, request: new Request('https://example.com', { method: 'POST', body: '{bad' }) })).status, 400);
  assert.equal((await sessionPublicationAdminPost({ db, identity: service, request: new Request('https://example.com', { method: 'POST', body: 'x'.repeat(512 * 1024 + 1) }) })).status, 413);
  assert.equal((await sessionPublicationAdminPost({ db, identity: service, request: post(base) })).status, 200);
  const receiptUrl = new URL(`https://example.com/api/admin/session-recaps?email=${base.clientEmail}&id=${base.publicationId}`);
  assert.equal((await sessionPublicationAdminGet({ db, identity: { sub: 'configured-service' }, serviceSub: 'configured-service', url: receiptUrl })).status, 200);

  // The client handler has no URL/query input: its only scope is verified locals.
  const forgedIdentity = { email: base.clientEmail, attackerEmail: 'other@example.com' };
  const clientResponse = await sessionPublicationClientGet({ db, identity: forgedIdentity });
  assert.equal(clientResponse.status, 200);
  const clientBody = await clientResponse.json() as { sessions: Array<{ sessionId: string }> };
  assert.deepEqual(clientBody.sessions.map((session) => session.sessionId), [base.sessionId]);
  assert.equal((await sessionPublicationClientGet({ db, identity: undefined })).status, 401);
});

test('a push fires once for a newly stored recap, not for a retry of it', async () => {
  const { db } = fixture();
  const published: string[] = [];
  const post = () => sessionPublicationAdminPost({
    db, identity: { sub: '', common_name: 'coach.access' }, onPublished: (email) => published.push(email),
    request: new Request('https://example.com/api/admin/session-recaps', { method: 'POST', body: JSON.stringify(base) }),
  });
  assert.equal((await post()).status, 200);
  assert.equal((await post()).status, 200);
  assert.deepEqual(published, [base.clientEmail]);
});

test('publication is immutable, replayable after newer revisions, and stale writes fail', async () => {
  const { db } = fixture();
  const first = await publishSessionRecap(db, base, 1000);
  assert.deepEqual(await publishSessionRecap(db, base, 2000), first);
  const revision2 = {
    ...base,
    publicationId: '22222222-2222-4222-8222-222222222222',
    revision: 2,
    overview: 'The updated, approved overview.',
  };
  const second = await publishSessionRecap(db, revision2, 3000);
  assert.equal(second.revision, 2);
  assert.deepEqual(await publishSessionRecap(db, base, 4000), first);
  await assert.rejects(() => publishSessionRecap(db, { ...base, revision: 1, overview: 'Changed old content' }), /different content/);
  await assert.rejects(() => publishSessionRecap(db, { ...base, publicationId: '33333333-3333-4333-8333-333333333333' }), /different publication identity/);
  await assert.rejects(() => publishSessionRecap(db, { ...base, publicationId: '44444444-4444-4444-8444-444444444444', revision: 1 }), /different publication identity/);
  assert.equal((await getSessionPublicationReceipt(db, base.clientEmail, base.publicationId))?.revision, 1);
  assert.equal((await getSessionPublicationReceipt(db, base.clientEmail, revision2.publicationId))?.revision, 2);
});

test('session ownership cannot cross clients and scoped receipt lookup does not leak', async () => {
  const { db } = fixture();
  await publishSessionRecap(db, base);
  await assert.rejects(() => publishSessionRecap(db, {
    ...base,
    publicationId: '22222222-2222-4222-8222-222222222222',
    clientEmail: 'other@example.com',
  }), /belongs to another client/);
  assert.equal(await getSessionPublicationReceipt(db, 'other@example.com', base.publicationId), null);
  assert.equal((await getSessionPublicationReceipt(db, base.clientEmail, base.publicationId))?.sessionId, base.sessionId);
});

test('client projection returns only latest revisions in date order without private scope fields', async () => {
  const { db } = fixture();
  await publishSessionRecap(db, base, 1000);
  await publishSessionRecap(db, {
    ...base,
    publicationId: '22222222-2222-4222-8222-222222222222',
    revision: 2,
    recap: { ...base.recap, nextSteps: 'Updated next step.' },
  }, 2000);
  assert.deepEqual(await latestCoachNote(db, base.clientEmail), { sessionId: base.sessionId, date: base.date, text: 'Updated next step.' });
  assert.equal(await latestCoachNote(db, 'other@example.com'), null);
  await publishSessionRecap(db, {
    ...base,
    publicationId: '33333333-3333-4333-8333-333333333333', sessionId: 'session:two', revision: 1, date: '2026-09-16', recap: { ...base.recap, nextSteps: '' },
  }, 3000);
  await publishSessionRecap(db, {
    ...base,
    publicationId: '44444444-4444-4444-8444-444444444444', sessionId: 'other:one', clientEmail: 'other@example.com',
  }, 4000);
  assert.equal(await latestCoachNote(db, base.clientEmail), null, 'no fallback to an outdated cue');
  const sessions = await getPublishedSessionRecaps(db, 'client@example.com');
  assert.deepEqual(sessions.map((session) => [session.sessionId, session.revision]), [['session:two', 1], ['session:one', 2]]);
  assert.equal(JSON.stringify(sessions).includes('clientEmail'), false);
  assert.equal(JSON.stringify(sessions).includes('other:one'), false);
  assert.equal(JSON.stringify(sessions).includes('private'), false);
});

test('concurrent identical attempts converge and batch rollback is atomic', async () => {
  const { db, sqlite } = fixture();
  const [left, right] = await Promise.all([publishSessionRecap(db, base, 1000), publishSessionRecap(db, base, 1000)]);
  assert.deepEqual(left, right);
  assert.equal((sqlite.prepare('SELECT COUNT(*) AS count FROM session_recap_publications').get() as { count: number }).count, 1);

  const failingDb = d1(sqlite);
  const originalBatch = failingDb.batch;
  failingDb.batch = async (statements: Array<{ run: () => Promise<unknown> }>) => originalBatch([
    statements[0],
    { run: async () => { throw new Error('simulated publication failure'); } },
  ]);
  await assert.rejects(() => publishSessionRecap(failingDb, {
    ...base,
    publicationId: '55555555-5555-4555-8555-555555555555', sessionId: 'session:atomic',
  }), /simulated publication failure/);
  assert.equal((sqlite.prepare("SELECT COUNT(*) AS count FROM session_recap_sessions WHERE session_id = 'session:atomic'").get() as { count: number }).count, 0);
});

test('approved local recap survives a lost response, reconciles, and republishes after private edits', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'session-publication-domain-'));
  const store = new SessionStore(dataDir);
  try {
    const { db } = fixture();
    const serviceIdentity = { sub: '', common_name: 'coach.access' };
    let loseNextPostResponse = true;
    const transport: PublicationTransport = async (payload, lookup) => {
      const response = lookup
        ? await sessionPublicationAdminGet({
            db,
            identity: serviceIdentity,
            url: new URL(`https://example.com/api/admin/session-recaps?email=${encodeURIComponent(payload.clientEmail)}&id=${encodeURIComponent(payload.publicationId)}`),
          })
        : await sessionPublicationAdminPost({
            db,
            identity: serviceIdentity,
            request: new Request('https://example.com/api/admin/session-recaps', {
              method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
            }),
          });
      if (!lookup && loseNextPostResponse) {
        loseNextPostResponse = false;
        assert.equal(response.status, 200);
        throw new Error('simulated lost response');
      }
      return response;
    };

    const draft = emptySessionDraft('2026-09-16', 'Private working title');
    draft.recap = {
      overview: 'We clarified the next training focus.', topics: ['Strength'],
      takeaways: 'Keep each repetition controlled.', feedback: '', nextSteps: '',
    };
    draft.notes.assessment = 'PRIVATE assessment before first publication';
    draft.dictation = { status: 'not_captured', note: 'PRIVATE coach note', reason: 'Typed privately' };
    let session = store.create(base.clientEmail, draft, 'integration_session');
    session = store.approve(session.clientEmail, session.id, session.revision, 'recap');

    const unknown = await deliverSessionPublication(store, session.clientEmail, session.id, session.revision, 'publish', transport);
    assert.equal(unknown.state, 'unknown');
    const firstPublicationId = unknown.publicationId;
    assert.ok(firstPublicationId);
    const reconciled = await deliverSessionPublication(store, session.clientEmail, session.id, session.revision, 'reconcile', transport);
    assert.equal(reconciled.state, 'published');
    assert.equal(reconciled.publicationId, firstPublicationId);

    draft.notes.assessment = 'PRIVATE assessment changed after publication';
    draft.dictation.note = 'PRIVATE revised coach note';
    session = store.save(session.clientEmail, session.id, session.revision, draft);
    session = store.approve(session.clientEmail, session.id, session.revision, 'recap');
    const republished = await deliverSessionPublication(store, session.clientEmail, session.id, session.revision, 'publish', transport);
    assert.equal(republished.state, 'published');
    assert.notEqual(republished.publicationId, firstPublicationId);

    const clientResponse = await sessionPublicationClientGet({ db, identity: { email: session.clientEmail } });
    const clientBody = await clientResponse.json() as { sessions: Array<Record<string, unknown>> };
    assert.equal(clientBody.sessions.length, 1);
    assert.equal(clientBody.sessions[0].publicationId, republished.publicationId);
    assert.equal(clientBody.sessions[0].revision, session.revision);
    assert.equal(clientBody.sessions[0].overview, draft.recap.overview);
    assert.equal(JSON.stringify(clientBody).includes('PRIVATE'), false);
    assert.equal(JSON.stringify(clientBody).includes('title'), false);
  } finally {
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('a delayed unpublished lower revision cannot replace the winner, including concurrent delivery', async () => {
  const { db } = fixture();
  const newer = { ...base, publicationId: '66666666-6666-4666-8666-666666666666', revision: 20, overview: 'Newest approved snapshot.' };
  await publishSessionRecap(db, newer);
  await assert.rejects(() => publishSessionRecap(db, base), /stale/);
  assert.equal(await getSessionPublicationReceipt(db, base.clientEmail, base.publicationId), null);
  const concurrent = fixture();
  await Promise.allSettled([publishSessionRecap(concurrent.db, newer), publishSessionRecap(concurrent.db, base)]);
  const [visible] = await getPublishedSessionRecaps(concurrent.db, base.clientEmail);
  assert.equal(visible.revision, 20);
  assert.equal(visible.overview, newer.overview);
});

test('reapplying the additive migration preserves published recaps and receipts', async () => {
  const { db, sqlite } = fixture();
  const first = await publishSessionRecap(db, base);
  sqlite.exec(migration);
  assert.deepEqual(await getSessionPublicationReceipt(db, base.clientEmail, base.publicationId), first);
  assert.equal((await getPublishedSessionRecaps(db, base.clientEmail)).length, 1);
});

test('recap reads belong to an active client and one displayed revision', async () => {
  const { db, sqlite } = fixture();
  const email = base.clientEmail;
  const url = new URL('https://example.com/api/session-recaps');
  function read(publicationId: string, who = email, impersonating = false, origin = url.origin) {
    const request = new Request(url, { method: 'POST', headers: { Origin: origin }, body: JSON.stringify({ publicationId }) });
    return sessionPublicationRead({ db, request, url, user: { email: who, impersonating } });
  }
  await publishSessionRecap(db, base, 1000);
  sqlite.prepare('UPDATE clients SET session_recaps_read_at = ? WHERE email = ?').run(1100, email);
  assert.equal(await unreadSessionRecapCount(db, email), 0);
  const revision = { ...base, publicationId: '77777777-7777-4777-8777-777777777777', revision: 2 };
  await publishSessionRecap(db, revision, 2000);
  await publishSessionRecap(db, { ...base, publicationId: '88888888-8888-4888-8888-888888888888', sessionId: 'session:two', date: '2026-09-22' }, 3000);
  assert.equal((await read(revision.publicationId, email, true)).status, 403);
  assert.equal((await read(revision.publicationId, email, false, 'https://other.example.com')).status, 403);
  await read(revision.publicationId, 'other@example.com');
  await read(base.publicationId);
  assert.equal(await unreadSessionRecapCount(db, email), 2);
  assert.equal((await read(revision.publicationId)).status, 200);
  await read(revision.publicationId);
  assert.equal(await unreadSessionRecapCount(db, email), 1);
  const sessions = await getPublishedSessionRecaps(db, email);
  assert.deepEqual(sessions.map(item => item.unread), [true, false]);
  await publishSessionRecap(db, { ...revision, publicationId: '99999999-9999-4999-8999-999999999999', revision: 3 }, 4000);
  assert.equal(await unreadSessionRecapCount(db, email), 2);
  sqlite.prepare("UPDATE clients SET status = 'archived' WHERE email = ?").run(email);
  assert.equal(await unreadSessionRecapCount(db, email), 0);
});

test('clients with a published plan and no registry row see their own linked workout and unread recap', async () => {
  const { db, sqlite } = fixture();
  const email = base.clientEmail;
  sqlite.prepare('DELETE FROM clients WHERE email = ?').run(email);
  sqlite.prepare('UPDATE client_plans SET data = ? WHERE email = ?').run(JSON.stringify({ trainingPlan: [{ date: base.date }] }), email);
  await publishSessionRecap(db, base, 1000);
  assert.equal(await unreadSessionRecapCount(db, email), 1);
  const response = await sessionPublicationClientGet({ db, identity: { email } });
  assert.equal(response.status, 200);
  const { sessions } = await response.json() as { sessions: { unread: boolean; hasWorkout: boolean }[] };
  assert.equal(sessions[0].unread, true);
  assert.equal(sessions[0].hasWorkout, true);
});
