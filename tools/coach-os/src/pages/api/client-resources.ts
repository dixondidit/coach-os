export const prerender = false;

import { randomUUID } from 'node:crypto';
import type { APIRoute } from 'astro';
import { db } from '../../db';
import { clientResources } from '../../db/schema';
import { eq } from 'drizzle-orm';
import {
    RESOURCE_TYPES,
    parseNonEmptyText,
    parseOneOf,
    parsePositiveId,
} from '../../lib/legacyClientSync';
import { productionD1 } from '../../lib/productionD1';

const badRequest = (error: string) => new Response(JSON.stringify({ error }), { status: 400 });

/*
 * Production rows are matched on stable_id AND client_email (#225), never on the
 * local row id, which drifts from production's. Every write reports what happened
 * in production so the coach sees a failed or zero-row sync instead of a silent 200.
 */
type ProductionSync = { status: 'synced' | 'failed' | 'missing'; message: string };
type Change = 'create' | 'edit' | 'delete';

const UNREACHABLE = 'production could not be reached (details are in the Coach OS log)';
const SYNC_MESSAGES: Record<Change, Record<ProductionSync['status'], string>> = {
    create: {
        synced: 'Saved in production.',
        failed: `Saved in Coach OS only: ${UNREACHABLE}. The client will not see it, and the next sync will remove it from Coach OS.`,
        missing: '', // a create has no production row to look for
    },
    edit: {
        synced: 'Saved in production.',
        failed: `Saved in Coach OS only: ${UNREACHABLE}. The client still sees the old version, and the next sync will undo this edit.`,
        missing: 'Saved in Coach OS only: this resource is not in production, so production did not change. The next sync will remove it from Coach OS.',
    },
    delete: {
        synced: 'Deleted in production.',
        failed: `Deleted in Coach OS only: ${UNREACHABLE}. The client still sees it, and the next sync will bring it back.`,
        missing: 'This resource was not in production, so only the Coach OS copy was deleted.',
    },
};

async function syncToProduction(
    change: Change,
    write: () => Promise<void>,
    target?: { stableId: string; email: string },
): Promise<ProductionSync> {
    const result = (status: ProductionSync['status']) => ({ status, message: SYNC_MESSAGES[change][status] });
    try {
        if (target) {
            const found = await productionD1.query(
                'SELECT 1 AS found FROM client_resources WHERE stable_id = ? AND client_email = ?',
                [target.stableId, target.email],
            );
            if (found.length === 0) return result('missing');
        }
        await write();
        return result('synced');
    } catch (syncErr) {
        console.error("D1 Sync Error:", syncErr);
        return result('failed');
    }
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** The local row behind an edit or delete, or the response refusing it. */
async function existingResource(id: number): Promise<Response | { clientEmail: string; stableId: string }> {
    const [row] = await db.select().from(clientResources).where(eq(clientResources.id, id));
    if (!row) return json({ error: 'Resource not found' }, 404);
    if (!row.stableId) {
        // Pulled before production had stable ids. Changing it now could not reach production.
        return json({ error: 'This resource has no production identity yet. Run sync:pull, then try again.' }, 409);
    }
    return { clientEmail: row.clientEmail, stableId: row.stableId };
}

export const GET: APIRoute = async ({ url }) => {
    const email = url.searchParams.get('email');
    if (!email) return new Response(JSON.stringify({ error: 'Email required' }), { status: 400 });

    try {
        const results = await db.select().from(clientResources).where(eq(clientResources.clientEmail, email));
        return new Response(JSON.stringify(results), { status: 200 });
    } catch (e: any) {
        return new Response(JSON.stringify({ error: e.message }), { status: 500 });
    }
};

export const POST: APIRoute = async ({ request }) => {
    try {
        const body = await request.json();

        // Validate once; the same typed values feed the local write and the remote statement.
        // A falsy id means "create", as before; any other id must be a strict positive integer.
        const id = body.id ? parsePositiveId(body.id) : null;
        if (body.id && id === null) return badRequest('Invalid resource id');
        const title = parseNonEmptyText(body.title);
        const url = parseNonEmptyText(body.url);
        const type = parseOneOf(body.type, RESOURCE_TYPES);
        const description = body.description === undefined || body.description === null ? null : typeof body.description === 'string' ? body.description : undefined;
        if (!title || !url) return badRequest('Title and URL required');
        if (!type) return badRequest('Invalid resource type');
        if (description === undefined) return badRequest('Invalid description');
        let email: string | null = null;
        if (id === null) {
            email = parseNonEmptyText(body.email);
            if (!email) return badRequest('Email required');
        }

        if (id !== null) {
            const row = await existingResource(id);
            if (row instanceof Response) return row;
            if (body.email !== undefined && body.email !== row.clientEmail) return badRequest('Resource belongs to another client');

            const [updated] = await db.update(clientResources)
                .set({ title, type, url, description })
                .where(eq(clientResources.id, id))
                .returning();
            const productionSync = await syncToProduction('edit', () => productionD1.execute([{
                sql: 'UPDATE client_resources SET title = ?, type = ?, url = ?, description = ? WHERE stable_id = ? AND client_email = ?',
                params: [title, type, url, description || '', row.stableId, row.clientEmail],
            }]), { stableId: row.stableId, email: row.clientEmail });
            return json({ ...updated, productionSync });
        }

        const stableId = randomUUID();
        const [created] = await db.insert(clientResources)
            .values({ clientEmail: email!, title, type, url, description, stableId })
            .returning();
        const productionSync = await syncToProduction('create', () => productionD1.execute([{
            sql: 'INSERT INTO client_resources (client_email, title, type, url, description, stable_id) VALUES (?, ?, ?, ?, ?, ?)',
            params: [email!, title, type, url, description || '', stableId],
        }]));
        return json({ ...created, productionSync });
    } catch (e: any) {
        return new Response(JSON.stringify({ error: e.message }), { status: 500 });
    }
};

export const DELETE: APIRoute = async ({ request }) => {
    try {
        const body = await request.json();
        const id = parsePositiveId(body.id);
        if (id === null) return badRequest('Invalid resource id');

        const row = await existingResource(id);
        if (row instanceof Response) return row;

        await db.delete(clientResources).where(eq(clientResources.id, id));
        const productionSync = await syncToProduction('delete', () => productionD1.execute([{
            sql: 'DELETE FROM client_resources WHERE stable_id = ? AND client_email = ?',
            params: [row.stableId, row.clientEmail],
        }]), { stableId: row.stableId, email: row.clientEmail });

        return json({ success: true, productionSync });
    } catch (e: any) {
        return new Response(JSON.stringify({ error: e.message }), { status: 500 });
    }
};
