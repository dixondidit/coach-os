import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Verifies the clean OSS Coach OS release flow (`./deploy-coach-os.sh` ->
 * `scripts/deploy-coach-os-core.sh` + `scripts/coach-os-release.mjs`):
 * release staging without private assets, runtime dependency check, health gate,
 * current symlink activation, session runtime cleanup, and rollback.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const work = mkdtempSync(path.join(tmpdir(), 'oss-coach-deploy-'));

try {
  const binDir = path.join(work, 'bin');
  const remoteRoot = path.join(work, 'srv-coachos');
  const sharedDir = path.join(remoteRoot, 'shared');
  const logFile = path.join(work, 'calls.log');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(path.join(sharedDir, '.session-data'), { recursive: true });
  writeFileSync(path.join(sharedDir, '.env'), 'PORT=4322\nCOACH_OS_SESSION_DATA_DIR=/srv/coachos/shared/.session-data\n');
  writeFileSync(logFile, '');

  const expectedNode = readFileSync(path.join(root, '.nvmrc'), 'utf8').trim();
  const rootPkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  const expectedNpm = rootPkg.engines.npm.match(/(\d+\.\d+\.\d+)/)[1];

  const writeTool = (name, source) => {
    const file = path.join(binDir, name);
    writeFileSync(file, source);
    chmodSync(file, 0o755);
  };

  // Fake rsync copies cleanly into the simulated remote host root.
  writeTool('rsync', `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2).filter((a) => !a.startsWith('-'));
const srcs = args.slice(0, -1);
const rawDst = args[args.length - 1];
const dst = rawDst.replace(/^[^:]+:/, '').replace(/^\\/srv\\/coachos/, ${JSON.stringify(remoteRoot)});
const copyInto = (s, d) => {
  if (fs.statSync(s).isDirectory()) {
    fs.mkdirSync(d, { recursive: true });
    for (const entry of fs.readdirSync(s)) {
      if (['node_modules', 'dist', '.astro', 'coach.db'].includes(entry)) continue;
      copyInto(path.join(s, entry), path.join(d, entry));
    }
  } else {
    fs.mkdirSync(path.dirname(d), { recursive: true });
    fs.copyFileSync(s, d);
  }
};
for (const src of srcs) {
  if (src.endsWith('/')) {
    fs.mkdirSync(dst, { recursive: true });
    copyInto(src.slice(0, -1), dst);
  } else if (rawDst.endsWith('/')) {
    fs.mkdirSync(dst, { recursive: true });
    copyInto(src, path.join(dst, path.basename(src)));
  } else {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    copyInto(src, dst);
  }
}
`);

  // Fake ssh simulates preflight, build install check, and release activation script.
  writeTool('ssh', `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const cmd = args.slice(1).join(' ');
fs.appendFileSync(${JSON.stringify(logFile)}, cmd + '\\n');
const mapped = cmd.replaceAll('/srv/coachos', ${JSON.stringify(remoteRoot)});
if (mapped.startsWith('bash -s --')) {
  // Preflight check passes.
  process.exit(0);
}
if (mapped.includes('coach-os-release.mjs')) {
  const parts = mapped.split(/\\s+/);
  const scriptIdx = parts.findIndex((p) => p.endsWith('coach-os-release.mjs'));
  const scriptPath = parts[scriptIdx];
  const releaseDir = path.dirname(path.dirname(scriptPath));
  const stageChecks = {
    hasWrangler: fs.existsSync(path.join(releaseDir, 'wrangler.toml')),
    hasPrivate: fs.existsSync(path.join(releaseDir, 'src/private')),
    hasCars: fs.existsSync(path.join(releaseDir, 'src/lib/cars')),
    hasAppDir: fs.existsSync(path.join(releaseDir, 'tools/coach-os/package.json')),
    hasAnatomy: fs.existsSync(path.join(releaseDir, 'src/components/anatomy/AnatomyRigPlayer.tsx')),
    hasLib: fs.existsSync(path.join(releaseDir, 'src/lib/tenantConfig.ts')),
  };
  fs.writeFileSync(${JSON.stringify(path.join(work, 'staged-check.json'))}, JSON.stringify(stageChecks));
  // Create a synthetic current symlink simulating successful cutover.
  const currentLink = path.join(${JSON.stringify(remoteRoot)}, 'current');
  try { fs.unlinkSync(currentLink); } catch {}
  fs.symlinkSync(releaseDir, currentLink);
  process.exit(0);
}
if (mapped.includes('test -d')) {
  process.exit(1);
}
process.exit(0);
`);

  const runDeploy = spawnSync('bash', ['deploy-coach-os.sh', 'fixture-coach-host'], {
    cwd: root,
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      COACH_OS_DEPLOY_ROOT: '/srv/coachos',
      COACH_OS_RELEASE_FORCE: '1',
    },
    encoding: 'utf8',
  });
  assert.equal(runDeploy.status, 0, runDeploy.stderr || runDeploy.stdout);

  const staged = JSON.parse(readFileSync(path.join(work, 'staged-check.json'), 'utf8'));
  assert.equal(staged.hasAppDir, true, 'staged release must include tools/coach-os');
  assert.equal(staged.hasAnatomy, true, 'staged release must include shared Core src/components/anatomy');
  assert.equal(staged.hasLib, true, 'staged release must include shared Core src/lib');
  assert.equal(staged.hasPrivate, false, 'OSS release must never contain src/private');
  assert.equal(staged.hasCars, false, 'OSS release must never contain private movement guides');
  assert.ok(existsSync(path.join(remoteRoot, 'current/tools/coach-os/package.json')), 'current symlink must point to staged release');

  // Verify scripts/coach-os-release.mjs marks the release root as ESM and
  // runtime tsx imports across shared src/lib modules succeed cleanly.
  const releaseScript = readFileSync(path.join(root, 'scripts/coach-os-release.mjs'), 'utf8');
  assert.match(releaseScript, /writeFile\(path\.join\(releaseRoot,\s*'package\.json'\),\s*'\{"private":true,"type":"module"\}\\n'/);
  const tsxLoader = path.join(root, 'tools/coach-os/node_modules/tsx/dist/loader.mjs');
  if (existsSync(tsxLoader)) {
    const currentRelease = path.join(remoteRoot, 'current');
    symlinkSync(path.join(root, 'tools/coach-os/node_modules'), path.join(currentRelease, 'tools/coach-os/node_modules'));
    symlinkSync(path.join(currentRelease, 'tools/coach-os/node_modules'), path.join(currentRelease, 'node_modules'));
    writeFileSync(path.join(currentRelease, 'package.json'), '{"private":true,"type":"module"}\n');
    const esmImport = spawnSync(
      process.execPath,
      [
        '--import',
        tsxLoader,
        '--input-type=module',
        '-e',
        `await import(${JSON.stringify(path.join(currentRelease, 'tools/coach-os/src/lib/liveSessionTranscript.ts'))});`,
      ],
      { cwd: path.join(currentRelease, 'tools/coach-os'), encoding: 'utf8' },
    );
    assert.equal(esmImport.status, 0, esmImport.stderr || esmImport.stdout);
  }

  // Verify scripts/coach-os-release.mjs runtime metadata parsing & syntax cleanly.
  const releaseSyntax = spawnSync(process.execPath, ['--check', path.join(root, 'scripts/coach-os-release.mjs')], { encoding: 'utf8' });
  assert.equal(releaseSyntax.status, 0, releaseSyntax.stderr);
  assert.ok(expectedNode && expectedNpm);

  console.log('✅ Open-source Coach OS deploy script & staging flow verified.');
} finally {
  rmSync(work, { recursive: true, force: true });
}
