import { mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expect, test, type APIRequestContext, type FrameLocator, type Page } from '@playwright/test';
import { savePlanFixture } from './support/plan-fixture';
import { serviceIdentity } from './support/service-identity';
import { coachDay } from '../tools/coach-os/src/lib/dateKeys';

const TEST_TIME_ZONE = 'America/Chicago';
// Seed "today" in the tenant's configured zone and show the pages in that zone, so the seed and
// the dashboard agree whatever zone the machine runs in (#380).
test.use({ timezoneId: TEST_TIME_ZONE });

const serviceHeaders = { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret };
const snapshotEndpoint = 'http://127.0.0.1:4324/api/admin/library/snapshot';
const publishEndpoint = 'http://127.0.0.1:4324/api/admin/library/publish';
const clientEmail = 'e2e-guide-links@example.com';
const clientName = 'Guide Links E2E Client';
// No other browser spec touches this Exercise, so its Guide Link cannot leak into theirs.
const exerciseName = 'E2E Z Generated 17';

type Snapshot = { version: string; exercises: Array<{ stableId: string; canonicalName: string; guides: string[] }> };

/** Guide Links reach production only through a Library Change Set publication (ADR 0041). */
async function publishGuides(request: APIRequestContext, guides: string[]) {
  const snapshot = await (await request.get(snapshotEndpoint, { headers: serviceHeaders })).json() as Snapshot;
  const exercise = snapshot.exercises.find((candidate) => candidate.canonicalName === exerciseName)!;
  const published = await request.post(publishEndpoint, {
    headers: serviceHeaders,
    data: { stableId: exercise.stableId, field: 'guides', baselineValue: JSON.stringify(exercise.guides), proposedValue: JSON.stringify(guides), baselineVersion: snapshot.version },
  });
  expect(published.status(), await published.text()).toBe(200);
  return exercise.stableId;
}

function rowNamed(scope: Page | FrameLocator, name: string) {
  return scope.locator('[data-exercise-occurrence]').filter({ has: scope.getByRole('heading', { name, exact: true }) });
}

test.afterAll(async ({ request }) => { await publishGuides(request, []); });

test('an Exercise’s Guide Link reaches the client row and the Coach OS preview, resolved live', async ({ page, request }) => {
  const exerciseStableId = await publishGuides(request, ['squat']);
  const today = coachDay(new Date(), TEST_TIME_ZONE);
  const prescription = (occurrenceId: string, name: string, extra: Record<string, unknown> = {}) => ({
    kind: 'prescription', occurrenceId, name, uniform: true, perRound: [{ reps: '8', load: '', rpe: '' }], notes: '', ...extra,
  });
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', {
    headers: serviceHeaders,
    data: { email: clientEmail, data: JSON.stringify({ name: clientName, email: clientEmail, joined: '2026-01-01', trainingPlan: [{
      date: today, title: 'Guide Links workout', nodes: [{ kind: 'group', rounds: 3, title: 'Main', children: [
        prescription('occurrence:guide-identified', 'Guided by identity', { exerciseStableId }),
        // A legacy Prescription carries only the Exercise's name, so no current media
        // reaches it and it has no notes: the Guide alone opens the row.
        prescription('occurrence:guide-legacy', exerciseName.toUpperCase()),
        prescription('occurrence:guide-none', 'Unguided legacy move'),
      ] }],
    }] }) },
  });
  expect(saved.status(), await saved.text()).toBe(200);

  await page.goto(`http://127.0.0.1:4323/dashboard?impersonate=${encodeURIComponent(clientEmail)}`);
  await expect(page.getByRole('heading', { name: 'Guide Links workout' })).toBeVisible();
  await page.waitForFunction(() => {
    const island = document.querySelector('astro-island:has([data-exercise-occurrence])');
    return island && !island.hasAttribute('ssr');
  });
  for (const name of ['Guided by identity', exerciseName.toUpperCase()]) {
    const row = rowNamed(page, name);
    await row.getByRole('button', { name: 'Show details' }).click();
    const link = row.getByRole('link', { name: 'Go deeper: Squat mechanics', exact: true });
    await expect(link).toHaveText('Go deeper: Squat mechanics');
    await expect(link).toHaveAttribute('href', '/dashboard/guides/squat');
  }
  // A row without Guide Links, notes or media renders as before: nothing to open, only its tick (ADR 0045).
  await expect(rowNamed(page, 'Unguided legacy move').getByRole('button')).toHaveCount(1);
  await expect(rowNamed(page, 'Unguided legacy move').getByRole('button', { name: 'Unguided legacy move done' })).toBeVisible();
  await expect(page.getByRole('link', { name: /Go deeper/ })).toHaveCount(2);

  const local = new DatabaseSync(process.env.COACH_OS_DB_PATH!);
  local.prepare("INSERT INTO clients (email, name, status) VALUES (?, ?, 'active') ON CONFLICT(email) DO UPDATE SET name=excluded.name, status='active'").run(clientEmail, clientName);
  local.close();
  await page.goto(`http://127.0.0.1:4322/builder/${encodeURIComponent(clientEmail)}?view=dashboard`);
  const frame = page.frameLocator(`iframe[title="${clientName}'s client dashboard"]`);
  await expect(frame.getByRole('heading', { name: 'Guide Links workout' })).toBeVisible();
  const previewRow = rowNamed(frame, 'Guided by identity');
  await previewRow.getByRole('button', { name: 'Show details' }).click();
  const previewLink = previewRow.getByRole('link', { name: 'Go deeper: Squat mechanics', exact: true });
  await expect(previewLink).toHaveAttribute('href', `/client-dashboard/${encodeURIComponent(clientEmail)}/guides/squat`);
  mkdirSync('test-results/playwright', { recursive: true });
  // The preview frame scrolls inside itself; bring the open row into view so the review image shows the link.
  await previewRow.scrollIntoViewIfNeeded();
  await page.locator('iframe').screenshot({ path: 'test-results/playwright/guide-links-preview.png', style: 'astro-dev-toolbar { display: none; }' });
  await previewLink.click();
  await expect(frame.getByRole('heading', { name: 'Squat mechanics', exact: true })).toBeVisible();
  expect(page.frames()[1].url()).toContain('/guides/squat');
});
