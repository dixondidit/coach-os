import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import type { Group, Prescription, ProgramDay } from '../src/lib/programGroups';

// The Worker's save-plan applies the shared publication rules (#505): a sided
// group inside a repeating block may not carry its own rounds (#314), as Coach
// OS already refused. The real route runs with the Worker's virtual modules
// stubbed and a fake D1 that records whether anything was written.

Object.assign(globalThis as any, { __savePlanEnv: {} });
const stubs: Record<string, string> = {
  'cloudflare:workers': 'export const env = globalThis.__savePlanEnv;',
  'astro:env/server': 'export const CF_ACCESS_LIBRARY_SERVICE_SUB = "";',
};
registerHooks({
  resolve(specifier, context, next) {
    if (!(specifier in stubs)) return next(specifier, context);
    return { url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`, shortCircuit: true };
  },
});

const { PUT: savePlan } = await import('../src/pages/api/admin/save-plan');

const email = 'sided-save-plan@example.test';
const move = (name: string): Prescription => ({ kind: 'prescription', occurrenceId: `occ-${name}`, name, perRound: [{ reps: '10', load: '', rpe: '' }], uniform: true, notes: '' });
/** A 3-round superset whose sided pair carries its own `rounds`. */
const dayOf = (date: string, innerRounds: number): ProgramDay => ({ date, title: 'Sided day', nodes: [{ kind: 'group', rounds: 3, children: [
  { kind: 'group', rounds: innerRounds, sideOrder: 'left-right', children: [move('Rotations'), move('Hovers')] } satisfies Group,
  move('Abductions'),
] } satisfies Group] });
const planData = (trainingPlan: ProgramDay[], coachNotes = '') => JSON.stringify({ name: 'Synthetic Client', email, joined: '2026-10-01', coachNotes, trainingPlan });

async function save(data: string, expectedData: string | null, coachEmail = 'coach@example.com') {
  const batches: unknown[] = [];
  const db = {
    prepare: () => ({ bind: (...values: unknown[]) => values }),
    batch: async (statements: unknown[]) => { batches.push(statements); return [{ success: true, results: [{ email }] }]; },
  };
  (globalThis as any).__savePlanEnv.DB = db;
  (globalThis as any).__savePlanEnv.COACH_EMAIL = coachEmail;
  const context = {
    request: new Request('https://worker.invalid/api/admin/save-plan', { method: 'PUT', body: JSON.stringify({ email, data, expectedData }) }),
    locals: { user: { email: 'coach@example.com' }, cfContext: { waitUntil: () => {} } },
  } as unknown as Parameters<typeof savePlan>[0];
  const response = await savePlan(context);
  return { response, writes: batches.length };
}

test('save-plan refuses a new sided pass with its own rounds inside a repeating block, before writing', async () => {
  const { response, writes } = await save(planData([dayOf('2026-10-22', 2)]), planData([]));
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /side-ordered group.*Rotations.*×2/);
  assert.equal(writes, 0);
});

test('save-plan writes a sided pass of one round, and keeps a published one with rounds loading', async () => {
  const fitted = await save(planData([dayOf('2026-10-22', 1)]), null);
  assert.equal(fitted.response.status, 200, await fitted.response.clone().text());
  assert.equal(fitted.writes, 1);

  // Grandfathered: the published group is unchanged, only the notes moved.
  const published = planData([dayOf('2026-10-15', 2)]);
  const grandfathered = await save(planData([dayOf('2026-10-15', 2)], 'New notes'), published);
  assert.equal(grandfathered.response.status, 200, await grandfathered.response.clone().text());
  assert.equal(grandfathered.writes, 1);
});

test('save-plan reports where a plan breaks the schema', async () => {
  const broken = JSON.stringify({ name: 'Synthetic Client', joined: '2026-10-01', trainingPlan: [{ date: '2026-10-22', nodes: [] }] });
  const { response, writes } = await save(broken, null);
  assert.equal(response.status, 400);
  const payload = await response.json();
  assert.equal(payload.error.startsWith('Schema Validation Failed'), true);
  assert.ok(payload.details);
  assert.equal(writes, 0);

  const unconfigured = await save(planData([dayOf('2026-10-22', 1)]), null, '');
  assert.equal(unconfigured.response.status, 401);
  assert.equal(unconfigured.writes, 0);
});
