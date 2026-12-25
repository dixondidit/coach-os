# Deployment Guide

Coach OS separates the edge Client Worker (Cloudflare Workers + D1) from the Coach OS studio host (Node + SQLite under PM2).

## 1. Cloudflare D1 Database & Worker

1. Copy `wrangler.example.toml` to `wrangler.toml` and fill in your D1 `database_id`, Access team domain, Access audience tags (`CF_ACCESS_AUDIENCE_TAG`, `CF_ACCESS_LIBRARY_AUDIENCE_TAG`), and tenant variables. Note that `wrangler.example.toml` sets `workers_dev = false` and `preview_urls = false` so your private dashboard is never exposed on `*.workers.dev`; add a Cloudflare Custom Domain or `routes` binding in `wrangler.toml` before deploying.
2. Initialize D1 with the squashed schema:
   ```bash
   npx wrangler d1 migrations apply coach-os-db --remote
   ```
3. Configure Cloudflare Access applications protecting `/dashboard`, `/dashboard/*`, `/api/admin`, `/api/admin/*`, `/api/communication`, `/api/communication/*`, `/api/feedback`, `/api/feedback/*`, `/api/session-recaps`, `/api/push/*`, and `/api/media/*` (all routes except the webhook exception below), while keeping `/intake/*`, `/api/intake`, `/offline`, `/manifest.webmanifest`, `/sw.js`, `/api/media/stream/webhook`, and `/api/realtime/webhook` accessible without interactive login as required.
4. Build and deploy:
   ```bash
   PUBLIC_TURNSTILE_SITE_KEY=<your-turnstile-site-key> npm run build
   npx wrangler deploy -c dist/server/wrangler.json
   ```
   (To deploy without Turnstile on `/intake/*`, explicitly set `INTAKE_TURNSTILE_OPTIONAL = "true"` in `wrangler.toml` `[vars]` and `INTAKE_TURNSTILE_OPTIONAL=true` in the build environment.)

## 2. Two-Worker Marketing Site + Coach OS Setup

To mount Coach OS alongside an existing marketing Astro site on the same zone, set `ASTRO_BUILD_ASSETS=_coach` when building the Coach OS Worker so hashed assets live at `/_coach/*` instead of colliding with `/_astro/*`.

## 3. Coach OS Studio Host

On the private Coach OS host (for example over Tailscale Funnel or a VPN):

1. Copy `tools/coach-os/.env.example` to your runtime `.env` and fill in `COACH_OS_LIBRARY_API_URL`, `COACH_OS_SERVICE_ID`, `COACH_OS_SERVICE_SECRET`, and `COACH_OS_PUBLIC_ORIGIN`.
2. Deploy via `scripts/deploy-coach-os-core.sh` (or your tenant wrapper setting `COACH_OS_DEFAULTS_ENV_FILE`).

## 4. Optional two-year exercise history

**My videos** uses Stream for 90 days. With the optional private R2 Standard binding, the same submission can play until the second UTC anniversary of its original upload. February 29 maps to February 28 at the same time. Only client submissions tied to exercises qualify. Coach replies, private calls, message playback, Stream deletion, the coach archive and backups are unchanged.

### Delivery and cost

Restoring one MP4 on demand saves storage but requires an online coach host. Uploading 40 MB at 10 Mbit/s adds about 32 seconds before playback, plus any restore delay. A prepared copy starts buffering after authentication and the initial range read, even with the host offline. At 10 Mbit/s the first 0.5 MB takes about 0.4 seconds plus network and player overhead. These are estimates.

Assume 100 new 40 MB clips per month and 21.5 months of copies including the two-week overlap. That averages 86 GB. With the full 10 GB-month allowance available, storage costs about $1.14/month at $0.015 per GB-month or $1.41 at $0.0185. The [R2 pay-as-you-go rate](https://developers.cloudflare.com/r2/pricing/) changes January 1, 2027 for new subscriptions and March 15 for existing subscriptions.

R2 transfer is free. Three parts plus create and complete per clip cost 500 Class A operations per month. A metadata check per upload and 500 plays at four reads each use 2,100 Class B operations. Those fit the shared monthly allowances of 1 million A and 10 million B. Overage rates are $4.50 and $0.36 per million respectively. Allow separately for retries, Worker requests, D1, host bandwidth and existing Stream and backup costs.

### Future operator steps

1. Apply D1 migrations through `0008_client_video_replays.sql`. Use a dedicated Standard bucket separate from backups. Keep [public access](https://developers.cloudflare.com/r2/buckets/public-buckets/) off, including custom domains and `r2.dev`. Keep the [seven-day incomplete upload cleanup](https://developers.cloudflare.com/r2/buckets/object-lifecycles/). An optional 656-day object age limit covers abandoned objects.
2. Enable the commented `VIDEO_REPLAYS` [binding](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/) in the tenant Wrangler configuration. Keep the hourly Worker trigger and separate client and service Access policies. Bypass caching for communication routes. Deploy both apps through the normal operator process.
3. Set `COACH_OS_VIDEO_REPLAYS=true` on the private host's hourly `npm --prefix tools/coach-os run videos:archive` job. Use the existing session directory, HTTPS Worker origin and service credentials from section 3. No bucket credentials or inbound connection are needed.
4. Check prepared and failed counts, job exit status and Worker `video-replays.cleanup-failed` events. Verify with a synthetic submission and two accounts. To stop preparing copies, disable the job flag and keep the binding and sweep active until the bucket drains.

### Handoff and removal

After normal archiving, each run claims up to 12 eligible D1 records, starting on day 76 and including older submissions still in the window. It reads only those MP4s, checks their sizes and sends [16 MiB parts](https://developers.cloudflare.com/r2/objects/upload-objects/) below [Worker request limits](https://developers.cloudflare.com/workers/platform/limits/). Interrupted jobs can retry after 30 minutes and reuse a completed object. Missing files or a backlog can leave a gap after day 90.

The Worker rechecks current access, ownership, sender, exercise context, readiness and age on every request, including HEAD and seeks. The browser gets non-cacheable bytes without storage keys or coach credentials. Revocation and expiry block new reads immediately. Already delivered bytes cannot be recalled.

The hourly sweep retires up to 100 expired, revoked or detached copies and retries failed deletions. Missing objects retire on read. Erasure cancels upload tickets and removes playback copies before deleting source rows. A copy retired because its client was archived or its exercise tag was cleared is prepared again if that is undone. Erased, replaced and missing copies cannot be requeued. Playback cleanup never deletes the coach archive.
