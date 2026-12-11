# Dependency Status

Both the root Cloudflare Worker app (`package.json`) and Coach OS (`tools/coach-os/package.json`) maintain independent lockfiles and pin the runtime toolchain in `.nvmrc` and `engines`.

- **Node / npm runtime**: verified cleanly in CI via `node scripts/check-runtime.mjs`.
- **Production dependency audits**: `.github/workflows/dependency-audit.yml` runs `node scripts/audit-production.mjs .` and `node scripts/audit-production.mjs tools/coach-os` on pull requests, pushes to `main`, and on a daily schedule.
- **Full installs**: Always run `npm ci --include=dev` in both package roots before building (`astro check` and `tsx` runtime tooling depend on the full locked dependency set).
