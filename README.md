# Coach OS

An open-source, self-hostable two-app personal training and client coaching platform.

- **Client Web App & API** (root Astro SSR Worker on Cloudflare Workers + Cloudflare D1 + Cloudflare Access)
- **Coach OS Studio** (`tools/coach-os`, local or private-network Astro + React Node app backed by local SQLite via Drizzle ORM and an optional local audio/session worker)

License: [GNU AGPL-3.0](LICENSE) (Atkinson Hyperlegible font files in `public/fonts/` are licensed under [SIL OFL-1.1](public/fonts/OFL.txt))

## Key Capabilities

- **Weekly Plan Builder & Program Reuse**: nested groups, sides, supersets, instruction markers, progression history, and workout templates.
- **Exercise Library & Media Catalogue**: normalized exercises, aliases, tags, modalities, Cloudflare Images/Stream direct uploads, captions, and still frame previews.
- **Client Dashboard & Offline PWA**: installed dashboard web app, set logging, completion ticks, workout timers, web push reminders, and offline last-synced workout cache.
- **Client Communication & Live Sessions**: threaded coaching messages, client video uploads, coach frame markup/voice-over replies, and live video session rooms.
- **Session Recording, Recap & Closeout**: whisper/LLM session processing pipeline, live coaching agendas, approved recap publication, and follow-up triage.
- **Client Intake**: token-gated onboarding links with configurable intake form schemas and privacy-aware data retention/erasure.

## Zero-Account Local Demo

Boot both apps locally on sample data with zero Cloudflare, email, or external accounts:

```bash
npm ci --include=dev
npm --prefix tools/coach-os ci --include=dev
npm run demo:seed
npm run demo:dev
```

Or run the headless end-to-end verification check against the demo seed:

```bash
npm run demo:verify
```

See [docs/local-demo.md](docs/local-demo.md) for seeded users, ports, and endpoints.

## Documentation

- [AGENTS.md](AGENTS.md) — architecture, build commands, and engineering conventions
- [docs/local-demo.md](docs/local-demo.md) — zero-account local development and mock media setup
- [docs/tenant-configuration.md](docs/tenant-configuration.md) — branding, auth, timezone, and extension hooks
- [docs/deployment.md](docs/deployment.md) — deploying the Cloudflare Worker and Coach OS host
- [docs/dependency-status.md](docs/dependency-status.md) — pinned Node/npm runtime and lockfile audit workflow
- [tools/coach-os/README.md](tools/coach-os/README.md) — Coach OS studio setup and workflows
