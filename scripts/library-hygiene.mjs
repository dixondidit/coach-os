#!/usr/bin/env node
/**
 * Apply a reviewed Exercise hygiene pass (merges, renames, tag clean-up) through
 * the production Library publication API, from a reviewed decisions file.
 *
 *   node scripts/library-hygiene.mjs --decisions docs/media/exercise-hygiene-2026-10-05.json            # dry run, writes the review document
 *   node scripts/library-hygiene.mjs --decisions docs/media/exercise-hygiene-2026-10-05.json --execute  # publish
 *   node scripts/library-hygiene.mjs --batches renames,tags --execute                                  # only some batches
 *
 * Decisions file: { label, baselineVersion?, notes?: [string],
 *   merges: [{ survivor, survivorName, loser, loserName, primaryDemoSource, why }],
 *   renames: [{ stableId, from, to, why }],
 *   tags: [{ stableId, add: [tagName], why }],
 *   dropTagFromAllCarriers: [tagName], archiveTags: [tagName] }
 *
 * Batches run in this order, each planned against a fresh snapshot because names and
 * Tag assignments change underneath the next one:
 *   1. merges   one `exerciseMerge` per pair. IRREVERSIBLE through the API: the loser goes
 *               inactive and its name becomes an Alias of the survivor.
 *   2. renames  one `canonicalName` per Exercise; the old name becomes an Alias.
 *   3. tags     one `tags` per affected active Exercise: drop the named Tags, add the decided ones.
 *   4. archive  one `vocabulary` archive per Tag, only once no active Exercise carries it.
 *
 * A decision whose recorded state no longer matches production (a name drifted, an Exercise
 * is already merged, a name would collide) is skipped and reported, never force-applied. The
 * dry run plans each later batch against the state the earlier ones would leave, so its
 * review document shows what `--execute` is expected to do; `--execute` re-plans every batch
 * from production. The pre-change snapshot is written to docs/media/plan-backups/<date>/.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCoachOsEnvironmentFile } from './media-rollout-smoke.mjs';

// The function production validates a merge's baseline with. libraryQuality.ts has only
// type imports, so Node's native TypeScript support loads it without a build step.
const { duplicateEvidenceFingerprint } = await import('../src/lib/libraryQuality.ts');

const here = path.dirname(fileURLToPath(import.meta.url));
const COACH_OS_ENV_PATH = path.resolve(here, '../tools/coach-os/.env');
const BACKUP_ROOT = path.resolve(here, '../docs/media/plan-backups');
const OUTPUT_ROOT = path.resolve(here, '../docs/media');
const DEFAULT_DECISIONS_PATH = path.resolve(here, '../docs/media/exercise-hygiene-2026-10-05.json');
const BATCH_LIMIT = 450;
export const BATCH_NAMES = ['merges', 'renames', 'tags', 'archive'];
const LIVE_STATUSES = ['canonical', 'provisional'];
const normalize = (name) => name.trim().toLocaleLowerCase();
const short = (version) => String(version).slice(0, 12);

function readConfiguration(environment) {
  const required = (name) => { const value = environment[name]?.trim(); if (!value) throw new Error(`${name} is required`); return value; };
  const baseUrl = new URL(required('COACH_OS_LIBRARY_API_URL'));
  if (baseUrl.protocol !== 'https:') throw new Error('COACH_OS_LIBRARY_API_URL must be https');
  return { baseUrl: baseUrl.origin, headers: { 'Content-Type': 'application/json', 'CF-Access-Client-Id': required('COACH_OS_SERVICE_ID'), 'CF-Access-Client-Secret': required('COACH_OS_SERVICE_SECRET') } };
}

async function fetchSnapshot(config, fetchImplementation) {
  const response = await fetchImplementation(`${config.baseUrl}/api/admin/library/snapshot`, { headers: config.headers });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`snapshot: HTTP ${response.status} ${payload.error || ''}`);
  return payload;
}

class PublishError extends Error {
  constructor(status, payload) {
    super(`publish: HTTP ${status} ${payload.error || ''} ${payload.code || ''}`.trim());
    this.status = status; this.serverError = payload.error || ''; this.code = payload.code || '';
  }
}

async function publish(config, operations, fetchImplementation) {
  const response = await fetchImplementation(`${config.baseUrl}/api/admin/library/publish`, { method: 'POST', headers: config.headers, body: JSON.stringify({ operations }) });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new PublishError(response.status, payload);
  return payload;
}

/** Exact name first; a case-insensitive match only when it is unique, because case-only twins exist. */
function findTerm(snapshot, type, name, statuses) {
  const candidates = snapshot.vocabulary.filter((term) => term.type === type && (!statuses || statuses.includes(term.governanceStatus)));
  const exact = candidates.find((term) => term.name === name);
  if (exact) return exact;
  const loose = candidates.filter((term) => normalize(term.name) === normalize(name));
  return loose.length === 1 ? loose[0] : undefined;
}

const activeCarriers = (snapshot, term) => snapshot.exercises.filter((exercise) => exercise.isActive && exercise.tags.some((tag) => tag.stableId === term.stableId));
const inactiveCarriers = (snapshot, term) => snapshot.exercises.filter((exercise) => !exercise.isActive && exercise.tags.some((tag) => tag.stableId === term.stableId));
const needsConfirmation = (decision) => /\bCONFIRM\b/.test(decision.why || '');
const prescriptionSummary = (exercise) => `${exercise.historicalPrescriptionCount} Rx${exercise.directAssignmentCount ? ` / ${exercise.directAssignmentCount} assigned` : ''}`;
const describe = (exercise) => `"${exercise.canonicalName}" (${exercise.stableId})`;
const demoUrl = (exercise) => exercise.primaryDemo?.url || null;

/**
 * Merges. Production validates each pair against the pre-batch snapshot, so a pair is
 * only emitted when both sides are still active under the names the decision recorded.
 */
function planMerges(snapshot, decisions) {
  const byId = new Map(snapshot.exercises.map((exercise) => [exercise.stableId, exercise]));
  const operations = []; const labels = []; const rows = []; const skipped = []; const warnings = []; const used = new Set();
  for (const decision of decisions.merges || []) {
    const what = `merge "${decision.loserName}" into "${decision.survivorName}"`;
    const skip = (reason) => skipped.push({ what, reason });
    const survivor = byId.get(decision.survivor); const loser = byId.get(decision.loser);
    if (!survivor || !loser) { skip(`${!survivor ? decision.survivor : decision.loser} is not in the production Library`); continue; }
    if (survivor.stableId === loser.stableId) {
      const lookalikes = snapshot.exercises.filter((exercise) => exercise.stableId !== survivor.stableId && normalize(exercise.canonicalName) === normalize(decision.loserName));
      skip(`survivor and loser are the same Exercise (${survivor.stableId} on both sides of the decision)${lookalikes.length ? `; Exercises named like the loser: ${lookalikes.map((exercise) => `${exercise.stableId} "${exercise.canonicalName}" (${exercise.isActive ? 'active' : 'inactive'})`).join(', ')}` : ''}`);
      continue;
    }
    if (!survivor.isActive || !loser.isActive) { skip(`${!survivor.isActive ? 'survivor' : 'loser'} is no longer active`); continue; }
    if (survivor.canonicalName !== decision.survivorName) { skip(`survivor is now named "${survivor.canonicalName}"`); continue; }
    if (loser.canonicalName !== decision.loserName) { skip(`loser is now named "${loser.canonicalName}"`); continue; }
    if (used.has(survivor.stableId) || used.has(loser.stableId)) { skip('an Exercise in this pair is already part of another merge in this batch'); continue; }
    const source = decision.primaryDemoSource || '';
    if (source && ![survivor.stableId, loser.stableId].includes(source)) { skip('Primary Demo source must be one of the merge pair'); continue; }
    const demosDiffer = Boolean(demoUrl(survivor) && demoUrl(loser) && demoUrl(survivor) !== demoUrl(loser));
    if (demosDiffer && !source) { skip('Conflicting Primary Demos require an explicit source'); continue; }
    const baselineValue = duplicateEvidenceFingerprint(survivor, loser);
    if (!baselineValue) { skip('the pair has no duplicate evidence, so production would refuse the merge'); continue; }
    used.add(survivor.stableId); used.add(loser.stableId);
    operations.push({ stableId: `merge:${loser.stableId}`, field: 'exerciseMerge', baselineValue, proposedValue: { survivorStableId: survivor.stableId, losingStableId: loser.stableId, primaryDemoSourceStableId: source }, baselineVersion: snapshot.version });
    labels.push(`merge ${describe(loser)} into ${describe(survivor)} · ${prescriptionSummary(loser)} → ${prescriptionSummary(survivor)} · ${demosDiffer ? `demos differ, kept from ${source}` : 'same demo'}`);
    rows.push([`${survivor.canonicalName} (${survivor.stableId})`, prescriptionSummary(survivor), `${loser.canonicalName} (${loser.stableId})`, prescriptionSummary(loser), demosDiffer ? 'yes' : 'no', source || '—']);
    if (needsConfirmation(decision)) warnings.push(`merge of "${loser.canonicalName}" into "${survivor.canonicalName}" is marked CONFIRM in the decisions file: ${decision.why}`);
  }
  return { operations, labels, skipped, warnings, table: { columns: ['Survivor', 'Prescriptions', 'Loser', 'Prescriptions', 'Demos differ', 'Primary Demo source'], rows } };
}

/**
 * Renames. Production inserts the old name as an Alias whose normalized form is UNIQUE
 * across every Exercise (trim + lower case, the same normalization used here), and it
 * refuses a Canonical Name that another Exercise already uses.
 */
function planRenames(snapshot, decisions) {
  const byId = new Map(snapshot.exercises.map((exercise) => [exercise.stableId, exercise]));
  const namesByKey = new Map(); const aliasesByKey = new Map();
  for (const exercise of snapshot.exercises) {
    namesByKey.set(normalize(exercise.canonicalName), [...(namesByKey.get(normalize(exercise.canonicalName)) || []), exercise]);
    for (const alias of exercise.aliases) aliasesByKey.set(normalize(alias), [...(aliasesByKey.get(normalize(alias)) || []), exercise]);
  }
  const operations = []; const labels = []; const rows = []; const skipped = []; const warnings = [];
  const claimedNames = new Set(); const claimedAliases = new Set();
  for (const decision of decisions.renames || []) {
    const what = `rename ${decision.stableId} "${decision.from}" → "${decision.to}"`;
    const skip = (reason) => skipped.push({ what, reason });
    const exercise = byId.get(decision.stableId);
    if (!exercise) { skip('not in the production Library'); continue; }
    if (exercise.canonicalName !== decision.from) { skip(exercise.canonicalName === decision.to ? 'already has the new name' : `is now named "${exercise.canonicalName}"`); continue; }
    if (exercise.canonicalName !== exercise.canonicalName.trim()) { skip('its Canonical Name has leading or trailing whitespace; the publish route trims the baseline value, so it can never match'); continue; }
    const from = normalize(decision.from); const to = normalize(decision.to);
    if (!to) { skip('the new name is empty'); continue; }
    const sameName = (namesByKey.get(to) || []).find((other) => other.stableId !== exercise.stableId);
    if (sameName) { skip(`another Exercise already uses that name: ${describe(sameName)}`); continue; }
    const aliasOwner = (aliasesByKey.get(to) || []).find((other) => other.stableId !== exercise.stableId);
    if (aliasOwner) { skip(`the new name is an Alias of another Exercise: ${describe(aliasOwner)}`); continue; }
    if (aliasesByKey.has(from)) { skip(`the old name already exists as an Alias of ${describe(aliasesByKey.get(from)[0])}, and Aliases are unique`); continue; }
    if (claimedNames.has(to)) { skip('another rename in this batch targets the same name'); continue; }
    if (claimedAliases.has(from)) { skip('another rename in this batch leaves the same old name as an Alias'); continue; }
    claimedNames.add(to); claimedAliases.add(from);
    operations.push({ stableId: exercise.stableId, field: 'canonicalName', baselineValue: decision.from, proposedValue: decision.to, baselineVersion: snapshot.version });
    labels.push(`rename ${exercise.stableId} "${decision.from}" → "${decision.to}"`);
    rows.push([exercise.stableId, decision.from, decision.to]);
  }
  return { operations, labels, skipped, warnings, table: { columns: ['Exercise', 'From', 'To'], rows } };
}

/**
 * Tags. One `tags` operation per affected active Exercise: every Tag named in
 * `dropTagFromAllCarriers` comes off, and the decided additions go on. A Tag name that
 * cannot be resolved skips the additions for that Exercise but not the drop, because the
 * drop is its own decision and the final archive waits on every carrier being cleared.
 */
function planTags(snapshot, decisions) {
  const byId = new Map(snapshot.exercises.map((exercise) => [exercise.stableId, exercise]));
  const dropTerms = []; const warnings = [];
  for (const name of decisions.dropTagFromAllCarriers || []) {
    const term = findTerm(snapshot, 'tag', name);
    if (term) dropTerms.push(term); else warnings.push(`dropTagFromAllCarriers: Tag "${name}" is not in the production vocabulary`);
  }
  const dropIds = new Set(dropTerms.map((term) => term.stableId));
  const decided = new Map();
  for (const decision of decisions.tags || []) decided.set(decision.stableId, [...(decided.get(decision.stableId) || []), decision]);
  const targets = snapshot.exercises.filter((exercise) => exercise.isActive && (decided.has(exercise.stableId) || exercise.tags.some((tag) => dropIds.has(tag.stableId))));
  const skipped = []; const operations = []; const labels = []; const rows = [];
  for (const decision of decisions.tags || []) {
    const exercise = byId.get(decision.stableId);
    if (!exercise) skipped.push({ what: `tags for ${decision.stableId}`, reason: 'not in the production Library' });
    else if (!exercise.isActive) skipped.push({ what: `tags for ${describe(exercise)}`, reason: 'not an active Exercise' });
  }
  for (const exercise of targets) {
    const current = exercise.tags.map((tag) => tag.stableId);
    const removed = exercise.tags.filter((tag) => dropIds.has(tag.stableId));
    const additions = []; const unknown = [];
    for (const decision of decided.get(exercise.stableId) || []) {
      for (const name of decision.add || []) {
        const term = findTerm(snapshot, 'tag', name, LIVE_STATUSES);
        if (!term) unknown.push(name); else if (!additions.some((added) => added.stableId === term.stableId)) additions.push(term);
      }
      if (needsConfirmation(decision)) warnings.push(`tags for ${describe(exercise)} are marked CONFIRM in the decisions file: ${decision.why}`);
    }
    if (unknown.length) skipped.push({ what: `tag additions for ${describe(exercise)}`, reason: `unknown Tag ${unknown.map((name) => `"${name}"`).join(', ')}; none of its additions were applied${removed.length ? ', the drop still is' : ''}` });
    const usable = unknown.length ? [] : additions.filter((term) => !dropIds.has(term.stableId));
    if (!unknown.length && additions.length !== usable.length) skipped.push({ what: `tag additions for ${describe(exercise)}`, reason: 'an addition is also a Tag being dropped; skipped it' });
    const kept = current.filter((id) => !dropIds.has(id));
    const proposed = [...kept, ...usable.map((term) => term.stableId).filter((id) => !kept.includes(id))];
    if (JSON.stringify(proposed) === JSON.stringify(current)) {
      if (decided.has(exercise.stableId) && !unknown.length) skipped.push({ what: `tags for ${describe(exercise)}`, reason: 'nothing to change: it already has every Tag to add and carries none to drop' });
      continue;
    }
    const added = usable.filter((term) => !current.includes(term.stableId));
    operations.push({ stableId: exercise.stableId, field: 'tags', baselineValue: JSON.stringify(current), proposedValue: JSON.stringify(proposed), baselineVersion: snapshot.version });
    labels.push(`tags ${describe(exercise)}: ${[...removed.map((tag) => `− ${tag.name}`), ...added.map((term) => `+ ${term.name}`)].join(', ')}`);
    rows.push([`${exercise.canonicalName} (${exercise.stableId})`, exercise.tags.map((tag) => tag.name).join(', ') || '—', proposed.map((id) => snapshot.vocabulary.find((term) => term.stableId === id)?.name || id).join(', ') || '—']);
  }
  return { operations, labels, skipped, warnings, table: { columns: ['Exercise', 'Tags before', 'Tags after'], rows } };
}

/** Archive. Production only archives a canonical Tag once no active Exercise carries it. */
function planArchive(snapshot, decisions) {
  const operations = []; const labels = []; const rows = []; const skipped = []; const warnings = [];
  for (const name of decisions.archiveTags || []) {
    const what = `archive Tag "${name}"`;
    const term = findTerm(snapshot, 'tag', name, LIVE_STATUSES) || findTerm(snapshot, 'tag', name);
    if (!term) { skipped.push({ what, reason: 'not in the production vocabulary' }); continue; }
    if (!LIVE_STATUSES.includes(term.governanceStatus)) { skipped.push({ what, reason: `already ${term.governanceStatus}` }); continue; }
    const carriers = activeCarriers(snapshot, term); const inactive = inactiveCarriers(snapshot, term);
    if (carriers.length) { skipped.push({ what, reason: `still has ${carriers.length} carrier${carriers.length === 1 ? '' : 's'}; run the tags batch first` }); continue; }
    operations.push({ stableId: term.stableId, field: 'vocabulary', baselineValue: JSON.stringify(term), proposedValue: JSON.stringify({ action: 'archive', term }), baselineVersion: snapshot.version });
    labels.push(`archive Tag "${term.name}" (${term.governanceStatus}, 0 active carriers${inactive.length ? `, detaches ${inactive.length} inactive` : ''})`);
    rows.push([term.name, term.governanceStatus, '0', String(inactive.length)]);
  }
  return { operations, labels, skipped, warnings, table: { columns: ['Tag', 'Status', 'Active carriers', 'Inactive carriers detached'], rows } };
}

const PLANNERS = { merges: planMerges, renames: planRenames, tags: planTags, archive: planArchive };

/**
 * A projection of what a batch leaves behind, so the dry run can plan the next batch
 * against it. It mirrors the effects production's statements have on the snapshot; it
 * is an estimate for review, never a baseline. Only the operations this script emits
 * are modelled (exerciseMerge, canonicalName, tags, vocabulary archive).
 */
export function applyOperations(snapshot, operations, { version } = {}) {
  const exercises = snapshot.exercises.map((exercise) => ({ ...exercise }));
  const byId = new Map(exercises.map((exercise) => [exercise.stableId, exercise]));
  let vocabulary = snapshot.vocabulary.map((term) => ({ ...term }));
  const union = (left, right, key) => { const seen = new Set(left.map(key)); return [...left, ...right.filter((item) => !seen.has(key(item)) && seen.add(key(item)))]; };
  for (const operation of operations) {
    if (operation.field === 'exerciseMerge') {
      const survivor = byId.get(operation.proposedValue.survivorStableId); const loser = byId.get(operation.proposedValue.losingStableId);
      const chosen = (operation.proposedValue.primaryDemoSourceStableId && byId.get(operation.proposedValue.primaryDemoSourceStableId)?.primaryDemo) || survivor.primaryDemo || loser.primaryDemo || null;
      survivor.aliases = union(survivor.aliases, [...loser.aliases, loser.canonicalName], normalize);
      survivor.tags = union(survivor.tags, loser.tags, (term) => term.stableId);
      survivor.modalities = union(survivor.modalities, loser.modalities, (term) => term.stableId);
      survivor.primaryDemo = chosen;
      loser.isActive = false; loser.aliases = [];
    } else if (operation.field === 'canonicalName') {
      const exercise = byId.get(operation.stableId);
      exercise.aliases = union(exercise.aliases, [operation.baselineValue], normalize);
      exercise.canonicalName = operation.proposedValue;
    } else if (operation.field === 'tags') {
      byId.get(operation.stableId).tags = JSON.parse(operation.proposedValue).map((stableId) => vocabulary.find((term) => term.stableId === stableId && term.type === 'tag')).filter(Boolean);
    } else if (operation.field === 'vocabulary') {
      const decision = JSON.parse(operation.proposedValue);
      if (decision.action !== 'archive') continue;
      vocabulary = vocabulary.map((term) => term.stableId === decision.term.stableId ? { ...term, governanceStatus: 'archived' } : term);
      for (const exercise of exercises) { exercise.tags = exercise.tags.filter((term) => term.stableId !== decision.term.stableId); exercise.modalities = exercise.modalities.filter((term) => term.stableId !== decision.term.stableId); }
    }
  }
  return { ...snapshot, version: version ?? `${snapshot.version}~projected`, exercises, vocabulary };
}

/**
 * Resolve the decisions against a snapshot into ordered batches plus a report. By default
 * each later batch is planned against the projected result of the earlier ones (its
 * operations then carry a `~projected` baseline version and are for review only); pass
 * `project: false` to plan every requested batch against the snapshot exactly as given.
 */
export function planHygiene(snapshot, decisions, { batches: requested = BATCH_NAMES, project = true } = {}) {
  const batches = []; const skipped = []; const warnings = [];
  if (decisions.baselineVersion && decisions.baselineVersion !== snapshot.version) {
    warnings.push(`Production is at Library Baseline ${short(snapshot.version)}; the decisions were written against ${short(decisions.baselineVersion)}. Every decision is re-checked against current names and state, so this is informational.`);
  }
  let current = snapshot;
  for (const name of BATCH_NAMES.filter((candidate) => requested.includes(candidate))) {
    const planned = PLANNERS[name](current, decisions);
    batches.push({ name, operations: planned.operations, labels: planned.labels, table: planned.table });
    skipped.push(...planned.skipped.map((item) => ({ ...item, batch: name })));
    warnings.push(...planned.warnings);
    if (project) current = applyOperations(current, planned.operations);
  }
  return { batches, skipped, warnings };
}

const cell = (value) => String(value).replaceAll('|', '\\|').replaceAll('\n', ' ');
const table = ({ columns, rows }) => [`| ${columns.map(cell).join(' | ')} |`, `| ${columns.map(() => '---').join(' | ')} |`, ...rows.map((row) => `| ${row.map(cell).join(' | ')} |`)].join('\n');

export function renderReview({ label, snapshot, decisions, plan, generatedAt }) {
  const lines = [`# Exercise hygiene review ${label}`, '', `Production Library Baseline \`${short(snapshot.version)}\` · decisions written against \`${decisions.baselineVersion ? short(decisions.baselineVersion) : 'unknown'}\` · generated ${generatedAt}`, '',
    'Later batches are planned against the state the earlier ones would leave. `--execute` publishes in this order and re-plans each batch from production, so anything that drifts is skipped, not forced.', ''];
  for (const batch of plan.batches) {
    lines.push(`## ${batch.name[0].toUpperCase()}${batch.name.slice(1)} (${batch.operations.length})`, '');
    lines.push(batch.table.rows.length ? table(batch.table) : '_Nothing to do._', '');
  }
  lines.push(`## Skipped (${plan.skipped.length})`, '');
  lines.push(plan.skipped.length ? table({ columns: ['Batch', 'Decision', 'Reason'], rows: plan.skipped.map((item) => [item.batch || '', item.what, item.reason]) }) : '_Nothing was skipped._', '');
  lines.push(`## Warnings (${plan.warnings.length})`, '');
  lines.push(...(plan.warnings.length ? plan.warnings.map((warning) => `- ${warning}`) : ['_None._']), '');
  if (decisions.notes?.length) lines.push('## Notes from the decisions file', '', ...decisions.notes.map((note) => `- ${note}`), '');
  return `${lines.join('\n')}`;
}

function parseArguments(args) {
  const options = { decisions: DEFAULT_DECISIONS_PATH, batches: BATCH_NAMES, execute: false, label: undefined };
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    const value = () => { const next = args[index += 1]; if (next === undefined || next.startsWith('--')) throw new Error(`${flag} needs a value`); return next; };
    if (flag === '--execute') options.execute = true;
    else if (flag === '--decisions') options.decisions = path.resolve(value());
    else if (flag === '--label') options.label = value();
    else if (flag === '--batches') {
      options.batches = value().split(',').map((name) => name.trim()).filter(Boolean);
      const unknown = options.batches.filter((name) => !BATCH_NAMES.includes(name));
      if (unknown.length || !options.batches.length) throw new Error(`--batches takes ${BATCH_NAMES.join(',')}; got ${unknown.join(',') || 'nothing'}`);
    } else throw new Error(`Usage: node scripts/library-hygiene.mjs [--decisions <file>] [--batches ${BATCH_NAMES.join(',')}] [--execute] [--label <x>]`);
  }
  return options;
}

/** The whole command, with its edges (network, clock, disk, output) injectable for tests. */
export async function run(args, {
  fetchImplementation = fetch,
  environment = { ...readCoachOsEnvironmentFile(COACH_OS_ENV_PATH), ...process.env },
  backupRoot = BACKUP_ROOT,
  outputRoot = OUTPUT_ROOT,
  now = () => new Date(),
  stdout = (text) => { process.stdout.write(text); },
} = {}) {
  const options = parseArguments(args);
  const decisions = JSON.parse(readFileSync(options.decisions, 'utf8'));
  const label = options.label || decisions.label || now().toISOString().slice(0, 10);
  const config = readConfiguration(environment);
  const startedAt = now().toISOString();
  const print = (text = '') => stdout(`${text}\n`);

  let snapshot = await fetchSnapshot(config, fetchImplementation);
  const backupDir = path.join(backupRoot, startedAt.slice(0, 10)); mkdirSync(backupDir, { recursive: true });
  writeFileSync(path.join(backupDir, `library-snapshot-${short(snapshot.version)}.json`), JSON.stringify(snapshot));

  const plan = planHygiene(snapshot, decisions, { batches: options.batches });
  print(`Baseline ${short(snapshot.version)} · decisions ${label} · ${options.execute ? 'EXECUTE' : 'dry run'} · ${plan.batches.map((batch) => `${batch.name} ${batch.operations.length}`).join(' · ')}`);
  for (const batch of plan.batches) {
    print(`\n## ${batch.name} (${batch.operations.length} operations)`);
    if (!batch.labels.length) print('  · nothing to do');
    for (const item of batch.labels) print(`  ✓ ${item}`);
  }
  if (plan.skipped.length) { print('\n## Skipped'); for (const item of plan.skipped) print(`  ✗ ${item.what}: ${item.reason}`); }
  if (plan.warnings.length) { print('\n## Warnings'); for (const warning of plan.warnings) print(`  · ${warning}`); }
  if (decisions.notes?.length) { print('\n## Notes'); for (const note of decisions.notes) print(`  · ${note}`); }
  mkdirSync(outputRoot, { recursive: true });
  const reviewPath = path.join(outputRoot, `exercise-hygiene-review-${label}.md`);
  writeFileSync(reviewPath, renderReview({ label, snapshot, decisions, plan, generatedAt: startedAt }));
  print(`\nReview document: ${reviewPath}`);

  if (!options.execute) {
    print(`\nPreview only. Re-run with --execute to publish ${plan.batches.map((batch) => batch.name).join(', ')} in that order; each is re-planned from production, and merges cannot be undone through the API.`);
    return { plan, executed: false };
  }

  const report = { baseUrl: config.baseUrl, label, executed: true, startedAt, batches: [], skipped: [], warnings: [] };
  const names = plan.batches.map((batch) => batch.name);
  for (const [position, name] of names.entries()) {
    // Each batch is planned from what publishing left behind, not from the dry run's projection.
    const live = planHygiene(snapshot, { ...decisions, baselineVersion: undefined }, { batches: [name], project: false });
    const batch = live.batches[0];
    report.skipped.push(...live.skipped); report.warnings.push(...live.warnings.filter((warning) => !report.warnings.includes(warning)));
    if (position > 0) {
      print(`\n${name}: ${batch.operations.length} operations planned from the new baseline ${short(snapshot.version)} (preview projected ${plan.batches[position].operations.length})`);
      for (const item of live.skipped) print(`  ✗ ${item.what}: ${item.reason}`);
    }
    if (!batch.operations.length) { print(`· ${name}: nothing to publish`); report.batches.push({ name, operationCount: 0 }); continue; }
    const publicationIds = [];
    try {
      for (let index = 0; index < batch.operations.length; index += BATCH_LIMIT) {
        const chunk = batch.operations.slice(index, index + BATCH_LIMIT).map((operation) => ({ ...operation, baselineVersion: snapshot.version }));
        const result = await publish(config, chunk, fetchImplementation);
        publicationIds.push(result.publicationId); snapshot = result.snapshot;
        print(`✓ ${name}: published ${result.publicationId} (${chunk.length} operations), baseline now ${short(snapshot.version)}`);
      }
      report.batches.push({ name, operationCount: batch.operations.length, publicationId: publicationIds[0], ...(publicationIds.length > 1 ? { publicationIds } : {}) });
    } catch (error) {
      const detail = error instanceof PublishError ? `${error.serverError}${error.code ? ` (${error.code})` : ''} [HTTP ${error.status}]` : (error instanceof Error ? error.message : String(error));
      print(`✗ ${name}: ${detail}`);
      report.batches.push({ name, operationCount: batch.operations.length, ...(publicationIds.length ? { publicationIds } : {}), error: detail });
      process.exitCode = 1;
      break;
    }
  }
  const reportPath = path.join(outputRoot, `exercise-hygiene-report-${label}.json`);
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  print(`\nReport: ${reportPath}\nPublication records: ${report.batches.flatMap((batch) => batch.publicationIds || (batch.publicationId ? [batch.publicationId] : [])).join(', ') || 'none'}\nPull the Library Baseline in Coach OS (or run sync:pull) before staging further Library changes.`);
  return { plan, executed: true, report };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(process.argv.slice(2)).catch((error) => { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; });
}
