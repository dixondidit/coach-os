#!/usr/bin/env node
/**
 * Publish Tag and Modality governance decisions through the production
 * Library publication API, from a reviewed decision file.
 *
 *   node scripts/vocabulary-cleanup.mjs docs/media/vocabulary-decisions-2026-10-05.json            # dry run
 *   node scripts/vocabulary-cleanup.mjs docs/media/vocabulary-decisions-2026-10-05.json --execute  # publish
 *
 * Decision file: { decisions: [{ kind: 'tag'|'modality', name, decision: 'keep'|'rename'|'merge'|'reclassify'|'archive', to?, into? }] }
 *
 * Production rules this respects (src/lib/libraryPublication.ts):
 * - only a Provisional term can be resolved; non-provisional terms are skipped and reported;
 * - one operation per term per batch, all validated against the pre-batch snapshot, so merges
 *   run in a second batch after keeps/renames/reclassifies with a fresh baseline version;
 * - reclassifying a Modality to a Tag is refused when a Tag of that name exists, so those
 *   become one `tags` operation per carrier (adding the existing Tag) plus an archive of the Modality;
 * - every decision is one-way and the API cannot reverse vocabulary publications, so the
 *   pre-change snapshot is written to docs/media/plan-backups/<date>/ before anything is sent.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCoachOsEnvironmentFile } from './media-rollout-smoke.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const COACH_OS_ENV_PATH = path.resolve(here, '../tools/coach-os/.env');
const BACKUP_ROOT = path.resolve(here, '../docs/media/plan-backups');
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

/** Decision JSON uses the snapshot term verbatim so baselineValue and term identity match exactly. */
function vocabularyOperation(snapshot, term, decision) {
  return { stableId: term.stableId, field: 'vocabulary', baselineValue: JSON.stringify(term), proposedValue: JSON.stringify({ action: decision.action, term, ...decision.extra }), baselineVersion: snapshot.version };
}

function carriers(snapshot, term) {
  const key = term.type === 'tag' ? 'tags' : 'modalities';
  return snapshot.exercises.filter((exercise) => exercise[key].some((candidate) => candidate.stableId === term.stableId));
}

/** Exact name first; a case-insensitive match only when it is unique, because case-only twins exist. */
function findTerm(snapshot, kind, name) {
  const exact = snapshot.vocabulary.find((term) => term.type === kind && term.name === name);
  if (exact) return exact;
  const loose = snapshot.vocabulary.filter((term) => term.type === kind && normalize(term.name) === normalize(name));
  return loose.length === 1 ? loose[0] : undefined;
}

/**
 * Production refuses keep, rename and reclassify while any other term of the type,
 * in any status including merged or archived, shares the normalized name. A
 * case-only twin therefore can never be kept, even after it is merged away: it
 * has to be renamed to a distinct spelling instead.
 */
function hasNormalizedTwin(snapshot, term, proposedName = term.name) {
  return snapshot.vocabulary.some((other) => other.type === term.type && other.stableId !== term.stableId && normalize(other.name) === normalize(proposedName));
}

/** Resolve the decision file against a snapshot into ordered batches plus a report. */
export function planBatches(snapshot, decisions) {
  const find = (kind, name) => findTerm(snapshot, kind, name);
  const first = []; const second = []; const third = []; const notes = []; const tagAdds = new Map(); // exerciseStableId -> Set(tag stableIds)
  const skip = (d, why) => notes.push(`skip ${d.kind} "${d.name}": ${why}`);
  for (const d of decisions) {
    const term = find(d.kind, d.name);
    if (!term) { skip(d, 'not in the production vocabulary'); continue; }
    if (term.governanceStatus !== 'provisional') { skip(d, `already ${term.governanceStatus}`); continue; }
    const affected = carriers(snapshot, term).length;
    if (d.decision === 'keep') {
      if (hasNormalizedTwin(snapshot, term)) skip(d, 'a case-only twin shares its name; production will not keep it even after the twin is merged. Rename it to a distinct spelling instead');
      else first.push({ op: vocabularyOperation(snapshot, term, { action: 'keep' }), label: `keep ${d.kind} "${term.name}" (${affected} exercises)` });
    }
    else if (d.decision === 'rename') first.push({ op: vocabularyOperation(snapshot, term, { action: 'rename', extra: { name: d.to } }), label: `rename ${d.kind} "${term.name}" → "${d.to}" (${affected})` });
    else if (d.decision === 'archive') first.push({ op: vocabularyOperation(snapshot, term, { action: 'archive' }), label: `archive ${d.kind} "${term.name}" (detaches ${affected})` });
    else if (d.decision === 'reclassify') {
      const targetKind = d.to; const collision = find(targetKind, term.name);
      if (!collision) first.push({ op: vocabularyOperation(snapshot, term, { action: 'reclassify', extra: { targetType: targetKind } }), label: `reclassify ${d.kind} "${term.name}" → ${targetKind} (${affected} carriers move)` });
      else {
        for (const exercise of carriers(snapshot, term)) {
          if (!exercise.tags.some((tag) => tag.stableId === collision.stableId)) { if (!tagAdds.has(exercise.stableId)) tagAdds.set(exercise.stableId, new Set()); tagAdds.get(exercise.stableId).add(collision.stableId); }
        }
        first.push({ op: vocabularyOperation(snapshot, term, { action: 'archive' }), label: `archive ${d.kind} "${term.name}" after adding existing ${targetKind} "${collision.name}" to its ${affected} carriers` });
      }
    } else if (d.decision === 'merge') {
      second.push({ sourceKind: d.kind, sourceName: term.name, targetKind: d.kind, targetName: d.into, label: `merge ${d.kind} "${term.name}" → "${d.into}" (${affected} carriers repointed)` });
    } else skip(d, `unknown decision ${d.decision}`);
  }
  // The baseline is checked against the pre-batch snapshot, but the assignment is
  // validated against the vocabulary after this batch's decisions, so a tag being
  // archived here stays in the baseline and leaves the proposed list.
  const archivedInBatch = new Set(first.filter((item) => item.op.field === 'vocabulary' && JSON.parse(item.op.proposedValue).action === 'archive').map((item) => item.op.stableId));
  for (const [exerciseStableId, tagIds] of tagAdds) {
    const exercise = snapshot.exercises.find((candidate) => candidate.stableId === exerciseStableId);
    const current = exercise.tags.map((tag) => tag.stableId);
    const proposed = [...current.filter((id) => !archivedInBatch.has(id)), ...tagIds];
    first.push({ op: { stableId: exerciseStableId, field: 'tags', baselineValue: JSON.stringify(current), proposedValue: JSON.stringify(proposed), baselineVersion: snapshot.version }, label: `add tag(s) ${[...tagIds].map((id) => snapshot.vocabulary.find((t) => t.stableId === id)?.name).join(', ')} to "${exercise.canonicalName}"` });
  }
  return { first, second, third, notes };
}

/** Merges resolve against the post-first-batch snapshot: targets may have been reclassified or renamed. */
export function mergeOperations(snapshot, merges) {
  const ops = []; const notes = [];
  for (const merge of merges) {
    const source = findTerm(snapshot, merge.sourceKind, merge.sourceName);
    const target = findTerm(snapshot, merge.targetKind, merge.targetName);
    if (!source || source.governanceStatus !== 'provisional') { notes.push(`skip merge "${merge.sourceName}": ${source ? source.governanceStatus : 'missing'}`); continue; }
    if (!target || !['canonical', 'provisional'].includes(target.governanceStatus)) { notes.push(`skip merge "${merge.sourceName}": target "${merge.targetName}" ${target ? target.governanceStatus : 'missing'}`); continue; }
    ops.push({ op: vocabularyOperation(snapshot, source, { action: 'merge', extra: { targetStableId: target.stableId } }), label: merge.label });
  }
  return { ops, notes };
}

function summary(snapshot) {
  const counts = {};
  for (const term of snapshot.vocabulary) { const key = `${term.type}/${term.governanceStatus}`; counts[key] = (counts[key] || 0) + 1; }
  return counts;
}

async function main() {
  const [decisionsPath, ...flags] = process.argv.slice(2);
  if (!decisionsPath) throw new Error('Usage: node scripts/vocabulary-cleanup.mjs <decisions.json> [--execute]');
  const execute = flags.includes('--execute');
  const { decisions } = JSON.parse(readFileSync(decisionsPath, 'utf8'));
  const config = readConfiguration({ ...readCoachOsEnvironmentFile(COACH_OS_ENV_PATH), ...process.env });
  const stamp = new Date().toISOString().slice(0, 10);
  const backupDir = path.join(BACKUP_ROOT, stamp); mkdirSync(backupDir, { recursive: true });

  const snapshot = await fetchSnapshot(config);
  writeFileSync(path.join(backupDir, `library-snapshot-${snapshot.version.slice(0, 12)}.json`), JSON.stringify(snapshot));
  process.stdout.write(`Baseline ${snapshot.version.slice(0, 12)}; vocabulary ${JSON.stringify(summary(snapshot))}\n`);
  const { first, second, third, notes } = planBatches(snapshot, decisions);
  process.stdout.write(`\n## Batch 1 (${first.length} operations)\n`); for (const item of first) process.stdout.write(`  ${item.label}\n`);
  process.stdout.write(`\n## Batch 2 (${second.length} merges, resolved after batch 1)\n`); for (const item of second) process.stdout.write(`  ${item.label}\n`);
  process.stdout.write(`\n## Batch 3 (${third.length} deferred keeps)\n`); for (const item of third) process.stdout.write(`  ${item.label}\n`);
  if (notes.length) { process.stdout.write('\n## Skipped\n'); for (const note of notes) process.stdout.write(`  ${note}\n`); }
  if (!execute) { process.stdout.write('\nDry run. Re-run with --execute to publish both batches.\n'); return; }

  const published = [];
  if (first.length) {
    const result = await publish(config, first.map((item) => item.op));
    published.push(result.publicationId); process.stdout.write(`\n✓ batch 1 published ${result.publicationId}, baseline now ${result.snapshot.version.slice(0, 12)}\n`);
  }
  const after1 = await fetchSnapshot(config);
  const { ops, notes: mergeNotes } = mergeOperations(after1, second);
  for (const note of mergeNotes) process.stdout.write(`  ${note}\n`);
  if (ops.length) {
    const result = await publish(config, ops.map((item) => item.op));
    published.push(result.publicationId); process.stdout.write(`✓ batch 2 published ${result.publicationId} (${ops.length} merges), baseline now ${result.snapshot.version.slice(0, 12)}\n`);
  }
  if (third.length) {
    const after2 = await fetchSnapshot(config);
    const keeps = third.map((item) => findTerm(after2, item.kind, item.name)).filter((term) => term && term.governanceStatus === 'provisional' && !hasNormalizedTwin(after2, term)).map((term) => vocabularyOperation(after2, term, { action: 'keep' }));
    if (keeps.length) { const result = await publish(config, keeps); published.push(result.publicationId); process.stdout.write(`✓ batch 3 published ${result.publicationId} (${keeps.length} keeps)\n`); }
  }
  const final = await fetchSnapshot(config);
  process.stdout.write(`\nFinal vocabulary ${JSON.stringify(summary(final))}\nPublication records: ${published.join(', ')}\nPull the Library Baseline in Coach OS (or run sync:pull) before staging further Library changes.\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; });
}
