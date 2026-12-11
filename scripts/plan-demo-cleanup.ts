#!/usr/bin/env -S node --import tsx
/**
 * Relink or remove name-only Prescriptions that still carry a raw Cloudflare
 * delivery URL in their legacy `demo`, so the asset behind that URL stops being
 * a live plan reference and becomes deletable through `media-cleanup.mjs`.
 *
 *   node --import tsx scripts/plan-demo-cleanup.ts <rules.json>            # dry run
 *   node --import tsx scripts/plan-demo-cleanup.ts <rules.json> --execute  # publish
 *
 * rules.json:
 * {
 *   "providerAssetIds": ["<images id or stream uid>", …],   // selects Prescriptions whose demo names one of these
 *   "plans": {
 *     "<client email>": {
 *       "relink": { "<Prescription name>": "exercise:<id>" },  // set exerciseStableId, drop demo, compose Exercise Media
 *       "remove": ["<Prescription name>", …]                   // drop the Prescription (and a Group it empties)
 *     }
 *   }
 * }
 *
 * Every selected Prescription must match exactly one rule by name, or the run
 * stops before writing. Each plan is backed up as the raw string production
 * returned before anything is posted. Non-selected Prescriptions must survive
 * byte-identical, the result must parse under the publication schema, and the
 * selected provider ids must be gone from the whole plan. Execution goes through
 * POST /api/admin/save-plan (ADR 0028) with the backed-up string as
 * expectedData, so a plan that changed since the read is refused, not
 * overwritten. Each save is read back and compared.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { clientDataSchema } from '../src/lib/planPublication';
import { parseRecognizedCloudflareDeliveryUrl } from '../src/lib/mediaMigration';
import type { ProgramDay, ProgramNode, Prescription } from '../src/lib/programGroups';
import { composableExercises, composePlanMedia } from '../tools/coach-os/src/lib/planMediaPublication';
import { fetchLibrarySnapshot } from '../tools/coach-os/src/lib/libraryApi';
import { readCoachOsEnvironmentFile } from './media-rollout-smoke.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const COACH_OS_ENV_PATH = path.resolve(here, '../tools/coach-os/.env');
const BACKUP_ROOT = path.resolve(here, '../docs/media/plan-backups');

interface PlanRules { relink?: Record<string, string>; remove?: string[] }
interface Rules { providerAssetIds: string[]; plans: Record<string, PlanRules> }

function loadEnvironment() {
  const environment: Record<string, string | undefined> = { ...readCoachOsEnvironmentFile(COACH_OS_ENV_PATH), ...process.env };
  for (const name of ['COACH_OS_LIBRARY_API_URL', 'COACH_OS_SERVICE_ID', 'COACH_OS_SERVICE_SECRET']) {
    if (!environment[name]?.trim()) throw new Error(`${name} is required (tools/coach-os/.env or the environment)`);
    process.env[name] = environment[name];
  }
  const baseUrl = new URL(process.env.COACH_OS_LIBRARY_API_URL!);
  if (baseUrl.protocol !== 'https:') throw new Error('COACH_OS_LIBRARY_API_URL must be https');
  return {
    baseUrl: baseUrl.origin,
    headers: {
      'Content-Type': 'application/json',
      'CF-Access-Client-Id': process.env.COACH_OS_SERVICE_ID!,
      'CF-Access-Client-Secret': process.env.COACH_OS_SERVICE_SECRET!,
    },
  };
}

type Config = ReturnType<typeof loadEnvironment>;

async function readPlan(config: Config, email: string): Promise<string> {
  const response = await fetch(`${config.baseUrl}/api/admin/client-plan?email=${encodeURIComponent(email)}`, { headers: config.headers });
  const payload = await response.json().catch(() => ({})) as { data?: string | null; error?: string };
  if (!response.ok) throw new Error(`client-plan ${email}: HTTP ${response.status} ${payload.error || ''}`);
  if (typeof payload.data !== 'string') throw new Error(`client-plan ${email}: no plan row`);
  return payload.data;
}

/** Publish `data` only if production still holds `expectedData`, the raw string read earlier. */
export async function savePlan(config: Config, email: string, data: string, expectedData: string) {
  const response = await fetch(`${config.baseUrl}/api/admin/save-plan`, { method: 'POST', headers: config.headers, body: JSON.stringify({ email, data, expectedData }) });
  const payload = await response.json().catch(() => ({})) as { error?: string; details?: unknown };
  if (response.status === 409) throw new Error(`save-plan ${email}: the plan changed after this run read it, so nothing was written for this client. Re-run the dry run, then --execute.`);
  if (!response.ok) throw new Error(`save-plan ${email}: HTTP ${response.status} ${payload.error || ''} ${payload.details ? JSON.stringify(payload.details).slice(0, 500) : ''}`);
}

/** Does this Prescription's legacy demo name one of the selected provider assets? */
function selectedBy(prescription: Prescription, ids: Set<string>): boolean {
  const demo = prescription.demo || {};
  const urls = [demo.gif, demo.video, ...(demo.images || [])].filter((value): value is string => typeof value === 'string');
  return urls.some((url) => {
    const recognized = parseRecognizedCloudflareDeliveryUrl(url);
    return recognized !== null && ids.has(recognized.providerAssetId);
  });
}

interface Change { date: string; name: string; action: 'relink' | 'remove'; target?: string }

function rewriteNodes(nodes: ProgramNode[], date: string, rules: PlanRules, ids: Set<string>, changes: Change[], unmatched: string[]): ProgramNode[] {
  const out: ProgramNode[] = [];
  for (const node of nodes) {
    if (node.kind === 'group') {
      const children = rewriteNodes(node.children, date, rules, ids, changes, unmatched);
      if (children.length === 0 && node.children.length > 0) {
        changes.push({ date, name: node.title || '(untitled group)', action: 'remove', target: 'emptied group' });
        continue;
      }
      out.push(children === node.children ? node : { ...node, children });
      continue;
    }
    if (!selectedBy(node, ids)) { out.push(node); continue; }
    const name = node.name.trim();
    const relinkTo = rules.relink?.[name];
    const removeIt = rules.remove?.includes(name);
    if (relinkTo && removeIt) throw new Error(`"${name}" is listed under both relink and remove`);
    if (relinkTo) {
      const { demo: _demo, exerciseMedia: _media, ...rest } = node;
      out.push({ ...rest, exerciseStableId: relinkTo });
      changes.push({ date, name, action: 'relink', target: relinkTo });
    } else if (removeIt) {
      changes.push({ date, name, action: 'remove' });
    } else {
      unmatched.push(`${date} · ${name}`);
      out.push(node);
    }
  }
  return out;
}

function prescriptionsOf(days: ProgramDay[]): Map<string, string> {
  const map = new Map<string, string>();
  const walk = (nodes: ProgramNode[], date: string, trail: string) => {
    nodes.forEach((node, index) => {
      const key = `${date}/${trail}${index}`;
      if (node.kind === 'group') walk(node.children, date, `${key}/`);
      else map.set(node.occurrenceId ? `${date}#${node.occurrenceId}` : key, JSON.stringify(node));
    });
  };
  for (const day of days) walk(day.nodes, day.date, '');
  return map;
}

function containsAnyId(value: string, ids: Set<string>) {
  return [...ids].filter((id) => value.includes(id));
}

async function main() {
  const [rulesPath, ...flags] = process.argv.slice(2);
  if (!rulesPath) throw new Error('Usage: node --import tsx scripts/plan-demo-cleanup.ts <rules.json> [--execute]');
  const execute = flags.includes('--execute');
  const rules = JSON.parse(readFileSync(rulesPath, 'utf8')) as Rules;
  const ids = new Set(rules.providerAssetIds);
  const config = loadEnvironment();
  const stamp = new Date().toISOString().slice(0, 10);
  const backupDir = path.join(BACKUP_ROOT, stamp);
  mkdirSync(backupDir, { recursive: true });

  const snapshot = await fetchLibrarySnapshot();
  const exercises = composableExercises(snapshot.exercises.filter((exercise) => exercise.isActive), snapshot.mediaAssetTypes);
  const byStableId = new Map(exercises.map((exercise) => [exercise.stableId, exercise]));
  for (const plan of Object.values(rules.plans)) {
    for (const [name, target] of Object.entries(plan.relink || {})) {
      const exercise = byStableId.get(target);
      if (!exercise) throw new Error(`relink target ${target} for "${name}" is not an active Exercise in the Library snapshot`);
      if (exercise.media.length === 0) throw new Error(`relink target ${target} (${exercise.canonicalName}) has no Exercise Media; relinking would leave "${name}" without a demo`);
    }
  }

  let blocked = false;
  const prepared: Array<{ email: string; before: string; after: string; changes: Change[] }> = [];
  for (const [email, planRules] of Object.entries(rules.plans)) {
    const before = await readPlan(config, email);
    writeFileSync(path.join(backupDir, `${email}.json`), before);
    const data = JSON.parse(before);
    const parsedBefore = clientDataSchema.safeParse(data);
    if (!parsedBefore.success) throw new Error(`${email}: current plan does not parse under the publication schema; refusing to touch it`);

    const changes: Change[] = []; const unmatched: string[] = [];
    const days: ProgramDay[] = data.trainingPlan;
    let rewritten = days.map((day) => ({ ...day, nodes: rewriteNodes(day.nodes, day.date, planRules, ids, changes, unmatched) }));
    const emptiedDays = rewritten.filter((day, index) => day.nodes.length === 0 && days[index].nodes.length > 0);
    rewritten = rewritten.filter((day) => day.nodes.length > 0 || days.find((d) => d.date === day.date)!.nodes.length === 0);

    // Compose Exercise Media for the relinked Prescriptions only. Running the
    // composer over the whole plan would also refresh every other snapshot
    // against today's Library, which is a routine publish side effect but not
    // what this command is for.
    const relinkedNames = new Set(changes.filter((change) => change.action === 'relink').map((change) => `${change.date}·${change.name}`));
    const composeOne = (node: Prescription, date: string): Prescription => {
      if (!relinkedNames.has(`${date}·${node.name.trim()}`) || !node.exerciseStableId) return node;
      const composed = composePlanMedia({ sessions: [{ date, title: '', nodes: [node] }], exercises });
      return composed.sessions[0].nodes[0] as Prescription;
    };
    const composeNodes = (nodes: ProgramNode[], date: string): ProgramNode[] => nodes.map((node) => (
      node.kind === 'group' ? { ...node, children: composeNodes(node.children, date) } : composeOne(node, date)
    ));
    const composed = { sessions: rewritten.map((day) => ({ ...day, nodes: composeNodes(day.nodes, day.date) })) };
    const afterData = { ...data, trainingPlan: composed.sessions };
    const after = JSON.stringify(afterData);

    // Assertions.
    const problems: string[] = [];
    if (unmatched.length) problems.push(`selected Prescriptions with no rule: ${unmatched.join('; ')}`);
    const leftover = containsAnyId(after, ids);
    if (leftover.length) problems.push(`provider ids still present after rewrite: ${leftover.join(', ')}`);
    const parsedAfter = clientDataSchema.safeParse(afterData);
    if (!parsedAfter.success) problems.push(`rewritten plan fails the publication schema: ${JSON.stringify(parsedAfter.error.issues.slice(0, 3))}`);
    // Every Prescription the rules did not touch must survive byte-identical.
    // Compared as multisets of serialized nodes, so removals shifting siblings
    // do not register as changes.
    const touched = new Set(changes.map((change) => `${change.date}·${change.name}`));
    const untouched = (sessions: ProgramDay[]) => {
      const counts = new Map<string, number>();
      for (const [key, json] of prescriptionsOf(sessions)) {
        const node = JSON.parse(json) as Prescription;
        if (touched.has(`${key.split('#')[0].split('/')[0]}·${node.name.trim()}`)) continue;
        counts.set(json, (counts.get(json) || 0) + 1);
      }
      return counts;
    };
    const beforeCounts = untouched(days); const afterCounts = untouched(composed.sessions);
    let untouchedChanged = 0;
    for (const [json, count] of beforeCounts) if (afterCounts.get(json) !== count) untouchedChanged += 1;
    for (const json of afterCounts.keys()) if (!beforeCounts.has(json)) untouchedChanged += 1;
    if (untouchedChanged) problems.push(`${untouchedChanged} Prescriptions outside the rules changed; aborting`);
    for (const change of changes) {
      if (change.action !== 'relink') continue;
      const day = composed.sessions.find((d) => d.date === change.date)!;
      const linked = JSON.stringify(day).includes(`"exerciseStableId":"${change.target}"`);
      const hasMedia = JSON.stringify(day).includes(`"exerciseMediaStableId"`);
      if (!linked || !hasMedia) problems.push(`${change.date} "${change.name}" did not end up linked with composed media`);
    }

    process.stdout.write(`\n## ${email}  (${before.length} → ${after.length} bytes, backup ${path.relative(process.cwd(), path.join(backupDir, `${email}.json`))})\n`);
    for (const change of changes) process.stdout.write(`  ${change.action === 'relink' ? '↪' : '✂'} ${change.date}  ${change.name}${change.target ? `  → ${change.target}` : ''}\n`);
    if (emptiedDays.length) process.stdout.write(`  ✂ ${emptiedDays.length} session(s) left empty and dropped: ${emptiedDays.map((d) => d.date).join(', ')}\n`);
    if (!changes.length) process.stdout.write('  (no selected Prescriptions)\n');
    for (const problem of problems) process.stdout.write(`  ✗ ${problem}\n`);
    if (problems.length) blocked = true;
    prepared.push({ email, before, after, changes });
  }

  if (blocked) { process.stdout.write('\nAssertions failed; nothing written.\n'); process.exitCode = 1; return; }
  if (!execute) { process.stdout.write('\nDry run. Re-run with --execute to publish through save-plan.\n'); return; }

  for (const plan of prepared) {
    if (!plan.changes.length) continue;
    await savePlan(config, plan.email, plan.after, plan.before);
    const readBack = await readPlan(config, plan.email);
    if (readBack !== plan.after) throw new Error(`${plan.email}: read-back differs from what was saved; inspect before retrying`);
    process.stdout.write(`✓ ${plan.email} published and read back (${plan.changes.length} changes)\n`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack || error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
