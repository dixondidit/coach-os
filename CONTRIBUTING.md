# Contributing to Coach OS

Thank you for contributing to Coach OS (`https://github.com/dixondidit/coach-os`), licensed under the GNU Affero General Public License v3.0 ([LICENSE](LICENSE)).

## Development Workflow

1. Use the pinned Node and npm versions declared in `.nvmrc` and `package.json`:
   ```bash
   node scripts/check-runtime.mjs
   npm ci --include=dev
   npm --prefix tools/coach-os ci --include=dev
   ```
2. Keep test fixtures 100% synthetic (`example.com`, `example.test`, `example.invalid`) and free of personal data or live provider identifiers.
3. Verify formatting, hygiene, builds, unit tests, and the zero-account demo boot before opening a PR:
   ```bash
   npm run hygiene:check
   PUBLIC_TURNSTILE_SITE_KEY=1x00000000000000000000AA npm run build -- --mode test
   npm --prefix tools/coach-os run build
   npm run test:unit
   npm run demo:seed && npm run demo:verify
   ```
