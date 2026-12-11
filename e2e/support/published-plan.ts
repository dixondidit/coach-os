import { sessionToDay } from '../../tools/coach-os/src/lib/programGroups';
import { prescriptionLeaves, type Prescription, type ProgramDay } from '../../src/lib/programGroups';

/**
 * Fixture helpers for the published plan shape (#141 §1).
 *
 * A session is a `ProgramDay` — a tree of Groups and Prescriptions. Writing
 * that out by hand in every spec would bury what each one is actually about,
 * so fixtures stay in the readable flat form and land as a tree through the
 * migration's own converter: a titled section-group holding one group-of-one
 * per exercise, its round count taken from `sets`.
 */

type FixtureExercise = { name: string; sets?: string | number; reps?: string | number } & Record<string, unknown>;
type FixtureSection = { title?: string; notes?: string; exercises: FixtureExercise[] };

export function publishedDay(session: { date?: string; title?: string; sections: FixtureSection[] }): ProgramDay {
  return sessionToDay({
    date: session.date ?? '2026-07-14',
    title: session.title ?? 'Session',
    sections: session.sections.map((section) => ({
      ...section,
      exercises: section.exercises.map((exercise) => ({ ...exercise, sets: String(exercise.sets ?? '1'), reps: String(exercise.reps ?? '') })),
    })),
  });
}

/** Every prescription a stored plan holds, in order — the assertion side. */
export function prescriptionsIn(trainingPlan: ProgramDay[]): Prescription[] {
  return (trainingPlan ?? []).flatMap((day) => prescriptionLeaves(day).map((leaf) => leaf.prescription));
}

/** The prescription a spec is about, found by exercise name. */
export function prescriptionNamed(trainingPlan: ProgramDay[], name: string): Prescription | undefined {
  return prescriptionsIn(trainingPlan).find((prescription) => prescription.name === name);
}
