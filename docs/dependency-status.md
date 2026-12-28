# Dependency Status

Both the root Cloudflare Worker app (`package.json`) and Coach OS (`tools/coach-os/package.json`) maintain independent lockfiles and pin the runtime toolchain in `.nvmrc` and `engines`.

- **Node / npm runtime**: verified cleanly in CI via `node scripts/check-runtime.mjs`.
- **Production dependency audits**: `.github/workflows/dependency-audit.yml` runs `node scripts/audit-production.mjs .` and `node scripts/audit-production.mjs tools/coach-os` for dependency, runtime and audit changes on pull requests and pushes to `main`. Daily and manual scans always check both trees. The check still reports on unrelated pull requests.
- **Full installs**: Always run `npm ci --include=dev` in both package roots before building (`astro check` and `tsx` runtime tooling depend on the full locked dependency set).

## Browser coverage

The [PR workflow](../.github/workflows/pr-checks.yml) always scans proposed changes for private information and secrets. Documentation-only PRs skip builds and browsers. Code changes run the core journeys, logging, publication, sessions, catalogue, library and anatomy on disposable fixtures. [The planner](../scripts/ci-browser-scope.mjs) adds groups for affected features and changes to the tests themselves. The required **Core E2E Browser Suite** check summarizes all selected groups.

Nightly and manual runs cover every group, including the large library performance test. To see the selection, run `node scripts/ci-browser-scope.mjs --full </dev/null` or pipe `git diff --name-only --no-renames -z origin/main...HEAD` into the script. Each group uses its own database. Reproduce one file with `node e2e/run.mjs --skip-node-checks e2e/workout-reuse.smoke.spec.ts`. Run session publication separately with `npm run test:session-publication:browser`. Failed groups retain traces and logs for seven days.

Use explicit `e2e/*.smoke.spec.ts` paths to let Playwright skip unused servers. Workout reuse and library performance can run without the client app on port 4323. Media changes and full CI runs include a separate `media-contract` group that exercises disabled media features on port 4325. Run it locally with `node e2e/run.mjs --skip-node-checks e2e/media-contract.smoke.spec.ts`. Unfiltered runs, regular expressions and unrecognized options keep all five servers.

A push that merges an up-to-date, already tested PR reuses the passing build and browser checks. Stale merges recheck affected groups. Direct pushes run the full selection.

### Sharing one browser slot on Linux

On a shared Linux development machine with `flock` installed, run these commands once as the account that runs the tests.

```sh
mkdir -p ~/.config/coach-os
touch ~/.config/coach-os/serialize-e2e
```

This file gives all checkouts under that account one browser slot. The fixture runner waits before resetting its databases. Direct Playwright tests using either repository config also wait before starting servers. Unit tests and Playwright `--list` remain independent.

The file stays in place between runs. Linux releases the lock when the last process holding it exits, including after a crash. To opt out, wait until all runs and waiters have exited, then remove the file. Removing or replacing it during a run would let another suite start early.
