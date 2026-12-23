import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { emptySessionDraft } from '../../tools/coach-os/src/lib/sessionReview.ts';
import { SessionStore } from '../../tools/coach-os/src/lib/sessionStore.ts';

export const email = 'workspace@example.test';
export const today = new Date().toISOString().slice(0, 10);
const daysAgo = n => new Date(Date.parse(today) - n * 86400000).toISOString().slice(0, 10);
const names = ['Goblet Squat', 'Cable Row', 'Bench Press', 'Reverse Lunge', 'Calf Raise', 'Shoulder Press'];
const tag = { stableId: 'tag:strength', type: 'tag', name: 'Strength', governanceStatus: 'active' };
const exercises = Array.from({ length: 560 }, (_, i) => ({
  stableId: `exercise:${i + 1}`, sourceId: i + 1, canonicalName: names[i] ?? `Exercise variation ${i}`,
  isActive: true, tags: [tag], modalities: [], aliases: [`Variation ${i}`], guides: [],
  primaryDemo: null, media: [], historicalPrescriptionCount: 0, directAssignmentCount: 0, malformedLegacyFields: [],
}));
const library = { version: 'fixture', exercises, vocabulary: [tag], resolutions: [], unresolvedPrescriptions: [] };
const conversations = Array.from({ length: 25 }, (_, i) => ({
  id: `thread-${i}`, title: `Training feedback ${i}`, excerpt: 'Finished the last round today.',
  updated_at: Date.parse(daysAgo(i)) / 1000, unread: i === 0 ? 1 : 0,
}));

function history(db, sessions, address, name) {
  db.prepare("INSERT INTO clients (email,name,status) VALUES (?,?,'active')").run(address, name);
  const prescribe = db.prepare("INSERT INTO history (client_email,date,exercise_id,sets,reps,load) VALUES (?,?,?,'3','8','25#')");
  const tick = db.prepare('INSERT INTO workout_checks (client_email,workout_date,occurrence_key,round,checked,exercise_name,changed_at) VALUES (?,?,?,?,1,?,?)');
  const log = db.prepare('INSERT INTO logged_sets (client_email,workout_date,occurrence_key,round,weight_lb,reps,exercise_stable_id,exercise_name,changed_at) VALUES (?,?,?,?,?,8,?,?,?)');
  const trainingPlan = [], loggedSets = [];
  for (let week = 51; week >= 0; week--) {
    const draft = emptySessionDraft(daysAgo(week * 7), `${name} review ${week}`);
    draft.notes.plan = 'Repeat the circuit and review the last set next week.';
    draft.segments = Array.from({ length: 300 }, (_, i) => ({
      id: `segment-${i}`, start: 10 * i, end: 10 * i + 9, speaker: i % 2 ? 'Coach' : 'Client',
      text: 'That was the last round. Take a short break before the next exercise.', reviewed: true,
    }));
    sessions.create(address, draft);
    for (const offset of [4, 2, 0]) {
      const date = daysAgo(week * 7 + offset);
      const children = names.map((exerciseName, i) => {
        const occurrence = `set-${date}-${i}`;
        const exerciseStableId = exercises[i].stableId;
        prescribe.run(address, date, i + 1);
        const weightLb = 25 + 5 * Math.floor((51 - week) / 8);
        for (const round of [1, 2, 3]) {
          const changed = date + 'T09:00:00Z';
          tick.run(address, date, occurrence, round, exerciseName, changed);
          log.run(address, date, occurrence, round, weightLb, exerciseStableId, exerciseName, changed);
          loggedSets.push({ date, occurrence, round, weightLb, reps: 8, exerciseStableId, exerciseName, side: '' });
        }
        return { kind: 'prescription', name: exerciseName, exerciseStableId, occurrenceId: occurrence,
          perRound: [{ reps: '8', load: '25#', rpe: '' }], uniform: true, notes: 'Control the lowering phase.' };
      });
      trainingPlan.push({ date, title: `${name} strength ${date}`, nodes: [{ kind: 'group', rounds: 3, title: 'Main Work', children }] });
    }
  }
  const data = JSON.stringify({ email: address, name, trainingPlan });
  db.prepare('INSERT INTO published_client_plans (email,data) VALUES (?,?)').run(address, data);
  return { data, trainingPlan, loggedSets };
}

// Use the Studio schema and real session storage. Only the Worker side of each proxy is synthetic.
export function seed(dbPath, sessionDir) {
  const db = new DatabaseSync(dbPath);
  const sessions = new SessionStore(sessionDir);
  try {
    db.exec(readFileSync(new URL('../../tools/coach-os/src/db/current-schema.sql', import.meta.url), 'utf8'));
    db.exec('BEGIN');
    for (const exercise of exercises) {
      db.prepare('INSERT INTO exercises (id,name) VALUES (?,?)').run(exercise.sourceId, exercise.canonicalName);
      db.prepare('INSERT INTO exercise_identities (exercise_id,stable_id) VALUES (?,?)').run(exercise.sourceId, exercise.stableId);
    }
    db.prepare('INSERT INTO library_baselines (version,snapshot_json,pulled_at) VALUES (?,?,1)').run(library.version, JSON.stringify(library));
    const { data, trainingPlan, loggedSets } = history(db, sessions, email, 'Sample');
    history(db, sessions, 'other@example.test', 'Other');
    db.exec('COMMIT');
    // The inbox needs dates and titles. Older callers also fetch every exercise
    // and the three recorded set choices per exercise with every list request.
    const dates = trainingPlan.map(({ date, title }) => ({ date, title }));
    const workouts = dates.map((day, i) => ({
      ...day, exercises: trainingPlan[i].nodes[0].children.map(({ occurrenceId, name }) => ({ occurrenceId, name })),
    }));
    const videoWorkouts = workouts.map(day => ({
      ...day, exercises: day.exercises.map((exercise, i) => ({
        ...exercise, exerciseStableId: exercises[i].stableId,
        sets: [1, 2, 3].map(round => ({ round, side: '', planned: '25 × 8', done: '25 × 8', ticked: true })),
      })),
    }));
    return ({ pathname, searchParams: params }) => {
      if (pathname === '/api/admin/library/snapshot') return library;
      assert.equal(params.get('email'), email);
      if (pathname === '/api/admin/client-plan') return { data };
      if (pathname === '/api/admin/communication') {
        const choices = params.get('view') === 'inbox' ? { workouts: dates } : { workouts, videoWorkouts };
        return { conversations, hasMore: false, ...choices };
      }
      if (pathname === '/api/admin/appointments') return { appointments: [], now: Date.now() };
      if (pathname === '/api/admin/client-dashboard') {
        if (params.get('resource') === 'activity') return { latestVisitAt: null, visits: [], unread: 1 };
        if (params.get('resource') === 'week-ledger') {
          const inWeek = ({ date }) => date >= params.get('from') && date <= params.get('to');
          return { plan: trainingPlan.filter(inWeek), loggedSets: loggedSets.filter(inWeek), checks: {},
            runs: [], videos: [], roundsWrittenOut: false };
        }
      }
      throw new Error(`Unexpected Worker request: ${pathname}`);
    };
  } finally {
    sessions.close();
    db.close();
  }
}
