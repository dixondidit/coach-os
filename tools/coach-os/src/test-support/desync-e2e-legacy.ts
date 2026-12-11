import { db } from '../db';
import { exercises } from '../db/schema';
import { eq } from 'drizzle-orm';

await db.update(exercises).set({ tags: '["LEGACY WRONG"]', modality: 'LEGACY WRONG', default_demo_url: 'https://example.invalid/legacy-wrong.jpg' }).where(eq(exercises.id, 9001));
