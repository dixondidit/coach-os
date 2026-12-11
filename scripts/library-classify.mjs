#!/usr/bin/env node
/**
 * Apply reviewed Exercise classification proposals (Modalities and Tags) through
 * the production Library publication API.
 *
 *   node scripts/library-classify.mjs docs/media/classification-proposals-2026-10-05.json                 # dry run, high-confidence tier
 *   node scripts/library-classify.mjs <proposals.json> --tier all --execute                               # publish every proposal
 *
 * Proposal file: { newModalityTerms: [name], proposals: [{ stableId, name, currentModalities, currentTags,
 *   addModalities, addTags, confidence: 'high'|'review' }] }
 *
 * Each exercise gets at most one `modalities` and one `tags` operation, whose baseline is the
 * exercise's current list on a fresh snapshot. A proposal whose recorded current lists no longer
 * match production is skipped and reported, never force-applied. Modality terms that do not exist
 * yet are created Provisional in the same batch (they then appear in Coach OS vocabulary review).
 * The pre-change snapshot is written to docs/media/plan-backups/<date>/.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readCoachOsEnvironmentFile } from './media-rollout-smoke.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const COACH_OS_ENV_PATH = path.resolve(here, '../tools/coach-os/.env');
const BACKUP_ROOT = path.resolve(here, '../docs/media/plan-backups');
const BATCH_LIMIT = 450;
const normalize = (name) => name.trim().toLocaleLowerCase();

function readConfiguration(environment) {
  const required = (name) => { const value = environment[name]?.trim(); if (!value) throw new Error(`${name} is required`); return value; };
  const baseUrl = new URL(required('COACH_OS_LIBRARY_API_URL'));
  if (baseUrl.protocol !== 'https:') throw new Error('COACH_OS_LIBRARY_API_URL must be https');
  return { baseUrl: baseUrl.origin, headers: { 'Content-Type': 'application/json', 'CF-Access-Client-Id': required('COACH_OS_SERVICE_ID'), 'CF-Access-Client-Secret': required('COACH_OS_SERVICE_SECRET') } };
}
async function fetchSnapshot(config) {
  const response = await fetch(`${config.baseUrl}/api/admin/library/snapshot`, { headers: config.headers });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`snapshot: HTTP ${response.status} ${payload.error || ''}`);
  return payload;
}
async function publish(config, operations) {
  const response = await fetch(`${config.baseUrl}/api/admin/library/publish`, { method: 'POST', headers: config.headers, body: JSON.stringify({ operations }) });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`publish: HTTP ${response.status} ${payload.error || ''} ${payload.code || ''}`);
  return payload;
}

export function planOperations(snapshot, file, tier) {
  const live = (type, name) => snapshot.vocabulary.find((term) => term.type === type && normalize(term.name) === normalize(name) && ['canonical', 'provisional'].includes(term.governanceStatus));
  const ops = []; const notes = []; const created = new Map();
  for (const name of file.newModalityTerms || []) {
    if (live('modality', name)) continue;
    const term = { stableId: `term:${randomUUID()}`, type: 'modality', name, governanceStatus: 'provisional' };
    created.set(normalize(name), term);
    ops.push({ label: `create modality "${name}" (provisional)`, op: { stableId: term.stableId, field: 'vocabulary', baselineValue: null, proposedValue: JSON.stringify({ action: 'create', term }), baselineVersion: snapshot.version } });
  }
  const resolve = (type, name) => live(type, name) || (type === 'modality' ? created.get(normalize(name)) : undefined);
  let exercisesTouched = 0;
  for (const proposal of file.proposals) {
    if (tier !== 'all' && proposal.confidence !== tier) continue;
    const exercise = snapshot.exercises.find((candidate) => candidate.stableId === proposal.stableId);
    if (!exercise || !exercise.isActive) { notes.push(`skip "${proposal.name}": not an active exercise any more`); continue; }
    let touched = false;
    for (const [field, type, current, add] of [['modalities', 'modality', exercise.modalities, proposal.addModalities], ['tags', 'tag', exercise.tags, proposal.addTags]]) {
      if (!add?.length) continue;
      const recorded = field === 'modalities' ? proposal.currentModalities : proposal.currentTags;
      const currentNames = current.map((term) => term.name);
      if (JSON.stringify(currentNames) !== JSON.stringify(recorded)) { notes.push(`skip ${field} on "${proposal.name}": production now has [${currentNames.join(', ')}], proposal assumed [${recorded.join(', ')}]`); continue; }
      const resolved = add.map((name) => resolve(type, name));
      const missing = add.filter((name, index) => !resolved[index]);
      if (missing.length) { notes.push(`skip ${field} on "${proposal.name}": unknown ${type} ${missing.join(', ')}`); continue; }
      const currentIds = current.map((term) => term.stableId);
      const proposedIds = [...currentIds, ...resolved.map((term) => term.stableId).filter((id) => !currentIds.includes(id))];
      if (proposedIds.length === currentIds.length) continue;
      ops.push({ label: `${field} "${proposal.name}": + ${add.join(', ')}`, op: { stableId: exercise.stableId, field, baselineValue: JSON.stringify(currentIds), proposedValue: JSON.stringify(proposedIds), baselineVersion: snapshot.version } });
      touched = true;
    }
    if (touched) exercisesTouched += 1;
  }
  return { ops, notes, exercisesTouched };
}

async function main() {
  const [proposalsPath, ...flags] = process.argv.slice(2);
  if (!proposalsPath) throw new Error('Usage: node scripts/library-classify.mjs <proposals.json> [--tier high|review|all] [--execute]');
  const execute = flags.includes('--execute');
  const tierIndex = flags.indexOf('--tier'); const tier = tierIndex >= 0 ? flags[tierIndex + 1] : 'high';
  const file = JSON.parse(readFileSync(proposalsPath, 'utf8'));
  const config = readConfiguration({ ...readCoachOsEnvironmentFile(COACH_OS_ENV_PATH), ...process.env });
  const stamp = new Date().toISOString().slice(0, 10); const backupDir = path.join(BACKUP_ROOT, stamp); mkdirSync(backupDir, { recursive: true });
  let snapshot = await fetchSnapshot(config);
  writeFileSync(path.join(backupDir, `library-snapshot-${snapshot.version.slice(0, 12)}.json`), JSON.stringify(snapshot));
  const { ops, notes, exercisesTouched } = planOperations(snapshot, file, tier);
  process.stdout.write(`Baseline ${snapshot.version.slice(0, 12)} · tier ${tier} · ${ops.length} operations across ${exercisesTouched} exercises\n`);
  for (const item of ops) process.stdout.write(`  ${item.label}\n`);
  if (notes.length) { process.stdout.write('\n## Skipped\n'); for (const note of notes) process.stdout.write(`  ${note}\n`); }
  if (!execute) { process.stdout.write('\nDry run. Re-run with --execute to publish.\n'); return; }
  const published = [];
  for (let index = 0; index < ops.length; index += BATCH_LIMIT) {
    const chunk = ops.slice(index, index + BATCH_LIMIT).map((item) => ({ ...item.op, baselineVersion: snapshot.version }));
    const result = await publish(config, chunk);
    published.push(result.publicationId); snapshot = result.snapshot;
    process.stdout.write(`✓ published ${result.publicationId} (${chunk.length} operations), baseline now ${snapshot.version.slice(0, 12)}\n`);
  }
  const final = await fetchSnapshot(config);
  const active = final.exercises.filter((exercise) => exercise.isActive);
  process.stdout.write(`\nActive exercises without modality: ${active.filter((exercise) => exercise.modalities.length === 0).length}; without tags: ${active.filter((exercise) => exercise.tags.length === 0).length}\nPublication records: ${published.join(', ')}\nPull the Library Baseline in Coach OS before staging further Library changes.\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; });
}
