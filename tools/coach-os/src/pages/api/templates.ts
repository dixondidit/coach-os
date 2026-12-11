export const prerender = false;

import type { APIRoute } from 'astro';
import { db } from '../../db';
import { templates } from '../../db/schema';
import { eq } from 'drizzle-orm';

export const GET: APIRoute = async () => {
    try {
        const allTemplates = await db.select().from(templates);
        return new Response(JSON.stringify(allTemplates), { status: 200 });
    } catch (e: any) {
        return new Response(JSON.stringify({ error: e.message }), { status: 500 });
    }
};

export const POST: APIRoute = async ({ request }) => {
    try {
        const { name, data } = await request.json();
        
        if (!name || !data) {
            return new Response(JSON.stringify({ error: "Missing name or data" }), { status: 400 });
        }

        const inserted = await db.insert(templates).values({
            name,
            data: JSON.stringify(data)
        }).returning();

        return new Response(JSON.stringify(inserted[0]), { status: 200 });
    } catch (e: any) {
        return new Response(JSON.stringify({ error: e.message }), { status: 500 });
    }
};

export const DELETE: APIRoute = async ({ request }) => {
    try {
        const { id } = await request.json();
        await db.delete(templates).where(eq(templates.id, id));
        return new Response(JSON.stringify({ success: true }), { status: 200 });
    } catch (e: any) {
        return new Response(JSON.stringify({ error: e.message }), { status: 500 });
    }
};
