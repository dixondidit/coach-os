# Zero-Account Local Demo

Run the complete two-app Coach OS stack locally with zero Cloudflare, email, or third-party accounts.

## Quick Start

```bash
npm run demo:seed
npm run demo:dev
```

This starts three local HTTP processes:
- **Mock Media Server**: `http://127.0.0.1:4325` (`seeds/demo/media-mock-server.mjs`)
- **Client Worker App**: `http://127.0.0.1:4321` (local Wrangler D1 in `.demo-state/wrangler-state` + `CF_ACCESS_MOCK_MODE=true`)
- **Coach OS Studio**: `http://127.0.0.1:4322` (local `.demo-state/coach.db` + `.demo-state/session-data`)

Demo state lives strictly inside `.demo-state/`, leaving any personal `.wrangler/state`, `tools/coach-os/coach.db`, `.dev.vars`, or `tools/coach-os/.env` files untouched.

To run a non-interactive smoke check across both apps and shut down cleanly:

```bash
npm run demo:verify
```

## Seeded Entities

- **Coach**: `coach@example.com`
- **Clients**:
  - `alex.rivera@example.com` (multi-shape workouts, logged sets, completion ticks, runs, messages, published recap, active agenda)
  - `samira.patel@example.com` (active strength block, resources, habits)
  - `jordan.lee@example.com` (paused client history)
- **Exercise Library**: 14 exercises, 4 modalities, 6 tags, 3 instruction markers, managed demo media assets, 1 staged library change, and 1 `needs-refilming` flag
- **Client Intake Link**: `/intake/demo-intake-token-01`
- **Client Switching**: Visit `http://127.0.0.1:4321/dashboard?impersonate=alex.rivera@example.com` when `CF_ACCESS_MOCK_MODE=true`
