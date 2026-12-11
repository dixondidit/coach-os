export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { logEvent } from '../../../lib/logEvent';
import { CF_ACCESS_LIBRARY_SERVICE_SUB } from 'astro:env/server';
import { isLibraryServiceIdentity } from '../../../lib/libraryServiceAuth';
import { planPublicationRejection, publishClientPlan, PLAN_PUBLICATION_PRECONDITION, PlanPublicationConflict } from '../../../lib/planPublication';
import { isMediaPublicationFenceError, MEDIA_PUBLICATION_UNAVAILABLE_MESSAGE } from '../../../lib/mediaPublicationFence';
import { notifyByPush, vapidKeys } from '../../../lib/pushNotifications';
import { isCoachAdmin } from '../../../lib/tenantConfig';
import { getWorkerTenantConfig } from '../../../lib/workerTenant';

export const POST: APIRoute = async (context) => {
    const { request, locals } = context;

    const tenant = getWorkerTenantConfig();

    // 1. Auth Check (Coach Only)
    if (!isCoachAdmin(locals.user, tenant) && !isLibraryServiceIdentity(locals.user, CF_ACCESS_LIBRARY_SERVICE_SUB)) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 });
    }

    // 2. Database Check
    const db = env.DB;
    if (!db) {
        return new Response(JSON.stringify({ error: "Server Configuration Error: DB missing" }), { status: 500 });
    }

    try {
        // 3. Payload Validation
        const body = await request.json();
        
        if (!body.email || !body.data) {
             return new Response(JSON.stringify({ error: "Missing 'email' or 'data' fields" }), { status: 400 });
        }

        if (!Object.prototype.hasOwnProperty.call(body, 'expectedData')) {
            return Response.json({ error: 'Publication requires expectedData: the original raw plan JSON, or null for first creation.' }, { status: 428 });
        }
        if (body.expectedData !== null && typeof body.expectedData !== 'string') {
            return Response.json({ error: 'expectedData must be a string or null' }, { status: 400 });
        }

        // Schema, ramp rows (P2-10) and sided passes (#314): the same rules every
        // Coach OS transport applies before it writes.
        const rejection = planPublicationRejection(body.data, body.expectedData);
        if (rejection) return Response.json(rejection, { status: 400 });

        // 4. DB Write
        // A deep key scan rather than a walk of the plan's shape: the tree is
        // recursive, and a thumbnail's identity sits one level below a media
        // entry's. Both are found by the same criterion the client's
        // authorization check uses.
        await publishClientPlan(db, { email: body.email, data: body.data, expectedData: body.expectedData });
        // A republish of identical data changes nothing the client can see.
        if (body.data !== body.expectedData) {
          locals.cfContext.waitUntil(notifyByPush(db, body.email, 'plan', vapidKeys(env), {
            coachName: tenant.branding.coachName,
            vapidSubject: tenant.vapidSubject,
          }));
        }
        return Response.json({ success: true, publicationPrecondition: PLAN_PUBLICATION_PRECONDITION });

    } catch (err) {
        if (err instanceof PlanPublicationConflict) return Response.json({ error: err.message }, { status: err.status });
        if (isMediaPublicationFenceError(err)) return Response.json({ error: MEDIA_PUBLICATION_UNAVAILABLE_MESSAGE }, { status: 409 });
        logEvent('plan.save-failed', { route: '/api/admin/save-plan', status: 500 }, err);
        return new Response(JSON.stringify({ error: "Internal Server Error" }), { status: 500 });
    }
};

// A new Coach uses PUT so a rolled-back Worker (which only implemented POST)
// rejects the request before mutation, even if its earlier GET advertised CAS.
export const PUT = POST;
