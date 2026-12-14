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
| `ANATOMY_RIG_ASSET_BASE_URL` | `""` | Base URL for external compiled `anatomy-rig` 3D motion assets (e.g. `https://pub-bc583ff61e9b4013a2a34c789d2b3813.r2.dev/v0.1.0`) |
