export const prerender = false;

import type { APIRoute } from 'astro';
import { db } from '../../db';
import { clientExercises } from '../../db/schema';
import { eq, and } from 'drizzle-orm';
import {
    parseNonEmptyText,
    parsePositiveId,
} from '../../lib/legacyClientSync';
import { productionD1 } from '../../lib/productionD1';

const badRequest = (error: string) => new Response(JSON.stringify({ error }), { status: 400 });

/** Validates the request once; the typed result feeds both the local write and the remote statement. */
async function parseAssignment(request: Request): Promise<
    { error: Response; email?: undefined; exerciseId?: undefined } | { error?: undefined; email: string; exerciseId: number }
> {
    const body = await request.json();
    const email = parseNonEmptyText(body?.email);
    if (!email || body?.exerciseId === undefined || body?.exerciseId === null || body?.exerciseId === '') {
        return { error: badRequest('Missing data') };
    }
    const exerciseId = parsePositiveId(body.exerciseId);
    if (exerciseId === null) return { error: badRequest('Invalid exerciseId') };
    return { email, exerciseId };
}

// GET: Fetch all manually assigned exercises for a client
export const GET: APIRoute = async ({ url }) => {
    const email = url.searchParams.get('email');
    if (!email) return new Response(JSON.stringify({ error: 'Missing email' }), { status: 400 });

    try {
        const results = await db.select()
            .from(clientExercises)
            .where(eq(clientExercises.clientEmail, email));
        
        return new Response(JSON.stringify(results), { status: 200 });
    } catch (e: any) {
        return new Response(JSON.stringify({ error: e.message }), { status: 500 });
    }
};

// POST: Assign an exercise to a client and sync to Production D1
export const POST: APIRoute = async ({ request }) => {
    try {
        const parsed = await parseAssignment(request);
        if (parsed.error) return parsed.error;
        const { email, exerciseId } = parsed;

        // 1. Sync to Production D1 first, so a failure leaves both unchanged
        await productionD1.execute([{
            sql: 'INSERT OR IGNORE INTO client_exercises (client_email, exercise_id, assigned_at) VALUES (?, ?, unixepoch())',
            params: [email, exerciseId],
        }]);

        // 2. Update Local SQLite
        await db.insert(clientExercises).values({
            clientEmail: email,
            exerciseId
        }).onConflictDoNothing();

        return new Response(JSON.stringify({ success: true }), { status: 200 });
    } catch (e: any) {
        console.error(e);
        return new Response(JSON.stringify({ error: e.message }), { status: 500 });
    }
};

// DELETE: Remove an exercise from client library and sync to Production D1
export const DELETE: APIRoute = async ({ request }) => {
    try {
        const parsed = await parseAssignment(request);
        if (parsed.error) return parsed.error;
        const { email, exerciseId } = parsed;

        // 1. Sync to Production D1 first, so a failure leaves both unchanged
        await productionD1.execute([{
            sql: 'DELETE FROM client_exercises WHERE client_email = ? AND exercise_id = ?',
            params: [email, exerciseId],
        }]);

        // 2. Update Local SQLite
        await db.delete(clientExercises)
            .where(and(
                eq(clientExercises.clientEmail, email),
                eq(clientExercises.exerciseId, exerciseId)
            ));

        return new Response(JSON.stringify({ success: true }), { status: 200 });
    } catch (e: any) {
        console.error(e);
        return new Response(JSON.stringify({ error: e.message }), { status: 500 });
    }
};
