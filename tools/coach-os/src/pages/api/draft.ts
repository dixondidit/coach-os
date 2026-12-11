export const prerender = false;

import type { APIRoute } from 'astro';
import { db } from '../../db';
import { localDrafts } from '../../db/schema';
import { eq, sql } from 'drizzle-orm';
import { isWeekStartKey } from '../../lib/dateKeys';

export const GET: APIRoute = async ({ url }) => {
    const email = url.searchParams.get('email');
    if (!email) {
        return new Response(JSON.stringify({ error: 'Missing email' }), { status: 400 });
    }
    const draft = await db.select().from(localDrafts).where(eq(localDrafts.clientEmail, email)).get();
    return new Response(JSON.stringify(draft ?? null), { status: 200 });
};

// Draft-owned fields: weekStart, weekPlan and coachNotes. coachNotes keeps an
// explicit contract that the workspace loader honors: omitted or null stores
// NULL and inherits the published value on reload; a string, including an
// intentionally cleared '', is the draft value. The legacy video_upload_url
// column is no longer written or read (#340).
const optionalText = (value: unknown) => value === undefined || value === null || typeof value === 'string';

// Revision check (#372). `expectedSavedAt` is the saved_at of the draft the
// sender last loaded or saved, or null when it saw none. When a draft row exists
// with any other saved_at, someone else saved since (Build in another tab, or
// the Friday draft-workout job), so the save answers 409 and writes nothing. A
// row that is gone holds nothing to overwrite, so it never conflicts. Omitting
// the field saves unconditionally, as test seeding does. saved_at is whole
// seconds, so an update moves it at least one past the old value: two saves in
// the same second still get different revisions.
const optionalRevision = (value: unknown) => value === undefined || value === null || (Number.isSafeInteger(value) && (value as number) >= 0);

export const POST: APIRoute = async ({ request }) => {
    const body = await request.json();
    const { email, weekStart, weekPlan, coachNotes, expectedSavedAt } = body;
    if (!email || !weekStart || !weekPlan) {
        return new Response(JSON.stringify({ error: 'Missing required fields' }), { status: 400 });
    }
    // Build edits Monday-to-Sunday weeks; a shifted week would mislabel every day (#351).
    if (!isWeekStartKey(weekStart)) {
        return new Response(JSON.stringify({ error: 'weekStart must be a Monday written YYYY-MM-DD' }), { status: 400 });
    }
    if (!optionalText(coachNotes)) {
        return new Response(JSON.stringify({ error: 'coachNotes must be text' }), { status: 400 });
    }
    if (!optionalRevision(expectedSavedAt)) {
        return new Response(JSON.stringify({ error: 'expectedSavedAt must be a draft saved time or null' }), { status: 400 });
    }
    const checked = Object.hasOwn(body, 'expectedSavedAt');
    const outcome = db.transaction((transaction) => {
        const current = transaction.select({ savedAt: localDrafts.savedAt }).from(localDrafts).where(eq(localDrafts.clientEmail, email)).get();
        if (checked && current && (current.savedAt ?? null) !== (expectedSavedAt ?? null)) {
            return { conflict: true as const, savedAt: current.savedAt ?? null };
        }
        const saved = transaction.insert(localDrafts).values({
            clientEmail: email,
            weekStart,
            weekPlan: JSON.stringify(weekPlan),
            coachNotes: coachNotes ?? null,
        }).onConflictDoUpdate({
            target: localDrafts.clientEmail,
            set: {
                weekStart,
                weekPlan: JSON.stringify(weekPlan),
                coachNotes: coachNotes ?? null,
                savedAt: sql`max(unixepoch(), coalesce(${localDrafts.savedAt}, 0) + 1)`,
            }
        }).returning({ savedAt: localDrafts.savedAt }).get();
        return { conflict: false as const, savedAt: saved?.savedAt ?? null };
    });
    if (outcome.conflict) {
        return new Response(JSON.stringify({
            error: 'This draft changed since it was loaded; reload to see it before saving.',
            conflict: true,
            savedAt: outcome.savedAt,
        }), { status: 409 });
    }
    return new Response(JSON.stringify({ success: true, savedAt: outcome.savedAt }), { status: 200 });
};

export const DELETE: APIRoute = async ({ request }) => {
    const { email } = await request.json();
    if (!email) {
        return new Response(JSON.stringify({ error: 'Missing email' }), { status: 400 });
    }
    await db.delete(localDrafts).where(eq(localDrafts.clientEmail, email));
    return new Response(JSON.stringify({ success: true }), { status: 200 });
};
