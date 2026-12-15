# AGENTS.md

Repository guidance for Coach OS.

## Architecture

Coach OS consists of two separate Astro + React applications under one repository:

1. **Client Worker (`src/`)** — Astro SSR deployed to Cloudflare Workers with Cloudflare D1 (native prepared statements) and Cloudflare Access JWT verification (`src/lib/coachMiddleware.ts`).
2. **Coach OS (`tools/coach-os/`)** — Astro + React Node application using local SQLite (`better-sqlite3` + Drizzle ORM), syncing snapshots from the Worker API and running local session processing under PM2.

### Tenant Boundaries

All tenant branding, timezone, authentication identity, media metadata prefixes, dashboard guides, and optional site extensions are injected through configuration (`src/lib/tenantConfig.ts`, `src/lib/coachBranding.ts`, `src/lib/workerTenant.ts`, `src/lib/siteExtensions.ts`).

Core modules must remain free of hardcoded personal emails, real domains, cloud account IDs, or private-site coupling. Run `npm run hygiene:check` before committing.

### Public OSS Hygiene & Downstream Separation

This repository is public OSS. Never commit or reference private client details, personal emails, private domains, cloud account IDs, or downstream tenant PR/ADR/script identifiers in source files, tests, docs, issues, PRs, or commit messages. Always run `npm run hygiene:check` before committing or opening a PR.

### 3D Anatomy Integration (`anatomy-rig`)

- Shared 3D player components live in `src/components/anatomy/` (`AnatomyRigPlayer.tsx`, `AnatomyRigCanvas.tsx`) and are consumed by both the Client Worker (`src/`) and Coach OS (`tools/coach-os/`), loading `anatomy-rig-viewer` lazily in the browser so `three` never enters Worker SSR bundles (`dist/server/`).
- Motion assets (`.glb` clips and `motions/manifest.json`) are served directly to the browser from `ANATOMY_RIG_ASSET_BASE_URL` (with `anatomy-rig-viewer/registry` providing Three-free SSR validation and manifest parsing), while exercise-to-motion metadata (`motionId`, camera preset, default phase, playback config, optional poster image) is stored in D1's `exercise_anatomy_demos` sidecar table.
- **Shared Tailwind invariant:** Both `src/styles/dashboard.css` (`@source "../components/anatomy";`) and `tools/coach-os/src/styles/global.css` (`@source "../../../../src/components/anatomy";` + shared `--color-dash-*` tokens) must scan `src/components/anatomy/` whenever shared anatomy components change, and `scripts/deploy-coach-os-core.sh` must stage `src/components/anatomy/` so VM production builds find them.

## Commands

### Root Worker App
```bash
npm ci --include=dev
npm run build        # astro check && astro build
npm run dev          # Astro dev server on http://localhost:4321
npm run demo:seed    # Initialize local D1 + SQLite with synthetic demo data
npm run demo:dev     # Boot Worker + Coach OS + mock media server locally
npm run demo:verify  # Headless boot check across both apps
npm run hygiene:check
npm run test:unit
```

### Coach OS (`tools/coach-os`)
```bash
npm --prefix tools/coach-os ci --include=dev
npm --prefix tools/coach-os run build
npm --prefix tools/coach-os run dev
npm --prefix tools/coach-os run db:upgrade
```
