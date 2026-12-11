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

1. Copy `tools/coach-os/.env.example` to your runtime `.env` and fill in `COACH_OS_LIBRARY_API_URL`, `CF_ACCESS_SERVICE_CLIENT_ID`, `CF_ACCESS_SERVICE_CLIENT_SECRET`, and `COACH_OS_PUBLIC_ORIGIN`.
2. Deploy via `scripts/deploy-coach-os-core.sh` (or your tenant wrapper setting `COACH_OS_DEFAULTS_ENV_FILE`).
