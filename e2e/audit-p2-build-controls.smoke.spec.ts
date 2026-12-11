import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { expect, test } from './support/react-browser-test';
import { savePlanFixture } from './support/plan-fixture';
import { serviceIdentity } from './support/service-identity';
import { localDateKey } from '../tools/coach-os/src/lib/dateKeys';

/**
 * Browser verification of the Build behaviour added by the October 2026 P2
 * audit remediation (docs/audit-p2-handoff-2026-10-14.md): grouping refusal and
 * carried instructions (P2-09), straight-set side order, ramp resizing and the
 * "fit rounds" repair (P2-10), nested single-child groups (P2-08), publishing
 * while editing (P2-06/07 follow-up), draft-owned metadata (P2-07) and group
 * rest on the client dashboard (P2-12).
 */

const SHOTS = 'test-results/audit-p2-build-controls';
mkdirSync(SHOTS, { recursive: true });
const shot = (page: Page, name: string) => page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });

test.describe.configure({ timeout: 120_000 });
// Build keeps its scroll inside a fixed-height pane, so a tall viewport is what
// lets one screenshot show a whole day.
test.use({ viewport: { width: 1440, height: 1500 } });

const draftWeek = '2026-08-31'; // a Monday
const serviceHeaders = { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret };
const adminPlanEndpoint = 'http://127.0.0.1:4324/api/admin/save-plan';

// ---------------------------------------------------------------- fixtures

const prescribe = (name: string, extra: Record<string, unknown> = {}) => ({
  kind: 'prescription' as const,
  name,
  perRound: [{ reps: '8', load: '', rpe: '' }],
  uniform: true,
  notes: '',
  ...extra,
});
const ramp = (name: string, rows: Array<{ reps: string; load?: string }>, extra: Record<string, unknown> = {}) => prescribe(name, {
  uniform: false,
  perRound: rows.map((row) => ({ reps: row.reps, load: row.load ?? '', rpe: '' })),
  ...extra,
});
const straight = (child: unknown, extra: Record<string, unknown> = {}) => ({ kind: 'group' as const, rounds: 3, ...extra, children: [child] });
const section = (title: string, children: unknown[], extra: Record<string, unknown> = {}) => ({ kind: 'group' as const, rounds: 1, title, ...extra, children });

const markers = {
  singleSide: { stableId: 'instruction-marker:single-side', label: 'Single side', compactIdentity: { kind: 'text', value: '1S' }, shape: 'capsule', color: 'indigo' },
  alternating: { stableId: 'instruction-marker:alternating', label: 'Alternating', compactIdentity: { kind: 'icon', value: 'ArrowLeftRight' }, shape: 'capsule', color: 'teal' },
  lacticStyle: { stableId: 'instruction-marker:lactic-style', label: 'Lactic style', compactIdentity: { kind: 'icon', value: 'Flame' }, shape: 'capsule', color: 'amber' },
  pulses: { stableId: 'instruction-marker:pulses', label: 'Pulses', compactIdentity: { kind: 'icon', value: 'Activity' }, shape: 'capsule', color: 'violet' },
};

async function seedDraft(request: APIRequestContext, email: string, nodes: unknown[], extra: Record<string, unknown> = {}) {
  await request.delete('/api/draft', { data: { email } });
  const response = await request.post('/api/draft', {
    data: { email, weekStart: draftWeek, weekPlan: [{ date: draftWeek, title: 'Audit day', nodes }], ...extra },
  });
  expect(response.status(), await response.text()).toBe(200);
}

async function putPlan(request: APIRequestContext, email: string, plan: Record<string, unknown>) {
  return savePlanFixture(request, adminPlanEndpoint, {
    headers: serviceHeaders,
    data: { email, data: JSON.stringify({ name: 'Audit Client', email, joined: '2026-01-01', ...plan }) },
  });
}

async function storedPlan(request: APIRequestContext, email: string) {
  const response = await request.get(`http://127.0.0.1:4321/test/client-plan?email=${encodeURIComponent(email)}`);
  expect(response.status(), await response.text()).toBe(200);
  return JSON.parse((await response.json() as { data: string }).data);
}

/**
 * The Worker refuses a first-time ramp/round mismatch, which is the point of
 * P2-10, so a mismatch that is already published (the legacy case) can only be
 * planted underneath it. This writes to the disposable local D1 only.
 */
function plantPublishedPlan(email: string, data: unknown) {
  const root = process.cwd();
  const dir = mkdtempSync(path.join(os.tmpdir(), 'audit-p2-plan-'));
  const file = path.join(dir, 'plant.sql');
  writeFileSync(file, `INSERT OR REPLACE INTO client_plans (email, data, updated_at) VALUES ('${email.replace(/'/g, "''")}', '${JSON.stringify(data).replace(/'/g, "''")}', unixepoch());`);
  execFileSync(path.join(root, 'node_modules/.bin/wrangler'), [
    'd1', 'execute', 'coach-os-db', '--local', '--persist-to', path.join(root, '.e2e-state/d1'), '--file', file, '--yes',
  ], { cwd: root, env: { ...process.env, WRANGLER_LOG: 'error' }, stdio: 'pipe' });
}

// The builder's own notion of "today's" date, so a plan lands on the day Build
// opens on: the browser's local day (#351). The spec's browser and Node share a zone.
function todaysBuildDate(): string {
  return localDateKey(new Date());
}

async function ensureVocabulary(page: Page, request: APIRequestContext) {
  const current = await (await request.get('/api/instruction-vocabulary-changes')).json() as { baselineDefinitions?: unknown[] };
  if (current.baselineDefinitions?.length) return;
  await page.goto('/instruction-vocabulary');
  await page.waitForFunction(() => {
    const island = document.querySelector('astro-island');
    return island && !island.hasAttribute('ssr');
  });
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith('/api/instruction-vocabulary-baseline')),
    page.getByRole('button', { name: 'Pull baseline' }).click(),
  ]);
  expect(response.status(), await response.text()).toBe(200);
}

// ------------------------------------------------------------ page helpers

async function openBuild(page: Page, email: string, day: string | null = 'MON') {
  await page.goto(`/builder/${encodeURIComponent(email)}`);
  await page.waitForFunction(() => {
    const island = document.querySelector('astro-island:has(button[aria-pressed])');
    return island && !island.hasAttribute('ssr');
  });
  await page.getByRole('button', { name: 'Build', exact: true }).click();
  await expect(page.getByPlaceholder('Search Exercises...')).toBeVisible();
  if (day) await page.getByRole('button', { name: new RegExp(`^${day}\\b`, 'i') }).click();
}

const rowOf = (scope: Locator, name: string) =>
  scope.locator('div.rounded-md').filter({ has: scope.page().getByLabel(`Select ${name} to group`) });
const expand = (row: Locator) => row.getByTitle('Expand grid').click();
const rampColumn = (row: Locator, column: number) =>
  row.locator('tbody tr').evaluateAll((rows, c) => rows.map((tr) => (tr.querySelectorAll('input')[c] as HTMLInputElement).value), column);
const sideBadge = /^(Right → Left|Left → Right)$/;
const isDirty = (page: Page) => page.evaluate(() => {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
});

async function saveDraft(page: Page) {
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith('/api/draft') && r.request().method() === 'POST'),
    page.getByRole('button', { name: 'Save Draft' }).click(),
  ]);
  expect(response.status(), await response.text()).toBe(200);
}

const coachNotesButton = (page: Page) => page.getByRole('button', { name: /^Notes from Coach/ });
const coachNotesPanel = (page: Page) => page.getByRole('dialog', { name: 'Notes from Coach' });

async function openCoachNotes(page: Page) {
  await coachNotesButton(page).click();
  const notes = coachNotesPanel(page).getByPlaceholder(/Add persistent notes for the client/);
  await expect(notes).toBeFocused();
  return notes;
}

async function closeCoachNotes(page: Page) {
  await coachNotesPanel(page).getByRole('button', { name: 'Close notes' }).click();
  await expect(coachNotesPanel(page)).toHaveCount(0);
}

async function storedDraft(request: APIRequestContext, email: string) {
  const draft = await (await request.get(`/api/draft?email=${encodeURIComponent(email)}`)).json() as { weekPlan: string; savedAt: number; coachNotes: string | null } | null;
  return draft && { ...draft, week: JSON.parse(draft.weekPlan) as Array<{ date: string; title: string; nodes: any[] }> };
}

async function expectNoErrorOverlay(page: Page) {
  await expect(page.locator('vite-error-overlay')).toHaveCount(0);
}

// -------------------------------------------------- 1. P2-09 grouping refusal

test('P2-09: a side-ordered straight set cannot join a circuit, and the coach is told why', async ({ page, request }) => {
  const email = 'audit-p2-group-side@example.com';
  await seedDraft(request, email, [section('Grouping Lab', [
    straight(prescribe('E2E Split Squat'), { sideOrder: 'right-left' }),
    straight(prescribe('E2E Cable Row')),
  ])]);
  await openBuild(page, email);

  const lab = page.getByRole('region', { name: 'Grouping Lab section' });
  const groupAction = page.getByRole('button', { name: 'Group ×3' });
  await lab.getByRole('checkbox', { name: 'Select E2E Split Squat to group' }).check();
  await lab.getByRole('checkbox', { name: 'Select E2E Cable Row to group' }).check();

  await expect(page.getByText('2 selected')).toBeVisible();
  await expect(groupAction).toBeDisabled();
  const reason = page.getByRole('status').filter({ hasText: 'has a side order (Right then left)' });
  await expect(reason).toBeVisible();
  await expect(reason).toContainText('Clear its side order first');
  await expect(groupAction).toHaveAttribute('title', /side order/);
  await shot(page, '01-group-refused-side-order');

  // Following the advice unblocks it: clear the side order, the reason goes, grouping works.
  await expand(rowOf(lab, 'E2E Split Squat'));
  await lab.getByLabel('Side order').selectOption('');
  await expect(reason).toHaveCount(0);
  await expect(groupAction).toBeEnabled();
  await groupAction.click();
  await expect(lab.getByLabel('Group rounds')).toHaveValue('3');
  await expect(lab.getByLabel('Group rounds')).toHaveCount(1);
  await shot(page, '02-group-after-clearing-side-order');
  await expectNoErrorOverlay(page);
});

test('P2-09: a group-only marker on a straight set refuses grouping, naming the marker', async ({ page, request }) => {
  const email = 'audit-p2-group-marker@example.com';
  await ensureVocabulary(page, request);
  await seedDraft(request, email, [section('Grouping Lab', [
    straight(prescribe('E2E Split Squat'), { markers: [markers.lacticStyle] }),
    straight(prescribe('E2E Cable Row')),
  ])]);
  await openBuild(page, email);

  const lab = page.getByRole('region', { name: 'Grouping Lab section' });
  await lab.getByRole('checkbox', { name: 'Select E2E Split Squat to group' }).check();
  await lab.getByRole('checkbox', { name: 'Select E2E Cable Row to group' }).check();
  await expect(page.getByRole('button', { name: 'Group ×3' })).toBeDisabled();
  const reason = page.getByRole('status').filter({ hasText: 'only applies to a group' });
  await expect(reason).toBeVisible();
  await expect(reason).toContainText('Lactic style');
  await expect(reason).toContainText('E2E Split Squat');
  await shot(page, '03-group-refused-group-only-marker');

  // Removing the marker (the advice) unblocks it.
  await lab.getByRole('button', { name: 'Remove Lactic style from Group' }).click();
  await expect(reason).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Group ×3' })).toBeEnabled();
});

test('P2-09: an unreadable marker catalogue refuses a marked straight set instead of guessing', async ({ page, request }) => {
  const email = 'audit-p2-group-nocatalogue@example.com';
  await seedDraft(request, email, [section('Grouping Lab', [
    straight(prescribe('E2E Split Squat'), { markers: [markers.singleSide] }),
    straight(prescribe('E2E Cable Row')),
  ])]);
  await page.route('**/api/instruction-vocabulary-changes', (route) => route.fulfill({ json: { baselineDefinitions: [], definitions: [], count: 0, changes: [] } }));
  await openBuild(page, email);
  const lab = page.getByRole('region', { name: 'Grouping Lab section' });
  await lab.getByRole('checkbox', { name: 'Select E2E Split Squat to group' }).check();
  await lab.getByRole('checkbox', { name: 'Select E2E Cable Row to group' }).check();
  await expect(page.getByRole('button', { name: 'Group ×3' })).toBeDisabled();
  await expect(page.getByRole('status').filter({ hasText: 'cannot be checked against the marker catalogue' })).toBeVisible();
  await shot(page, '04-group-refused-catalogue-unavailable');
});

test('P2-09: exercise-applicable markers and notes on a straight set move onto the exercise when grouped', async ({ page, request }) => {
  const email = 'audit-p2-group-carry@example.com';
  await ensureVocabulary(page, request);
  await seedDraft(request, email, [section('Grouping Lab', [
    straight(prescribe('E2E Split Squat', { markers: [markers.pulses] }), { notes: 'Wrapper cue from the straight set', markers: [markers.alternating] }),
    straight(prescribe('E2E Cable Row', { notes: 'Own cue' })),
  ])]);
  await openBuild(page, email);

  const lab = page.getByRole('region', { name: 'Grouping Lab section' });
  await expect(lab.getByLabel('Group instruction marker controls').first()).toContainText('Alternating'); // before: on the group
  await shot(page, '05-carry-before');
  await lab.getByRole('checkbox', { name: 'Select E2E Split Squat to group' }).check();
  await lab.getByRole('checkbox', { name: 'Select E2E Cable Row to group' }).check();
  await expect(page.getByRole('status').filter({ hasText: /side order|only applies|cannot be checked/ })).toHaveCount(0);
  const groupAction = page.getByRole('button', { name: 'Group ×3' });
  await expect(groupAction).toBeEnabled();
  await groupAction.click();

  await expect(lab.getByLabel('Group rounds')).toHaveValue('3');
  const squat = rowOf(lab, 'E2E Split Squat');
  await expect(squat.getByLabel('Exercise instruction marker controls')).toContainText('Pulses');
  await expect(squat.getByLabel('Exercise instruction marker controls')).toContainText('Alternating');
  await expect(squat).toContainText('Wrapper cue from the straight set');
  await expect(rowOf(lab, 'E2E Cable Row')).toContainText('Own cue');
  await shot(page, '06-carry-after');

  await saveDraft(page);
  const circuit = (await storedDraft(request, email))!.week[0].nodes[0].children[0];
  expect(circuit).toMatchObject({ kind: 'group', rounds: 3 });
  expect(circuit.markers ?? []).toEqual([]);
  expect(circuit.children[0].name).toBe('E2E Split Squat');
  expect(circuit.children[0].notes).toContain('Wrapper cue from the straight set');
  expect(circuit.children[0].markers.map((m: { stableId: string }) => m.stableId).sort()).toEqual(['instruction-marker:alternating', 'instruction-marker:pulses']);
  expect(circuit.children[1].notes).toBe('Own cue');
  await expectNoErrorOverlay(page);
});

// ------------------------------------------------ 2. straight-set side order

test('a straight set shows its side order on the row and the coach can change and clear it', async ({ page, request }) => {
  const email = 'audit-p2-side-order@example.com';
  await seedDraft(request, email, [section('Side Lab', [
    straight(prescribe('E2E Split Squat'), { sideOrder: 'right-left' }),
    straight(prescribe('E2E Cable Row')),
  ])]);
  await openBuild(page, email);

  const lab = page.getByRole('region', { name: 'Side Lab section' });
  const squat = rowOf(lab, 'E2E Split Squat');
  const row = rowOf(lab, 'E2E Cable Row');
  await expect(squat.getByText('Right → Left', { exact: true })).toBeVisible();
  await expect(squat.getByText('Sides', { exact: true })).toBeVisible(); // the tag says what it is (#226)
  await expect(row.getByText(sideBadge)).toHaveCount(0);
  await shot(page, '07-straight-set-side-order-badge');

  await expand(squat);
  await expect(squat.getByLabel('Side order')).toHaveValue('right-left');
  await squat.getByLabel('Side order').selectOption('left-right');
  await expect(squat.getByText('Left → Right', { exact: true })).toBeVisible();
  await expand(row);
  await row.getByLabel('Side order').selectOption('right-left');
  await expect(row.getByText('Right → Left', { exact: true })).toBeVisible();
  await shot(page, '08-straight-set-side-order-edited');

  await saveDraft(page);
  let nodes = (await storedDraft(request, email))!.week[0].nodes[0].children;
  expect(nodes[0].sideOrder).toBe('left-right');
  expect(nodes[1].sideOrder).toBe('right-left');

  await page.reload();
  await openBuild(page, email, null);
  await page.getByRole('button', { name: /^MON\b/i }).click();
  const reloaded = page.getByRole('region', { name: 'Side Lab section' });
  await expect(rowOf(reloaded, 'E2E Split Squat').getByText('Left → Right', { exact: true })).toBeVisible();
  await expect(rowOf(reloaded, 'E2E Cable Row').getByText('Right → Left', { exact: true })).toBeVisible();

  // Clearing removes the badge and the stored field.
  await expand(rowOf(reloaded, 'E2E Split Squat'));
  await rowOf(reloaded, 'E2E Split Squat').getByLabel('Side order').selectOption('');
  await expect(rowOf(reloaded, 'E2E Split Squat').getByText(sideBadge)).toHaveCount(0);
  await saveDraft(page);
  nodes = (await storedDraft(request, email))!.week[0].nodes[0].children;
  expect(nodes[0].sideOrder).toBeUndefined();
});

// ----------------------------------------------------------- 3. P2-10 rounds

test('P2-10: resizing rounds truncates a ramp, then repeats its final authored round', async ({ page, request }) => {
  const email = 'audit-p2-rounds@example.com';
  await seedDraft(request, email, [
    section('Ramp Lab', [{
      kind: 'group', rounds: 3, children: [
        ramp('E2E Split Squat', [{ reps: '10', load: '100 lb' }, { reps: '8', load: '110 lb' }, { reps: '6', load: '120 lb' }]),
        prescribe('E2E Cable Row'),
      ],
    }]),
    section('Straight Ramp', [straight(ramp('E2E Solo Press', [{ reps: '10' }, { reps: '8' }, { reps: '6' }]))]),
  ]);
  await openBuild(page, email);

  const lab = page.getByRole('region', { name: 'Ramp Lab section' });
  const squat = rowOf(lab, 'E2E Split Squat');
  const rounds = lab.getByLabel('Group rounds');
  await expand(squat);
  expect(await rampColumn(squat, 0)).toEqual(['10', '8', '6']);
  await expect(squat).toContainText('ramps over 3 rounds · 10 → 8 → 6');
  await shot(page, '09-rounds-ramp-3');

  await rounds.fill('2');
  expect(await rampColumn(squat, 0)).toEqual(['10', '8']);
  expect(await rampColumn(squat, 1)).toEqual(['100 lb', '110 lb']);
  await expect(squat).toContainText('ramps over 2 rounds · 10 → 8');
  await expect(squat.getByText('fit rounds', { exact: true })).toHaveCount(0);
  await shot(page, '10-rounds-ramp-2-truncated');

  await rounds.fill('4');
  expect(await rampColumn(squat, 0)).toEqual(['10', '8', '8', '8']);
  expect(await rampColumn(squat, 1)).toEqual(['100 lb', '110 lb', '110 lb', '110 lb']);
  await expect(squat).toContainText('ramps over 4 rounds · 10 → 8 → 8 → 8');
  await expect(squat.getByText('fit rounds', { exact: true })).toHaveCount(0);
  await shot(page, '11-rounds-ramp-4-repeated');

  // A straight set owns its rounds through the row's own "Rounds" field.
  const straightSection = page.getByRole('region', { name: 'Straight Ramp section' });
  const press = rowOf(straightSection, 'E2E Solo Press');
  await expand(press);
  await press.getByLabel('Rounds for E2E Solo Press').fill('5');
  expect(await rampColumn(press, 0)).toEqual(['10', '8', '6', '6', '6']);
  await press.getByLabel('Rounds for E2E Solo Press').fill('2');
  expect(await rampColumn(press, 0)).toEqual(['10', '8']);
  await expect(press).toContainText('2 sets total · varies');

  await saveDraft(page);
  const nodes = (await storedDraft(request, email))!.week[0].nodes;
  const circuit = nodes[0].children[0];
  expect(circuit.rounds).toBe(4);
  expect(circuit.children[0].perRound.map((d: { reps: string }) => d.reps)).toEqual(['10', '8', '8', '8']);
  expect(nodes[1].children[0].rounds).toBe(2);
  expect(nodes[1].children[0].children[0].perRound.map((d: { reps: string }) => d.reps)).toEqual(['10', '8']);
  await expectNoErrorOverlay(page);
});

test('P2-10: a published ramp whose rows do not match its rounds offers "fit rounds", and fitting it publishes', async ({ page, request }) => {
  const email = 'audit-p2-fit@example.com';
  await request.delete('/api/draft', { data: { email } });
  const date = todaysBuildDate();
  const mismatched = {
    name: 'Audit Client', email, joined: '2026-01-01',
    trainingPlan: [{
      date, title: 'Legacy ramp day', nodes: [section('Strength', [{
        kind: 'group', rounds: 3, children: [{
          ...ramp('E2E Split Squat', [{ reps: '10', load: '100 lb' }, { reps: '8', load: '110 lb' }]),
          occurrenceId: 'occurrence:audit-fit',
        }],
      }])],
    }],
  };

  // The Worker itself refuses to publish a *new* mismatch…
  const refused = await putPlan(request, email, mismatched);
  expect(refused.status()).toBe(400);
  expect(await refused.text()).toContain('Each round of a ramp needs exactly one row of detail');
  // …so the already-published legacy shape has to be planted underneath it.
  plantPublishedPlan(email, mismatched);

  await openBuild(page, email, null);
  const strength = page.getByRole('region', { name: 'Strength section' });
  const squat = rowOf(strength, 'E2E Split Squat');
  await expect(squat.getByText('fit rounds', { exact: true })).toBeVisible();
  // Collapsed, the summary says fewer rows are saved than the rounds it counts (#226).
  await expect(squat.getByText('3 sets total · varies · 2 rows saved', { exact: true })).toBeVisible();
  await shot(page, '12-fit-rounds-chip');

  // The tag opens the row, where the fix is (#226).
  await squat.getByRole('button', { name: 'fit rounds' }).click();
  // The grid shows what is saved: the missing third round reads empty rather than a guess.
  expect(await rampColumn(squat, 0)).toEqual(['10', '8', '']);
  const notice = squat.getByRole('status').filter({ hasText: '2 rows saved for 3 rounds' });
  await expect(notice).toContainText('publishing needs one row per round');
  await shot(page, '13-fit-rounds-notice');
  await notice.getByRole('button', { name: /^Fit to 3 rounds/ }).click();

  await expect(notice).toHaveCount(0);
  await expect(squat.getByText('fit rounds', { exact: true })).toHaveCount(0);
  await expect(squat.getByText('3 sets total · varies', { exact: true })).toBeVisible();
  expect(await rampColumn(squat, 0)).toEqual(['10', '8', '8']);
  expect(await rampColumn(squat, 1)).toEqual(['100 lb', '110 lb', '110 lb']);
  await shot(page, '14-fit-rounds-fixed');

  const [publishResponse] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith('/api/publish') && r.request().method() === 'POST'),
    page.getByRole('button', { name: 'Publish to client' }).click(),
  ]);
  expect(publishResponse.status(), await publishResponse.text()).toBe(200);
  await expect(page.getByText(/Published to client!/)).toBeVisible();
  const day = (await storedPlan(request, email)).trainingPlan.find((d: { date: string }) => d.date === date);
  expect(day.nodes[0].children[0].children[0].perRound).toHaveLength(3);
});

test('P2-10: publishing a new ramp/round mismatch from Build shows the Worker\'s 400 message, then fitting it publishes', async ({ page, request }) => {
  const email = 'audit-p2-newmismatch@example.com';
  await seedDraft(request, email, [section('Strength', [straight(
    ramp('E2E Split Squat', [{ reps: '10' }, { reps: '8' }]),
  )])]);
  await openBuild(page, email);

  const strength = page.getByRole('region', { name: 'Strength section' });
  const squat = rowOf(strength, 'E2E Split Squat');
  await expect(squat.getByText('fit rounds', { exact: true })).toBeVisible();

  const [publishResponse] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith('/api/publish') && r.request().method() === 'POST'),
    page.getByRole('button', { name: 'Publish to client' }).click(),
  ]);
  expect(publishResponse.status()).toBe(400);
  const banner = page.getByText(/^Error: Each round of a ramp needs exactly one row of detail/);
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('E2E Split Squat: 2 rows of detail for 3 rounds');
  await expect(banner).toContainText('Strength');
  await expect(page.getByText(/Published to client!/)).toHaveCount(0);
  // The banner sits on its own row above the buttons, which stay one line tall (#226).
  const bannerBox = (await banner.boundingBox())!;
  for (const name of ['Save Draft', 'Publish to client']) {
    const box = (await page.getByRole('button', { name }).boundingBox())!;
    expect(box.y, `${name} below the banner`).toBeGreaterThanOrEqual(bannerBox.y + bannerBox.height);
    expect(box.height, `${name} on one line`).toBeLessThan(44);
  }
  await shot(page, '15-publish-mismatch-error');

  // The error is actionable: fit the ramp and publish again.
  await expand(squat);
  await squat.getByRole('button', { name: /^Fit to 3 rounds/ }).click();
  const [secondResponse] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith('/api/publish') && r.request().method() === 'POST'),
    page.getByRole('button', { name: 'Publish to client' }).click(),
  ]);
  expect(secondResponse.status(), await secondResponse.text()).toBe(200);
  await expect(page.getByText(/Published to client!/)).toBeVisible();
  await expect(page.getByText(/^Error: Each round/)).toHaveCount(0);
  await shot(page, '16-publish-mismatch-fixed');
});

// ------------------------------------------------------------- 4. P2-08

test('P2-08: removing the sibling of a nested straight set leaves the inner group rendering, before and after reload', async ({ page, request }) => {
  const email = 'audit-p2-nested@example.com';
  await seedDraft(request, email, [section('Outer Title', [{
    kind: 'group', rounds: 2, children: [
      straight(prescribe('E2E Split Squat')),
      prescribe('E2E Cable Row'),
    ],
  }])]);
  const consoleErrors: string[] = [];
  page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()); });
  await openBuild(page, email);

  const outer = page.getByRole('region', { name: 'Outer Title section' });
  await expect(rowOf(outer, 'E2E Split Squat')).toBeVisible();
  await expect(rowOf(outer, 'E2E Cable Row')).toBeVisible();
  await shot(page, '17-nested-before-remove');

  await rowOf(outer, 'E2E Cable Row').getByTitle('Remove exercise').click();

  await expect(rowOf(outer, 'E2E Cable Row')).toHaveCount(0);
  await expect(rowOf(outer, 'E2E Split Squat')).toBeVisible();
  await expect(outer.getByLabel('Group rounds')).toHaveValue('2'); // the outer bracket is still a real group
  await expand(rowOf(outer, 'E2E Split Squat'));
  await expect(outer.getByLabel('Rounds for E2E Split Squat')).toHaveValue('3'); // …and the inner keeps its own rounds
  // The group header and the expanded straight set each have Rest and Sides;
  // the straight set's are labelled as its own (#226).
  const squatRow = rowOf(outer, 'E2E Split Squat');
  await expect(squatRow.getByText("This exercise's own sets, repeated inside each group round:")).toBeVisible();
  await expect(squatRow.getByLabel('Rest between sets', { exact: true })).toBeVisible();
  await expect(squatRow.getByLabel('Sides for each set', { exact: true })).toBeVisible();
  await expect(outer.getByLabel('Rest between rounds', { exact: true })).toHaveCount(1); // the group's own
  await expect(outer.getByLabel('Side order', { exact: true })).toHaveCount(1);
  await expectNoErrorOverlay(page);
  await expect(page.getByPlaceholder('Search Exercises...')).toBeVisible();
  await shot(page, '18-nested-after-remove');

  await saveDraft(page);
  await page.reload();
  await openBuild(page, email);
  const reopened = page.getByRole('region', { name: 'Outer Title section' });
  await expect(rowOf(reopened, 'E2E Split Squat')).toBeVisible();
  await expect(reopened.getByLabel('Group rounds')).toHaveValue('2');
  await expectNoErrorOverlay(page);
  await shot(page, '19-nested-after-reload');
  expect(consoleErrors.filter((text) => !/favicon|Failed to load resource/.test(text))).toEqual([]);

  const stored = (await storedDraft(request, email))!.week[0].nodes[0].children;
  expect(stored).toHaveLength(1);
  expect(stored[0].rounds).toBe(2);
  expect(stored[0].children[0].rounds).toBe(3);
});

// --------------------------------------------------- 5. publish while editing

test.describe('publishing while editing', () => {
  const seed = async (request: APIRequestContext, email: string) => {
    await seedDraft(request, email, [section('Hold Lab', [straight(prescribe('E2E Split Squat'))])]);
  };

  /** Hold /api/publish until released; resolves once the request has reached the route. */
  const holdPublish = async (page: Page) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let held = false;
    await page.route('**/api/publish', async (route) => { held = true; await gate; await route.continue(); });
    return { release, arrived: () => expect.poll(() => held).toBe(true) };
  };

  test('a title edit made while the request is held stays on screen and is not published', async ({ page, request }) => {
    const email = 'audit-p2-inflight-edit@example.com';
    await seed(request, email);
    await openBuild(page, email);
    const hold = await holdPublish(page);

    const title = page.getByPlaceholder('Workout Title...');
    await expect(title).toHaveValue('Audit day');
    expect(await isDirty(page)).toBe(false);

    await page.getByRole('button', { name: 'Publish to client' }).click();
    await expect(page.getByRole('button', { name: 'Publishing…' })).toBeDisabled();
    await hold.arrived();
    await title.fill('Edited while publishing');
    await shot(page, '20-publish-held-title-edited');

    hold.release();
    await expect(page.getByText(/Published to client!/)).toBeVisible();
    await expect(title).toHaveValue('Edited while publishing');
    await shot(page, '21-publish-released-title-kept');

    // What reached the client is what the coach clicked, not the later edit.
    const published = (await storedPlan(request, email)).trainingPlan.find((d: { date: string }) => d.date === draftWeek);
    expect(published.title).toBe('Audit day');
  });

  // BUG (found by this spec): the day-title input mutates the day object in place
  // (`next[i].title = value` on a shallow copy of weekPlan), so the `weekPlan`
  // that handlePublish closed over at the click already holds the edit. The
  // publication baseline is then computed from the edited title and the editor
  // reports itself clean: no beforeunload / "Switch clients?" guard, and the
  // unsaved title is silently dropped on the next navigation. Structural edits
  // (next test) build new objects and are tracked correctly.
  test('a title edit made while the request is held still counts as unsaved', async ({ page, request }) => {
    const email = 'audit-p2-inflight-title-dirty@example.com';
    await seed(request, email);
    await openBuild(page, email);
    const hold = await holdPublish(page);

    await page.getByRole('button', { name: 'Publish to client' }).click();
    await hold.arrived();
    await page.getByPlaceholder('Workout Title...').fill('Edited while publishing');
    hold.release();
    await expect(page.getByText(/Published to client!/)).toBeVisible();
    await expect(page.getByPlaceholder('Workout Title...')).toHaveValue('Edited while publishing');
    expect(await isDirty(page), 'editor must report unsaved changes').toBe(true);
  });

  test('a structural edit made while the request is held stays on screen and stays unsaved until saved', async ({ page, request }) => {
    const email = 'audit-p2-inflight-structure@example.com';
    await seed(request, email);
    await openBuild(page, email);
    const hold = await holdPublish(page);

    const lab = page.getByRole('region', { name: 'Hold Lab section' });
    const squat = rowOf(lab, 'E2E Split Squat');
    await expand(squat);
    expect(await isDirty(page)).toBe(false);
    const unsaved = page.getByRole('status').filter({ hasText: 'Unsaved changes' });
    await expect(unsaved).toHaveCount(0);

    await page.getByRole('button', { name: 'Publish to client' }).click();
    await hold.arrived();
    await squat.getByLabel('Rounds for E2E Split Squat').fill('5');
    await shot(page, '26-publish-held-rounds-edited');

    hold.release();
    await expect(page.getByText(/Published to client!/)).toBeVisible();
    await expect(squat.getByLabel('Rounds for E2E Split Squat')).toHaveValue('5');
    expect(await isDirty(page), 'editor must report unsaved changes').toBe(true);
    await expect(unsaved, 'the header shows the unsaved edit (#226)').toBeVisible();
    await shot(page, '27-publish-released-rounds-kept-unsaved');

    const published = (await storedPlan(request, email)).trainingPlan.find((d: { date: string }) => d.date === draftWeek);
    expect(published.nodes[0].children[0].rounds).toBe(3);

    await saveDraft(page);
    expect(await isDirty(page)).toBe(false);
    await expect(unsaved).toHaveCount(0);
    expect((await storedDraft(request, email))!.week[0].nodes[0].children[0].rounds).toBe(5);
  });

  test('a draft saved while the request is held survives the publication and a reload', async ({ page, request }) => {
    const email = 'audit-p2-inflight-draft@example.com';
    await seed(request, email);
    await openBuild(page, email);
    await page.waitForTimeout(1100); // draft tokens are whole seconds; make the save a new one

    const hold = await holdPublish(page);

    await page.getByRole('button', { name: 'Publish to client' }).click();
    await hold.arrived();
    const title = page.getByPlaceholder('Workout Title...');
    await title.fill('Saved during publish');
    await saveDraft(page);
    expect(await isDirty(page)).toBe(false);

    hold.release();
    await expect(page.getByText(/Published to client!/)).toBeVisible();
    await expect(title).toHaveValue('Saved during publish');
    expect(await isDirty(page)).toBe(false); // the saved draft is the saved state
    const draft = await storedDraft(request, email);
    expect(draft, 'the draft saved during the publish request must survive it').not.toBeNull();
    expect(draft!.week[0].title).toBe('Saved during publish');

    await page.reload();
    await openBuild(page, email);
    await expect(page.getByPlaceholder('Workout Title...')).toHaveValue('Saved during publish');
    await expect(page.getByText(/· Draft /)).toBeVisible();
    await shot(page, '22-draft-saved-during-publish-after-reload');
  });

  test('a draft saved after the server published but before the response arrives survives too', async ({ page, request }) => {
    const email = 'audit-p2-inflight-response@example.com';
    await seed(request, email);
    await openBuild(page, email);
    await page.waitForTimeout(1100);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let serverDone!: () => void;
    const processed = new Promise<void>((resolve) => { serverDone = resolve; });
    await page.route('**/api/publish', async (route) => {
      const response = await route.fetch(); // the server has published and consumed the draft
      serverDone();
      await gate;
      await route.fulfill({ response });
    });

    await page.getByRole('button', { name: 'Publish to client' }).click();
    await processed;
    await page.getByPlaceholder('Workout Title...').fill('Saved after server published');
    await saveDraft(page);
    release();
    await expect(page.getByText(/Published to client!/)).toBeVisible();
    await expect(page.getByPlaceholder('Workout Title...')).toHaveValue('Saved after server published');
    expect((await storedDraft(request, email))!.week[0].title).toBe('Saved after server published');

    await page.reload();
    await openBuild(page, email);
    await expect(page.getByPlaceholder('Workout Title...')).toHaveValue('Saved after server published');
  });
});

// ------------------------------------------------------------- 6. P2-07

test('P2-07: draft coach notes win over published ones on reload, including cleared values', async ({ page, request }) => {
  const email = 'audit-p2-metadata@example.com';
  await request.delete('/api/draft', { data: { email } });
  const saved = await putPlan(request, email, { coachNotes: 'Published coach notes', videoUploadUrl: 'https://example.invalid/legacy-video', trainingPlan: [] });
  expect(saved.status(), await saved.text()).toBe(200);

  // The notes live in the header's side panel (#341); check them, then close it.
  const expectNotes = async (page: Page, value: string, replacement?: string) => {
    const notes = await openCoachNotes(page);
    await expect(notes).toHaveValue(value);
    if (replacement !== undefined) await notes.fill(replacement);
    await closeCoachNotes(page);
  };

  await openBuild(page, email);
  await expectNotes(page, 'Published coach notes', 'Draft coach notes');
  await expect(page.getByPlaceholder('Upload URL...')).toHaveCount(0);
  await saveDraft(page);

  await page.reload();
  await openBuild(page, email);
  await expectNotes(page, 'Draft coach notes');
  await shot(page, '23-metadata-draft-values-after-reload');

  // Cleared is a value, not "use the published one".
  await expectNotes(page, 'Draft coach notes', '');
  await saveDraft(page);
  const draft = await storedDraft(request, email);
  expect(draft!.coachNotes).toBe('');

  await page.reload();
  await openBuild(page, email);
  await expectNotes(page, '');
  await shot(page, '24-metadata-cleared-after-reload');

  // The published copy is untouched by drafting.
  const published = await storedPlan(request, email);
  expect(published.coachNotes).toBe('Published coach notes');
  expect(published.videoUploadUrl).toBe('https://example.invalid/legacy-video');

  // The client never sees the retired Upload Videos link, even from a legacy stored value (#340).
  await page.goto(`http://127.0.0.1:4323/dashboard?impersonate=${encodeURIComponent(email)}`);
  await page.waitForFunction(() => { const island = document.querySelector('astro-island[component-url*="WeeklyManager"]'); return island && !island.hasAttribute('ssr'); });
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(page.getByLabel('Upload Videos')).toHaveCount(0);
  await shot(page, '24b-client-no-upload-videos-link');
});

// ----------------------------------------------------- 7. P2-12 client rest

test('P2-12: the client sees group rest once per group, for repeating sections and side-ordered groups', async ({ page, request }) => {
  const email = 'audit-p2-client-rest@example.com';
  const now = new Date();
  const date = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
  const leaf = (name: string, reps: string) => ({
    kind: 'prescription', occurrenceId: `occurrence:${name}`, name, perRound: [{ reps, load: '', rpe: '' }], uniform: true, notes: '',
  });
  const saved = await putPlan(request, email, {
    trainingPlan: [{
      date, title: 'Rest audit session', nodes: [
        { kind: 'group', title: 'Repeat Circuit', rounds: 3, rest: '90 sec', children: [leaf('Goblet squat', '8'), leaf('Cable row', '10')] },
        { kind: 'group', title: 'Side Work', rounds: 1, children: [{ kind: 'group', rounds: 2, sideOrder: 'right-left', rest: '45 sec', children: [leaf('Hip raise', '10')] }] },
        { kind: 'group', title: 'Side Section', rounds: 2, sideOrder: 'left-right', rest: '30 sec', children: [leaf('Split squat', '6')] },
      ],
    }],
  });
  expect(saved.status(), await saved.text()).toBe(200);

  await page.goto(`http://127.0.0.1:4323/dashboard?impersonate=${encodeURIComponent(email)}`);
  await page.waitForFunction(() => { const island = document.querySelector('astro-island[component-url*="WeeklyManager"]'); return island && !island.hasAttribute('ssr'); });

  // Collapsed, a section around a repeating side-ordered group still says it repeats (#226).
  await expect(page.getByRole('button', { name: /^Side Work/ })).toContainText('2 rounds · 1 exercise');
  await expect(page.getByRole('button', { name: /^Side Section/ })).toContainText('2 rounds · 1 exercise');
  await shot(page, '28-client-collapsed-side-sections');

  // The session is an accordion: one section is open at a time, so open each in turn.
  // Group rest is between rounds; in a side-ordered group that is after both sides (#226).
  for (const [title, rest] of [['Repeat Circuit', 'rest 90 sec'], ['Side Work', 'rest 45 sec between rounds, after both sides'], ['Side Section', 'rest 30 sec between rounds, after both sides']]) {
    const toggle = page.getByRole('button', { name: new RegExp(`^${title}`) });
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click(); // the first section starts open
    const region = page.getByRole('region', { name: title });
    await expect(region).toBeVisible();
    await expect(region.getByText(rest), `${rest} once in ${title}`).toHaveCount(1);
    await expect(page.getByText(rest).filter({ visible: true })).toHaveCount(1); // and nowhere else on screen (print markup is hidden)
    await shot(page, `25-client-group-rest-${title.toLowerCase().replace(/ /g, '-')}`);
  }
});

// ------------------------------------------- 8. #341 Notes from Coach panel

test('#341: Notes from Coach edit in a header side panel, stay guarded, and reach the client card', async ({ page, request }) => {
  const email = 'issue-341-coach-notes@example.com';
  const saved = await putPlan(request, email, { coachNotes: '', trainingPlan: [] });
  expect(saved.status(), await saved.text()).toBe(200);
  await seedDraft(request, email, [section('Notes Lab', [straight(prescribe('E2E Split Squat'))])]);
  await openBuild(page, email);

  // No notes card in the Build area; the header button has no marker yet.
  await expect(page.getByText('Persistent Dashboard Notes')).toHaveCount(0);
  await expect(page.getByPlaceholder(/Add persistent notes for the client/)).toHaveCount(0);
  await expect(coachNotesButton(page)).toHaveAccessibleName('Notes from Coach');
  await expect(page.getByTestId('coach-notes-marker')).toHaveCount(0);
  expect(await isDirty(page)).toBe(false);

  const notes = await openCoachNotes(page);
  await notes.fill('Bring **resistance bands** on Thursday.');
  await shot(page, '29-coach-notes-panel');
  expect(await isDirty(page), 'a panel edit counts as unsaved').toBe(true);

  // Escape closes the panel and keeps the edit, still unsaved.
  await page.keyboard.press('Escape');
  await expect(coachNotesPanel(page)).toHaveCount(0);
  await expect(coachNotesButton(page)).toBeFocused();
  await expect(page.getByRole('status').filter({ hasText: 'Unsaved changes' })).toBeVisible();
  await expect(coachNotesButton(page)).toHaveAccessibleName('Notes from Coach (has notes)');
  await expect(page.getByTestId('coach-notes-marker')).toBeVisible();
  expect(await isDirty(page)).toBe(true);

  await saveDraft(page);
  expect((await storedDraft(request, email))!.coachNotes).toBe('Bring **resistance bands** on Thursday.');
  expect(await isDirty(page)).toBe(false);

  const [publishResponse] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith('/api/publish') && r.request().method() === 'POST'),
    page.getByRole('button', { name: 'Publish to client' }).click(),
  ]);
  expect(publishResponse.status(), await publishResponse.text()).toBe(200);
  await expect(page.getByText(/Published to client!/)).toBeVisible();
  expect((await storedPlan(request, email)).coachNotes).toBe('Bring **resistance bands** on Thursday.');

  // The client's Notes from Coach header pill opens a SheetDialog with the published Markdown.
  await page.goto(`http://127.0.0.1:4323/dashboard?impersonate=${encodeURIComponent(email)}`);
  await page.waitForFunction(() => { const island = document.querySelector('astro-island[component-url*="WeeklyManager"]'); return island && !island.hasAttribute('ssr'); });
  await page.getByRole('button', { name: /^Notes from Coach/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Notes from Coach' });
  await expect(dialog).toContainText('Bring resistance bands on Thursday.');
  await expect(dialog.locator('strong')).toHaveText('resistance bands');
  await shot(page, '30-client-notes-card');
});

test('#341: at phone width the Notes from Coach panel covers the screen and closes cleanly', async ({ page, request }) => {
  const email = 'issue-341-coach-notes-phone@example.com';
  const saved = await putPlan(request, email, { coachNotes: 'Published coach notes', trainingPlan: [] });
  expect(saved.status(), await saved.text()).toBe(200);
  await request.delete('/api/draft', { data: { email } });
  // openBuild waits for the Rail search, which phone width hides, so shrink after.
  await openBuild(page, email);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(coachNotesButton(page)).toBeInViewport();
  await expect(page.getByTestId('coach-notes-marker')).toBeVisible();

  const notes = await openCoachNotes(page);
  await expect(notes).toHaveValue('Published coach notes');
  const box = (await coachNotesPanel(page).boundingBox())!;
  expect(box.x).toBe(0);
  expect(box.width).toBe(390);
  expect(box.height).toBe(844);
  await notes.fill('Edited on the phone');
  await shot(page, '31-coach-notes-phone');

  await closeCoachNotes(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  expect(await isDirty(page)).toBe(true);
  await expect(await openCoachNotes(page)).toHaveValue('Edited on the phone');
});
