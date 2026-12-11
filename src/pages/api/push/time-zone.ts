export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { z } from 'zod';
import { requireActiveClient } from '../../../lib/activeClient';
import { isTimeZone } from '../../../lib/clientTime';
import { pushRequest } from '../../../lib/pushRoute';
import { recordClientTimeZone } from '../../../lib/workoutReminders';

const timeZoneSchema = z.object({ timeZone: z.string().refine(isTimeZone) }).strict();

// Body: `{ timeZone }`, the browser's IANA zone. DashboardLayout posts it once
// a day per device, so the reminder cron reads "today" the way the dashboard does (#406).
export const POST: APIRoute = (context) => pushRequest(context, timeZoneSchema, async (email, { timeZone }) => {
  await recordClientTimeZone(env.DB, email, timeZone);
}, (email) => requireActiveClient(env.DB, email));
