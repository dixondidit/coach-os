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

## Try the Run Screen on a Phone

The Run screen is the one-column view for a session in progress: the current set, steppers for reps and load, Log set, what is next, the agenda and the note. Open Alex Rivera's Cockpit, select today's workout and press **Run session**, or go straight to `http://127.0.0.1:4322/builder/alex.rivera@example.com?view=run`.

![The Run screen on a phone: the way in from the Cockpit, the start, the current set, and a logged set](run-screen/run-phone-1.png)

A phone cannot reach a loopback address. To open the Studio from one, start the demo on an address of this machine that the phone can reach, such as its LAN address:

```bash
DEMO_COACH_OS_HOST=<this machine's address> npm run demo:dev
```

Then open `http://<this machine's address>:4322/builder/alex.rivera@example.com?view=run` on the phone. Only the Studio listens there, and it accepts writes from that address only. The client app and the mock media server stay on loopback, so demo pictures and videos do not load on the phone. The demo has no sign-in, so use a network you trust.

Logged sets are written as lines in the session's live note. Where the coach is in the workout is kept in that browser. Showing a demo on the client's screen needs a joined live call, which the demo stack cannot start, and the 3D demo needs `ANATOMY_RIG_ASSET_BASE_URL`.

## Profile the Studio Exercise Library

Install dependencies in both apps and run `npx playwright install chromium` once. From the repository root, run `npm run profile:library`. It builds Studio, starts it on a loopback port with a temporary SQLite database, and stubs thumbnail signing. It does not need demo state or media credentials.

Each catalog has 56 or 560 animated exercises, 24 video-only exercises (one archived), aliases, tags, a draft, and a staged rename on the last animated variant. Some exercises have two videos with the second marked primary. The profile measures finding that variant and opening its editor. It does not download motion clips or time playback.

The command prints three pairs of JSON results per size. Each cold run uses a fresh Chromium context. The warm run revisits the library in that context. The same Studio process serves all runs. Compare medians on the same machine. There are no timing thresholds.

- `prepMs` measures server work from the baseline query through preparation of the initial rows, via the `library-prep` Server-Timing metric.
- `responseEndMs`, `hydratedMs`, and `searchMs` are elapsed from navigation to the end of the HTML response, the work-state request from the first React effect, and a visible search result, respectively.
- `openMs` measures additional time until the editor shows the staged name. `showIndexMs` times a separate local fetch of the in-call Show index.
- `htmlBytes` is the decoded HTML size. `propsBytes` measures the serialized LibraryManager props after HTML entity decoding. `indexBytes` is the Show index response size.
