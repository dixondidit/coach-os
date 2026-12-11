import { eq, sql } from 'drizzle-orm';
import { db } from '../db';
import { exerciseAliases, exerciseIdentities, exercises } from '../db/schema';

export async function resolvePrescriptionExerciseId(prescription: { exerciseStableId?: unknown; name?: unknown }) {
  if (typeof prescription.exerciseStableId === 'string' && prescription.exerciseStableId) {
    const identity = await db.select({ exerciseId: exerciseIdentities.exerciseId }).from(exerciseIdentities).where(eq(exerciseIdentities.stableId, prescription.exerciseStableId)).get();
    if (identity) return identity.exerciseId;
    return null;
  }
  if (typeof prescription.name !== 'string' || !prescription.name.trim()) return null;
  const canonical = await db.select({ exerciseId: exercises.id }).from(exercises).where(sql`lower(${exercises.name}) = lower(${prescription.name.trim()})`).get();
  if (canonical) return canonical.exerciseId;
  const alias = await db.select({ exerciseId: exerciseAliases.exerciseId }).from(exerciseAliases).where(sql`lower(${exerciseAliases.alias}) = lower(${prescription.name.trim()})`).get();
  return alias?.exerciseId ?? null;
}
