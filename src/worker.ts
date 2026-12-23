import type { ExecutionContext, ScheduledController } from '@cloudflare/workers-types';
import { handle } from '@astrojs/cloudflare/handler';
import { cleanReplays } from './lib/clientVideoReplays';
import { logEvent } from './lib/logEvent';
import { runScheduledReminders } from './lib/workoutReminders';

// The Worker entry (wrangler.toml `main`). Requests go to Astro as before; the
// hourly Cron Trigger runs playback cleanup and workout reminders independently.
// A deploy can take up to 15 minutes to change the cron on
// Cloudflare's side. Run it locally with `astro dev` and
// `curl "http://localhost:4321/cdn-cgi/local/scheduled?cron=0+*+*+*+*"`.
// Each failed task logs its own event and still rejects, so the
// invocation is recorded as an error too.
export default {
  fetch: handle,
  scheduled(controller: ScheduledController, env: Env, context: ExecutionContext) {
    if (env.VIDEO_REPLAYS) {
      context.waitUntil(cleanReplays(env.DB, env.VIDEO_REPLAYS).catch((error: unknown) => {
        logEvent('video-replays.cleanup-failed', { cron: controller.cron }, error);
        throw error;
      }));
    }
    context.waitUntil(runScheduledReminders(env, new Date(controller.scheduledTime)).catch((error: unknown) => {
      logEvent('reminders.failed', { cron: controller.cron }, error);
      throw error;
    }));
  },
};
