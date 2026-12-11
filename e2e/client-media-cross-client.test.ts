import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { D1Database } from '@cloudflare/workers-types';
import {
  ClientMediaNotFound, signClientVisibleImage, signClientVisibleStream, signClientVisibleStreamThumbnail,
} from '../src/lib/clientMediaDelivery';
import type { CloudflareStreamManagementAdapter } from '../src/lib/cloudflareStreamManagement';
import { publishedDay } from './support/published-plan';

// Cross-client denial behind /api/media/delivery, /playback and /thumbnail
// (#379). Each test sets up only one of the three ways a client may see an
// asset, so a missing per-client predicate in that branch shows up here.

const ANNA = 'anna@example.com';
const BEN = 'ben@example.com';

function schemaDatabase() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync('db/schema.sql', 'utf8'));
  for (const file of readdirSync('db/migrations').sort()) db.exec(readFileSync(`db/migrations/${file}`, 'utf8'));
  return db;
}

function d1(sqlite: DatabaseSync): D1Database {
  const plain = (row: unknown) => (row ? { ...(row as Record<string, unknown>) } : null);
  const wrap = (statement: ReturnType<DatabaseSync['prepare']>, values: SQLInputValue[] = []) => ({
    bind: (...next: SQLInputValue[]) => wrap(statement, next),
    first: async () => plain(statement.get(...values)),
  });
  return { prepare: (sql: string) => wrap(sqlite.prepare(sql)) } as unknown as D1Database;
}

const adapter = {
  signPlayback: async (input: { providerAssetId: string }) => ({ iframeUrl: `https://stream.example.test/${input.providerAssetId}/iframe`, expiresAt: 1 }),
  signThumbnail: async (input: { providerAssetId: string }) => ({ url: `https://stream.example.test/${input.providerAssetId}/thumbnail.jpg`, expiresAt: 1 }),
} as unknown as CloudflareStreamManagementAdapter;

/** Each client's demo set: a video with a poster image, and a GIF. */
function assets(sqlite: DatabaseSync, owner: string) {
  const insert = sqlite.prepare(`
    INSERT INTO media_assets (stable_id, provider, provider_asset_id, media_type, management_status, title, duration_seconds, provider_status, provider_metadata_json)
    VALUES (?, ?, ?, ?, 'managed', ?, ?, ?, ?)
  `);
  const image = (name: string, mediaType: string) => {
    const id = `${owner}-${name}`;
    return Number(insert.run(`media-asset:${id}`, 'cloudflare-images', id, mediaType, id, null, 'ready',
      JSON.stringify({ requireSignedURLs: true, deliveryUrl: `https://imagedelivery.net/hash/${id}/public` })).lastInsertRowid);
  };
  const video = Number(insert.run(`media-asset:${owner}-video`, 'cloudflare-stream', `${owner}-video`, 'video', `${owner} video`, 30, 'ready',
    JSON.stringify({ requireSignedURLs: true, previewUrl: `https://customer.example.test/${owner}-video/watch` })).lastInsertRowid);
  return { video, poster: image('poster', 'image'), gif: image('gif', 'animation') };
}

/** An active Exercise whose current media is the owner's video (with poster) and GIF. */
function exercise(sqlite: DatabaseSync, owner: string, ids: ReturnType<typeof assets>) {
  const exerciseId = Number(sqlite.prepare('INSERT INTO exercises (name, is_active) VALUES (?, 1)').run(`${owner} exercise`).lastInsertRowid);
  sqlite.prepare('INSERT INTO exercise_identities (exercise_id, stable_id) VALUES (?, ?)').run(exerciseId, `exercise:${owner}`);
  const media = (name: string, mediaType: string, mediaAssetId: number, thumbnailId: number | null) => {
    // Managed Exercise Media must point at its asset's stable identity (migration 0011's triggers).
    const mediaId = Number(sqlite.prepare('INSERT INTO exercise_media (exercise_id, url, media_type) VALUES (?, ?, ?)')
      .run(exerciseId, `urn:media-asset:${owner}-${name}`, mediaType).lastInsertRowid);
    // A trigger already made the details row.
    sqlite.prepare('UPDATE exercise_media_details SET media_asset_id = ?, thumbnail_media_asset_id = ? WHERE exercise_media_id = ?')
      .run(mediaAssetId, thumbnailId, mediaId);
  };
  media('video', 'video', ids.video, ids.poster);
  media('gif', 'animation', ids.gif, null);
  return exerciseId;
}

function plan(sqlite: DatabaseSync, email: string, exercise: Record<string, unknown>) {
  sqlite.prepare('INSERT INTO client_plans (email, data) VALUES (?, ?)').run(email, JSON.stringify({
    trainingPlan: [publishedDay({ sections: [{ title: 'Main', exercises: [{ name: 'Move', sets: '3', reps: '8', ...exercise }] }] })],
  }));
}

const snapshot = (owner: string) => [
  { exerciseMediaStableId: `exercise-media:${owner}-video`, mediaAssetStableId: `media-asset:${owner}-video`, mediaType: 'video', isPrimary: true, displayOrder: 0,
    thumbnail: { mediaAssetStableId: `media-asset:${owner}-poster`, timeSeconds: 2 } },
  { exerciseMediaStableId: `exercise-media:${owner}-gif`, mediaAssetStableId: `media-asset:${owner}-gif`, mediaType: 'animation', isPrimary: false, displayOrder: 1, thumbnail: null },
];

const BRANCHES: Record<string, (sqlite: DatabaseSync) => void> = {
  'a published plan reference': (sqlite) => {
    for (const [email, owner] of [[ANNA, 'anna'], [BEN, 'ben']]) {
      assets(sqlite, owner);
      plan(sqlite, email, { exerciseMedia: snapshot(owner) });
    }
  },
  'the current media of an Exercise in the plan': (sqlite) => {
    for (const [email, owner] of [[ANNA, 'anna'], [BEN, 'ben']]) {
      exercise(sqlite, owner, assets(sqlite, owner));
      plan(sqlite, email, { exerciseStableId: `exercise:${owner}` });
    }
  },
  'a client_exercises assignment': (sqlite) => {
    for (const [email, owner] of [[ANNA, 'anna'], [BEN, 'ben']]) {
      const exerciseId = exercise(sqlite, owner, assets(sqlite, owner));
      sqlite.prepare('INSERT INTO client_exercises (client_email, exercise_id) VALUES (?, ?)').run(email, exerciseId);
    }
  },
};

const sign = (db: D1Database, clientEmail: string, owner: string) => ({
  gif: () => signClientVisibleImage({ db, clientEmail, mediaAssetStableId: `media-asset:${owner}-gif`, signingKey: 'test-signing-key', now: 1_000 }),
  poster: () => signClientVisibleImage({ db, clientEmail, mediaAssetStableId: `media-asset:${owner}-poster`, signingKey: 'test-signing-key', now: 1_000 }),
  playback: () => signClientVisibleStream({ db, clientEmail, mediaAssetStableId: `media-asset:${owner}-video`, adapter, now: 1_000 }),
  thumbnail: () => signClientVisibleStreamThumbnail({ db, clientEmail, mediaAssetStableId: `media-asset:${owner}-video`, adapter, timeSeconds: 2, now: 1_000 }),
});

for (const [branch, seed] of Object.entries(BRANCHES)) {
  test(`${branch} signs the client's own media and never another client's`, async () => {
    const sqlite = schemaDatabase();
    try {
      seed(sqlite);
      const db = d1(sqlite);
      for (const [name, call] of Object.entries(sign(db, ANNA, 'anna'))) {
        assert.ok(await call(), `Anna is signed her own ${name}`);
      }
      for (const [name, call] of Object.entries(sign(db, BEN, 'ben'))) {
        assert.ok(await call(), `Ben is signed his own ${name}`);
      }
      for (const [name, call] of Object.entries(sign(db, BEN, 'anna'))) {
        await assert.rejects(call(), ClientMediaNotFound, `Ben is refused Anna's ${name}`);
      }
      for (const [name, call] of Object.entries(sign(db, ANNA, 'ben'))) {
        await assert.rejects(call(), ClientMediaNotFound, `Anna is refused Ben's ${name}`);
      }
    } finally {
      sqlite.close();
    }
  });
}
