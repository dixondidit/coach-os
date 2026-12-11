import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { clientCurrentExerciseMediaVisibilitySql, clientDeliverableImage, clientPlanMediaVisibilitySql, type ClientImageAssetFacts } from '../src/lib/clientMediaDelivery';
import { publishedDay } from './support/published-plan';

const adopted: ClientImageAssetFacts = {
  provider: 'cloudflare-images',
  mediaType: 'animation',
  managementStatus: 'managed',
  accessPolicy: 'private',
  providerStatus: 'ready',
  requireSignedURLs: true,
  deliveryUrl: 'https://imagedelivery.net/account-hash/144c9fde-4c35-4564-6898-e281de275101/public',
};

test('an adopted, signable image is deliverable', () => {
  assert.equal(clientDeliverableImage(adopted)?.deliveryUrl, adopted.deliveryUrl);
});

test('Cloudflare calling a rotated image a draft does not withhold it from the client', () => {
  // The 221 assets whose ids rotated during the #86 campaign come back
  // `draft: true` from Cloudflare and so carry provider_status 'error', while
  // serving perfectly over a signed URL. Delivery is the ground truth.
  assert.ok(clientDeliverableImage({ ...adopted, providerStatus: 'error' }));
  assert.ok(clientDeliverableImage({ ...adopted, providerStatus: null }));
  assert.ok(clientDeliverableImage({ ...adopted, providerStatus: 'draft' }));
});

test('an image the provider is not signing is still withheld', () => {
  // requireSignedURLs and a deliveryUrl are what prove the image exists at the
  // provider, so they replace `ready` rather than joining it.
  assert.equal(clientDeliverableImage({ ...adopted, requireSignedURLs: false }), null);
  assert.equal(clientDeliverableImage({ ...adopted, deliveryUrl: null }), null);
  assert.equal(clientDeliverableImage({ ...adopted, deliveryUrl: '' }), null);
});

test('a public or unmanaged asset is not delivered as signed media', () => {
  assert.equal(clientDeliverableImage({ ...adopted, accessPolicy: 'public' }), null);
  assert.equal(clientDeliverableImage({ ...adopted, managementStatus: 'discovered' }), null);
});

test('only Cloudflare Images stills travel this path', () => {
  assert.equal(clientDeliverableImage({ ...adopted, provider: 'cloudflare-stream' }), null);
  assert.equal(clientDeliverableImage({ ...adopted, mediaType: 'video' }), null);
});

test('an image asset is deliverable as well as an animation', () => {
  assert.ok(clientDeliverableImage({ ...adopted, mediaType: 'image' }));
});

test('a missing asset is not deliverable', () => {
  assert.equal(clientDeliverableImage(null), null);
});

// --- Which Media Assets a published plan authorizes (#141 §9.1) -------------
//
// This is the check behind every signed link a client requests, and getting it
// wrong is silent: it would 403 every request while every admin surface stayed
// green. The query ran on two fixed `json_each` levels — `$.sections` then
// `$.exercises` — which cannot reach a prescription now that a session is a
// recursive tree. So the shape it is run against is the point of these tests.

const snapshot = (mediaAssetStableId: string, thumbnail: string | null = null) => ({
  exerciseMediaStableId: `exercise-media:${mediaAssetStableId}`,
  mediaAssetStableId,
  mediaType: 'image',
  isPrimary: true,
  displayOrder: 0,
  caption: null,
  accessibilityDescription: null,
  thumbnail: thumbnail ? { mediaAssetStableId: thumbnail, timeSeconds: null } : null,
});

function planDatabase(trainingPlan: unknown[]) {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE client_plans (email TEXT PRIMARY KEY, data TEXT NOT NULL)');
  db.prepare('INSERT INTO client_plans (email, data) VALUES (?, ?)')
    .run('client@example.com', JSON.stringify({ name: 'Client', trainingPlan }));
  return db;
}

const visible = (db: DatabaseSync, stableId: string): boolean =>
  db.prepare(clientPlanMediaVisibilitySql).all('client@example.com', stableId).length > 0;

test('a Media Asset is visible however deeply the tree buries the Prescription carrying it', () => {
  // A superset nested inside a circuit: three levels of group above the
  // prescription, which no fixed-depth walk can reach.
  const db = planDatabase([{
    date: '2026-08-10',
    title: 'Push Day',
    nodes: [{
      kind: 'group', rounds: 1, title: 'Main Set',
      children: [{
        kind: 'group', rounds: 3,
        children: [{
          kind: 'group', rounds: 2,
          children: [{
            kind: 'prescription', name: 'Bench Press', perRound: [{ reps: '10', load: '', rpe: '' }], uniform: true, notes: '',
            exerciseMedia: [snapshot('media-asset:nested')],
          }],
        }],
      }],
    }],
  }]);

  assert.equal(visible(db, 'media-asset:nested'), true);
  assert.equal(visible(db, 'media-asset:never-published'), false);
});

test('a Thumbnail Selection authorizes its own Media Asset, one level below the media entry', () => {
  const db = planDatabase([publishedDay({
    sections: [{ title: 'Main', exercises: [{ name: 'Row', sets: '3', reps: '8', exerciseMedia: [snapshot('media-asset:video', 'media-asset:poster')] }] }],
  })]);

  assert.equal(visible(db, 'media-asset:video'), true);
  assert.equal(visible(db, 'media-asset:poster'), true, 'the key name is identical at both depths, so one pass finds both');
});

test('another client s plan authorizes nothing for this one', () => {
  const db = planDatabase([]);
  db.prepare('INSERT INTO client_plans (email, data) VALUES (?, ?)').run('someone-else@example.com', JSON.stringify({
    trainingPlan: [publishedDay({ sections: [{ title: 'Main', exercises: [{ name: 'Row', sets: '3', reps: '8', exerciseMedia: [snapshot('media-asset:theirs')] }] }] })],
  }));

  assert.equal(visible(db, 'media-asset:theirs'), false);
});

function currentMediaDatabase(trainingPlan: unknown[]) {
  const db = planDatabase(trainingPlan);
  db.exec(`
    CREATE TABLE exercises (id INTEGER PRIMARY KEY, name TEXT, is_active INTEGER NOT NULL);
    CREATE TABLE exercise_identities (exercise_id INTEGER, stable_id TEXT);
    CREATE TABLE exercise_media (id INTEGER PRIMARY KEY, exercise_id INTEGER);
    CREATE TABLE exercise_media_details (exercise_media_id INTEGER, media_asset_id INTEGER, thumbnail_media_asset_id INTEGER);
    CREATE TABLE media_assets (id INTEGER PRIMARY KEY, stable_id TEXT, management_status TEXT, access_policy TEXT, lifecycle_status TEXT);
    INSERT INTO exercises VALUES (1, 'Squat', 1);
    INSERT INTO exercise_identities VALUES (1, 'exercise:squat');
    INSERT INTO exercise_media VALUES (10, 1);
    INSERT INTO media_assets VALUES (20, 'media-asset:current', 'managed', 'private', 'active');
    INSERT INTO media_assets VALUES (21, 'media-asset:poster', 'managed', 'private', 'active');
    INSERT INTO exercise_media_details VALUES (10, 20, 21);
  `);
  return db;
}

const currentVisible = (db: DatabaseSync, stableId: string): boolean =>
  db.prepare(clientCurrentExerciseMediaVisibilitySql).all('client@example.com', stableId, stableId).length > 0;

test('a current private managed demo and poster are authorized by exact Exercise identity', () => {
  const db = currentMediaDatabase([publishedDay({ sections: [{ title: 'Main', exercises: [{
    name: 'Squat', sets: '3', reps: '8', exerciseStableId: 'exercise:squat', exerciseMedia: [snapshot('media-asset:old')],
  }] }] })]);
  assert.equal(currentVisible(db, 'media-asset:current'), true);
  assert.equal(currentVisible(db, 'media-asset:poster'), true);
  assert.equal(currentVisible(db, 'media-asset:unrelated'), false);
});

test('an Exercise-like stable id outside a Prescription grants no current-media access', () => {
  const db = currentMediaDatabase([{ date: '2026-08-10', title: 'Bad shape', nodes: [{
    kind: 'group', rounds: 1, exerciseStableId: 'exercise:squat', children: [],
  }] }]);
  assert.equal(currentVisible(db, 'media-asset:current'), false);
});

test('archived Exercises and retired, public, or unmanaged assets grant no current-media access', () => {
  const db = currentMediaDatabase([publishedDay({ sections: [{ title: 'Main', exercises: [{
    name: 'Squat', sets: '3', reps: '8', exerciseStableId: 'exercise:squat',
  }] }] })]);
  db.prepare('UPDATE exercises SET is_active = 0').run();
  assert.equal(currentVisible(db, 'media-asset:current'), false);
  db.prepare('UPDATE exercises SET is_active = 1').run();
  for (const [column, value] of [['lifecycle_status', 'retired'], ['access_policy', 'public'], ['management_status', 'discovered']] as const) {
    db.prepare(`UPDATE media_assets SET ${column} = ? WHERE stable_id = ?`).run(value, 'media-asset:current');
    assert.equal(currentVisible(db, 'media-asset:current'), false);
    db.prepare(`UPDATE media_assets SET ${column} = ? WHERE stable_id = ?`).run(column === 'lifecycle_status' ? 'active' : column === 'access_policy' ? 'private' : 'managed', 'media-asset:current');
  }
});
