# Tenant Configuration

All tenant-specific behavior is configured via Worker environment variables (`[vars]` in `wrangler.toml`) and Coach OS runtime `.env` / defaults.

## Branding & Routing (`src/lib/coachBranding.ts`, `src/lib/tenantConfig.ts`)

| Variable | Default | Purpose |
| --- | --- | --- |
| `COACH_EMAIL` | `""` | Coach Access identity email |
| `COACH_ROLE_CLAIM` | `""` | Optional Access custom role claim identifying coach admins |
| `COACH_DISPLAY_NAME` | `"Coach"` | Display name in dashboard UI & notifications |
| `COACH_APP_NAME` | `"Coach OS"` | Application header / service name |
| `COACH_BRAND_TITLE` | `"Coach OS"` | Web app page & manifest title |
| `COACH_APP_SHORT_NAME` | `"Coach OS"` | PWA short name |
| `PUBLIC_ORIGIN` | `""` | Canonical public URL |
| `COACH_DASHBOARD_ADDRESS` | `""` | Display host/path in reminder emails |
| `PUBLIC_HOME_URL` | `"/dashboard"` | Header home href inside client dashboard |
| `LOGIN_REDIRECT_URL` | `"/"` | Unauthenticated dashboard redirect target |
| `SUPPORT_URL` / `SUPPORT_EMAIL` | `""` | Optional client help link / contact email |
| `PRIVACY_URL` | `""` | Optional privacy policy link |
| `COACH_STORAGE_PREFIX` | `"coach-os"` | `localStorage` key prefix |
| `COACH_DEFAULT_TIME_ZONE` | `"UTC"` | Coach default IANA time zone |
| `MEDIA_METADATA_PREFIX` | `"coachOs"` | Primary provider metadata ownership key prefix |
| `MEDIA_LEGACY_METADATA_PREFIX` | `""` | Optional legacy read fallback prefix |
| `COACH_DASHBOARD_GUIDES` | `""` | Comma/JSON list of tenant dashboard guides |
| `COACH_LEADS_ADMIN_PATH` | `""` | Optional admin navigation tab path for external leads |
| `EXTRA_EMAIL_ERASURE_TABLES` | `""` | Strict `table:column` CSV for extra tables cleared by `/api/admin/clients/erasure` |
| `EXTRA_RETENTION_TABLES` | `""` | Strict `table:column` CSV for extra tables pruned by `/api/admin/retention` |
| `ANATOMY_RIG_ASSET_BASE_URL` | `""` | Base URL for external compiled `anatomy-rig` 3D motion assets (e.g. `https://pub-bc583ff61e9b4013a2a34c789d2b3813.r2.dev/v0.2.0`) |

## Coach OS review briefs

`COACH_OS_REVIEW_BRIEFS` is unset, which is off. Set it to `true` in the Coach OS `.env` to let an agent prepare private review briefs for client videos. Read what they share with a hosted model first, under "Review briefs" in `tools/coach-os/README.md`.

## Anatomy Rig in live sessions

Set `ANATOMY_RIG_ASSET_BASE_URL` to the same versioned asset root in both apps.
The coach's **Show** search reads `motions/manifest.json` on first focus. The client
receives the motion ID and camera settings and loads the clip from its own
configured root. Both browsers need read access to the manifest, muscle mask
and GLBs, including CORS permission when the assets are on another origin.

Press **S** and type an exercise name or motion ID. Pick a **3D** result to
show it on the client's screen. **View 3D here** opens independent playback
beside the call. **X** hides the demo. This works without assigning the motion
to a workout or importing it into the Exercise Library.

For local testing, `npm run demo:dev` passes the same environment variable to
both apps. A loopback HTTP URL works when both browsers run on the same machine.
Use a viewer compatible with the manifest in both apps. For example, the
0.4.0 equipment types require viewer 0.4.0 or later. To try an unreleased build,
run `npm pack` in Anatomy Rig's `viewer` directory after installing its dependencies.
From the Coach OS repository root, install that archive locally and point the
demo at the matching compiled assets served with CORS enabled.

```sh
npm install --no-save /path/to/anatomy-rig-viewer-0.10.0.tgz
npm --prefix tools/coach-os install --no-save /path/to/anatomy-rig-viewer-0.10.0.tgz
ANATOMY_RIG_ASSET_BASE_URL=http://127.0.0.1:4193 npm run demo:dev
```

Running `npm ci` in each app restores its locked viewer.
