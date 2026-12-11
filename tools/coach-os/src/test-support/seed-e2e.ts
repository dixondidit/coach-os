import { readFileSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

const databasePath = process.env.COACH_OS_DB_PATH;
const fixturePath = process.env.E2E_EXERCISE_FIXTURE_PATH;

if (!databasePath || !path.resolve(databasePath).includes(`${path.sep}.e2e-state${path.sep}`)) {
  throw new Error('Refusing to seed Coach OS outside the disposable .e2e-state directory');
}

if (!fixturePath) {
  throw new Error('E2E_EXERCISE_FIXTURE_PATH is required');
}

interface ExerciseFixture {
  id: number;
  name: string;
  tags: string[];
  modality: string;
  primaryDemoUrl: string | null;
  isActive: boolean;
  usedInCoachOs: boolean;
}

const exerciseFixtures = JSON.parse(readFileSync(fixturePath, 'utf8')) as ExerciseFixture[];
const database = new Database(databasePath);

try {
  const insertExercise = database.prepare(`
    INSERT INTO exercises (id, name, tags, modality, default_demo_url, is_active)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  for (const exercise of exerciseFixtures) {
    insertExercise.run(
      exercise.id,
      exercise.name,
      JSON.stringify(exercise.tags),
      exercise.modality,
      exercise.primaryDemoUrl,
      exercise.isActive ? 1 : 0,
    );
  }

  const insertHistory = database.prepare(`
    INSERT INTO history (client_email, date, exercise_id, sets, reps)
    VALUES (?, ?, ?, ?, ?)
  `);

  for (const exercise of exerciseFixtures.filter((fixture) => fixture.usedInCoachOs)) {
    insertHistory.run('e2e-client@example.com', '2026-07-10', exercise.id, '3', '8');
  }
} finally {
  database.close();
}
