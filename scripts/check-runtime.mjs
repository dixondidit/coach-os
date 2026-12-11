import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const nodeTarget = readFileSync(new URL('.nvmrc', root), 'utf8').trim();
const manifest = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
const coachManifest = JSON.parse(readFileSync(new URL('tools/coach-os/package.json', root), 'utf8'));
const npmTarget = manifest.packageManager?.match(/^npm@(\d+\.\d+\.\d+)$/)?.[1];

if (!nodeTarget || !npmTarget || coachManifest.packageManager !== manifest.packageManager) {
  throw new Error('Node/npm runtime targets must match in .nvmrc and both package manifests.');
}

const actualNode = process.versions.node;
const actualNpm = execFileSync('npm', ['--version'], { encoding: 'utf8' }).trim();
if (actualNode !== nodeTarget || actualNpm !== npmTarget) {
  throw new Error(`Expected Node ${nodeTarget} and npm ${npmTarget}; found Node ${actualNode} and npm ${actualNpm}. Select the pinned Node release with its bundled npm before installing or building.`);
}
console.log(`Node ${actualNode} / npm ${actualNpm} match the tested runtime.`);
