# Installing Coach OS on a Private Host

Coach OS ships pre-built to a release directory and runs under PM2 using `ecosystem.config.cjs` and `ecosystem.sessions.config.cjs`.

## Host Prerequisites

- Node.js pinned by `.nvmrc` (Node 24 LTS)
- `pm2` installed globally
- `ffmpeg` for session audio & video frame extraction (optional unless using session processing)
- Private TLS origin (for example Tailscale Funnel or reverse proxy with Cloudflare Access service credentials)

## Release Script

Deploy from a clean checkout:

```bash
./deploy-coach-os.sh --host coach-host
```

See [../../docs/deployment.md](../../docs/deployment.md) for environment configuration.
