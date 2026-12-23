import { reviewAndPublish } from './support/review-and-publish';
import { mkdirSync } from 'node:fs';
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';

const clientEmail = 'e2e-client@example.com';
const issueClientEmail = 'issue-158-e2e@example.com';
const issueBuilderClientEmail = encodeURIComponent(issueClientEmail);
const draftWeekStart = '2026-08-31';

const prescribe = (name: string, notes = '') => ({
  kind: 'prescription' as const,
  name,
  perRound: [{ reps: '8', load: '', rpe: '' }],
  uniform: true,
  notes,
});

async function seedDraft(request: APIRequestContext, children: unknown[]) {
  const response = await request.post('/api/draft', {
    data: {
      email: issueClientEmail,
      weekStart: draftWeekStart,
      weekPlan: [{
        date: draftWeekStart,
        title: 'Nested Groups',
        nodes: [{ kind: 'group', rounds: 1, title: 'Main Work', children }],
      }],
      coachNotes: '',
    },
  });
  expect(response.status(), await response.text()).toBe(200);
}

async function waitForClientSpace(page: Page) {
  await page.waitForFunction(() => {
    const island = document.querySelector('astro-island:has(button[aria-pressed])');
    return island && !island.hasAttribute('ssr');
  });
}

async function openBuild(page: Page) {
  await waitForClientSpace(page);
  await page.getByRole('button', { name: 'Build', exact: true }).click();
  await expect(page.getByPlaceholder('Search Exercises...')).toBeVisible();
}

async function chooseDay(page: Page, abbreviation: string) {
  await page.getByRole('button', { name: new RegExp(`^${abbreviation}\\b`, 'i') }).click();
}

async function addNamedSection(page: Page, title: string) {
  await page.getByRole('button', { name: '+ Add section', exact: true }).click();
  const section = page.getByRole('region', { name: 'New Section section' }).last();
  await section.getByRole('textbox').first().fill(title);
  await expect(page.getByRole('region', { name: `${title} section` })).toBeVisible();
}

async function findOnRail(page: Page, exerciseName: string) {
  await page.getByPlaceholder('Search Exercises...').fill(exerciseName);
  const railCard = page.locator('div.group').filter({ hasText: exerciseName }).first();
  await expect(railCard.getByText(exerciseName, { exact: true })).toBeVisible();
  return railCard;
}

async function pullExercise(page: Page, exerciseName: string) {
  await (await findOnRail(page, exerciseName)).getByTitle('Add to workout').click();
}

/**
 * Drag with real pointer moves (dnd-kit waits for 5px of travel) and let go
 * near the top, middle or bottom edge of `to`. `whileOver` runs before release.
 *
 * Call `fitBuildOnScreen` first. dnd-kit auto-scrolls the Build pane while the
 * pointer rests near its edge, so on a short viewport the rows slide under a
 * still pointer between `whileOver` and the release, and the drop lands
 * somewhere else (#308: a row aimed into a circuit dropped below it instead).
 */
/** A viewport tall enough that the Build pane never needs to scroll. */
const fitBuildOnScreen = (page: Page) => page.setViewportSize({ width: 1280, height: 1500 });

async function drag(page: Page, from: Locator, to: Locator, at: 'top' | 'middle' | 'bottom' = 'middle', whileOver?: () => Promise<void>) {
  await from.hover();
  const start = await from.boundingBox();
  if (!start) throw new Error('Drag source must be on screen');
  await page.mouse.down();
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2 + 10, { steps: 4 });
  // Let @dnd-kit/core measure droppable rects on the frame after drag activation.
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const end = await to.boundingBox();
  if (!end) throw new Error('Drag target must be on screen');
  const edgeInset = end.height > 20 ? 8 : 4;
  const y = at === 'top' ? end.y + edgeInset : at === 'bottom' ? end.y + end.height - edgeInset : end.y + end.height / 2;
  await page.mouse.move(end.x + end.width / 2, y, { steps: 12 });
  // Let @dnd-kit/core settle collision detection / `over` before releasing.
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await whileOver?.();
  await page.mouse.up();
  // @dnd-kit/core keeps a capture-phase document click stopper for 50ms in PointerSensor.detach().
  await page.waitForTimeout(60);
}

test('Build wraps two existing sibling Groups in a new parent Group', async ({ page, request }) => {
  await seedDraft(request, [
    {
      kind: 'group', rounds: 2, notes: 'Keep the first pairing crisp.',
      children: [prescribe('E2E Split Squat'), prescribe('E2E Cable Row')],
    },
    {
      kind: 'group', rounds: 4, notes: 'Finish the second pairing strong.',
      children: [prescribe('E2E Cable Row'), prescribe('E2E Split Squat')],
    },
  ]);

  await page.goto(`/builder/${issueBuilderClientEmail}`);
  await openBuild(page);

  const mainWork = page.getByRole('region', { name: 'Main Work section' });
  const groupSelections = mainWork.getByRole('checkbox', { name: 'Select Group to group' });
  await expect(groupSelections).toHaveCount(2);
  await groupSelections.nth(0).check();
  await groupSelections.nth(1).check();
  await page.getByRole('button', { name: 'Group ×3' }).click();

  await expect(page.getByText('2 selected')).toHaveCount(0);
  await expect(mainWork.getByRole('checkbox', { name: 'Select Group to group' })).toHaveCount(3);
  const roundControls = mainWork.getByLabel('Group rounds');
  await expect(roundControls).toHaveCount(3);
  await expect(roundControls.nth(0)).toHaveValue('3');
  await expect(roundControls.nth(1)).toHaveValue('2');
  await expect(roundControls.nth(2)).toHaveValue('4');
  await expect(mainWork.getByText('Keep the first pairing crisp.')).toBeVisible();
  await expect(mainWork.getByText('Finish the second pairing strong.')).toBeVisible();

  const [draftResponse] = await Promise.all([
    page.waitForResponse((response) => response.url().endsWith('/api/draft') && response.request().method() === 'POST'),
    page.getByRole('button', { name: 'Save Draft' }).click(),
  ]);
  expect(draftResponse.status(), await draftResponse.text()).toBe(200);

  const storedDraft = await (await request.get(`/api/draft?email=${encodeURIComponent(issueClientEmail)}`)).json() as { weekPlan: string };
  const storedWeek = JSON.parse(storedDraft.weekPlan);
  expect(storedWeek[0].nodes[0].children).toEqual([{
    kind: 'group',
    rounds: 3,
    children: [
      {
        kind: 'group', rounds: 2, notes: 'Keep the first pairing crisp.',
        children: [prescribe('E2E Split Squat'), prescribe('E2E Cable Row')],
      },
      {
        kind: 'group', rounds: 4, notes: 'Finish the second pairing strong.',
        children: [prescribe('E2E Cable Row'), prescribe('E2E Split Squat')],
      },
    ],
  }]);

  await page.reload();
  await openBuild(page);
  await expect(page.getByRole('region', { name: 'Main Work section' }).getByLabel('Group rounds').nth(0)).toHaveValue('3');
  await expect(page.getByText(/selected$/)).toHaveCount(0);

  await page.getByRole('button', { name: 'Review changes', exact: true }).click();
  const review = page.getByRole('dialog', { name: 'Review changes' });
  await expect(review).toContainText(`${draftWeekStart} · Nested Groups`);
  await review.getByRole('button', { name: 'Keep editing' }).click();
  await expect(review).toHaveCount(0);

  const [publishResponse] = await Promise.all([
    page.waitForResponse((response) => response.url().endsWith('/api/publish') && response.request().method() === 'POST'),
    reviewAndPublish(page),
  ]);
  expect(publishResponse.status(), await publishResponse.text()).toBe(200);

  const storedClient = await (await request.get(`http://127.0.0.1:4321/test/client-plan?email=${encodeURIComponent(issueClientEmail)}`)).json() as { data: string };
  const publishedPlan = JSON.parse(storedClient.data);
  const publishedDay = publishedPlan.trainingPlan.find((day: { date: string }) => day.date === draftWeekStart);
  const publishedOuter = publishedDay.nodes[0].children[0];
  expect(publishedOuter).toMatchObject({
    kind: 'group',
    rounds: 3,
    children: [
      { kind: 'group', rounds: 2, notes: 'Keep the first pairing crisp.' },
      { kind: 'group', rounds: 4, notes: 'Finish the second pairing strong.' },
    ],
  });
});

test('Build says what the client reads on a sided pair inside a superset (#315)', async ({ page, request }) => {
  // Alexis's shape: a sided pair, then two bilateral moves, three rounds. A
  // sided straight set in a one-pass section is not a pass and keeps its badge.
  const response = await request.post('/api/draft', {
    data: {
      email: issueClientEmail,
      weekStart: draftWeekStart,
      weekPlan: [{
        date: draftWeekStart,
        title: 'Sided pair',
        nodes: [
          { kind: 'group', rounds: 1, title: 'Posterior Chain', children: [{ kind: 'group', rounds: 3, children: [
            { kind: 'group', rounds: 1, sideOrder: 'left-right', children: [prescribe('E2E Shoulder Rotation'), prescribe('E2E Prone Hover')] },
            { kind: 'group', rounds: 1, sideOrder: 'right-left', children: [prescribe('E2E Copenhagen')] },
            prescribe('E2E Floor Press'),
          ] }] },
          { kind: 'group', rounds: 1, title: 'Side Work', children: [
            { kind: 'group', rounds: 2, sideOrder: 'right-left', children: [prescribe('E2E Lunge')] },
            prescribe('E2E Plank'),
          ] },
        ],
      }],
      coachNotes: '',
    },
  });
  expect(response.status(), await response.text()).toBe(200);

  await page.goto(`/builder/${issueBuilderClientEmail}`);
  await openBuild(page);

  const chain = page.getByRole('region', { name: 'Posterior Chain section' });
  // The pair, in the dashboard's words (a paragraph, so the side control's options don't match).
  const words = chain.locator('p');
  await expect(words.getByText('Left, then right', { exact: true })).toBeVisible();
  await expect(words.getByText('Do these 2 on your left, then your right.', { exact: true })).toBeVisible();
  // ...and not as a superset of its own: the client never calls it one.
  await expect(chain.getByText('Superset', { exact: true })).toHaveCount(0);
  await expect(chain.getByText('Circuit', { exact: true })).toHaveCount(1);
  // A sided straight set in the same superset is a pass of one.
  const copenhagen = rowOf(chain, 'E2E Copenhagen');
  await expect(copenhagen.locator('p').getByText('Right, then left', { exact: true })).toBeVisible();
  await expect(copenhagen.locator('p').getByText('Do this one on your right, then your left.', { exact: true })).toBeVisible();
  await expect(copenhagen.getByText('Right → Left', { exact: true })).toHaveCount(0);
  // The side control names the order the same way.
  await expect(chain.locator('select option:checked').filter({ hasText: /^Left, then right$/ })).toHaveCount(1);

  const side = page.getByRole('region', { name: 'Side Work section' });
  await expect(rowOf(side, 'E2E Lunge').getByText('Right → Left', { exact: true })).toBeVisible();
  await expect(side.getByText(/^Do (this one|these \d+) on your/)).toHaveCount(0);
  await chain.screenshot({ path: 'test-results/playwright/builder-sided-pass.png' });
});

test('Build wraps a mixed existing-Group and Exercise selection', async ({ page, request }) => {
  await seedDraft(request, [
    {
      kind: 'group', rounds: 5, rest: '60s', notes: 'Keep this pairing together.',
      children: [prescribe('E2E Cable Row'), prescribe('E2E Split Squat')],
    },
    {
      kind: 'group', rounds: 2,
      children: [prescribe('E2E Solo Press', 'Finish with control.')],
    },
  ]);

  await page.goto(`/builder/${issueBuilderClientEmail}`);
  await openBuild(page);

  const mainWork = page.getByRole('region', { name: 'Main Work section' });
  await mainWork.getByRole('checkbox', { name: 'Select Group to group' }).check();
  const groupAction = page.getByRole('button', { name: 'Group ×3' });
  await expect(groupAction).toBeDisabled();
  await expect(groupAction).toHaveAttribute('title', 'Select at least two contiguous sibling items in the same Group');

  await mainWork.getByRole('checkbox', { name: 'Select E2E Solo Press to group' }).check();
  await expect(groupAction).toBeEnabled();
  await groupAction.click();

  await expect(page.getByText('2 selected')).toHaveCount(0);
  const roundControls = mainWork.getByLabel('Group rounds');
  await expect(roundControls).toHaveCount(2);
  await expect(roundControls.nth(0)).toHaveValue('3');
  await expect(roundControls.nth(1)).toHaveValue('5');
  await expect(mainWork.getByLabel('Rounds for E2E Solo Press')).toHaveCount(0);

  const [draftResponse] = await Promise.all([
    page.waitForResponse((response) => response.url().endsWith('/api/draft') && response.request().method() === 'POST'),
    page.getByRole('button', { name: 'Save Draft' }).click(),
  ]);
  expect(draftResponse.status(), await draftResponse.text()).toBe(200);

  const storedDraft = await (await request.get(`/api/draft?email=${encodeURIComponent(issueClientEmail)}`)).json() as { weekPlan: string };
  const storedWeek = JSON.parse(storedDraft.weekPlan);
  expect(storedWeek[0].nodes[0].children).toEqual([{
    kind: 'group',
    rounds: 3,
    children: [
      {
        kind: 'group', rounds: 5, rest: '60s', notes: 'Keep this pairing together.',
        children: [prescribe('E2E Cable Row'), prescribe('E2E Split Squat')],
      },
      prescribe('E2E Solo Press', 'Finish with control.'),
    ],
  }]);
});

test('Build clears positional selections when the active day changes', async ({ page, request }) => {
  await seedDraft(request, [
    { kind: 'group', rounds: 3, children: [prescribe('E2E Solo A')] },
    { kind: 'group', rounds: 3, children: [prescribe('E2E Solo B')] },
  ]);

  await page.goto(`/builder/${issueBuilderClientEmail}`);
  await openBuild(page);
  await page.getByRole('checkbox', { name: 'Select E2E Solo A to group' }).check();
  await expect(page.getByText('1 selected')).toBeVisible();

  await chooseDay(page, 'TUE');
  await expect(page.getByText('1 selected')).toHaveCount(0);
  await chooseDay(page, 'MON');
  await expect(page.getByRole('checkbox', { name: 'Select E2E Solo A to group' })).not.toBeChecked();
});

test('Build clears positional selections after reordering or removing a node', async ({ page, request }) => {
  await seedDraft(request, [
    { kind: 'group', rounds: 3, children: [prescribe('E2E Solo A')] },
    { kind: 'group', rounds: 3, children: [prescribe('E2E Solo B')] },
    { kind: 'group', rounds: 3, children: [prescribe('E2E Solo C')] },
  ]);

  await page.goto(`/builder/${issueBuilderClientEmail}`);
  await openBuild(page);

  const firstSelection = page.getByRole('checkbox', { name: 'Select E2E Solo A to group' });
  await firstSelection.check();
  await firstSelection.locator('..').getByTitle('Move down').click();
  await expect(page.getByText('1 selected')).toHaveCount(0);

  await firstSelection.check();
  await firstSelection.locator('..').getByTitle('Remove exercise').click();
  await expect(page.getByText('1 selected')).toHaveCount(0);
  await expect(page.getByRole('checkbox', { name: 'Select E2E Solo A to group' })).toHaveCount(0);
});

test('Build places Rail exercises by dragging and keeps round ownership on Groups', async ({ page, request }) => {
  await request.delete('/api/draft', { data: { email: clientEmail } });
  await fitBuildOnScreen(page);
  await page.goto(`/builder/${encodeURIComponent(clientEmail)}`);
  await openBuild(page);
  await chooseDay(page, 'MON');

  await addNamedSection(page, 'Warm-up');
  await addNamedSection(page, 'Main Work');
  await expect(page.getByRole('button', { name: /for next Rail pull$/ })).toHaveCount(0);

  const warmup = page.getByRole('region', { name: 'Warm-up section' });
  const mainWork = page.getByRole('region', { name: 'Main Work section' });
  await drag(page, await findOnRail(page, 'E2E Split Squat'), warmup, 'middle', async () => {
    await expect(warmup.getByText('into Warm-up', { exact: true })).toBeVisible();
  });
  await expect(warmup.getByText('E2E Split Squat', { exact: true })).toBeVisible();
  await expect(mainWork.getByText('E2E Split Squat', { exact: true })).toHaveCount(0);

  await warmup.getByTitle('Expand grid').click();
  const straightSetRounds = warmup.getByLabel('Rounds for E2E Split Squat');
  await expect(straightSetRounds).toHaveValue('3');
  await straightSetRounds.fill('4');
  await expect(straightSetRounds).toHaveValue('4');

  const [draftResponse] = await Promise.all([
    page.waitForResponse((response) => response.url().endsWith('/api/draft') && response.request().method() === 'POST'),
    page.getByRole('button', { name: 'Save Draft' }).click(),
  ]);
  expect(draftResponse.status(), await draftResponse.text()).toBe(200);

  await page.reload();
  await openBuild(page);
  const reloadedWarmup = page.getByRole('region', { name: 'Warm-up section' });
  await reloadedWarmup.getByTitle('Expand grid').click();
  await expect(reloadedWarmup.getByLabel('Rounds for E2E Split Squat')).toHaveValue('4');

  // + lands in the last block; the row's grip then carries it to the first.
  await pullExercise(page, 'E2E Cable Row');
  const reloadedMainWork = page.getByRole('region', { name: 'Main Work section' });
  await expect(reloadedMainWork.getByText('E2E Cable Row', { exact: true })).toBeVisible();
  await drag(page, reloadedMainWork.getByRole('button', { name: 'Drag E2E Cable Row' }), reloadedWarmup, 'bottom', async () => {
    await expect(reloadedWarmup.getByText('into Warm-up', { exact: true })).toBeVisible();
  });
  await expect(reloadedMainWork.getByText('E2E Cable Row', { exact: true })).toHaveCount(0);
  await reloadedWarmup.getByTitle('Expand grid').click();
  await expect(reloadedWarmup.getByLabel('Rounds for E2E Cable Row')).toHaveValue('3');
  await expect(reloadedWarmup.getByRole('button', { name: /^View history for / })).toHaveCount(2);

  const groupSelections = reloadedWarmup.getByTitle('Select to group');
  await expect(groupSelections).toHaveCount(2);
  await groupSelections.nth(0).check();
  await groupSelections.nth(1).check();
  await page.getByRole('button', { name: 'Group ×3' }).click();
  await expect(reloadedWarmup.getByLabel('Group rounds')).toHaveValue('3');
  await expect(reloadedWarmup.getByLabel('Rounds for E2E Split Squat')).toHaveCount(0);
  await expect(reloadedWarmup.getByLabel('Rounds for E2E Cable Row')).toHaveCount(0);
  await expect(reloadedWarmup.getByRole('button', { name: /^View history for / })).toHaveCount(2);

  const nestedHistoryAction = reloadedWarmup.getByRole('button', { name: 'View history for E2E Split Squat' });
  await nestedHistoryAction.click();
  const historyPanel = page.getByRole('region', { name: 'History for E2E Split Squat' });
  await expect(historyPanel).toBeVisible();
  // seed-e2e.ts supplies this client's prescribed history under its plain email.
  await expect(historyPanel).toContainText('2026-07-10');
  await expect(historyPanel).toContainText('8 Reps');
  await historyPanel.getByRole('button', { name: 'Close history for E2E Split Squat' }).click();
  await expect(nestedHistoryAction).toBeFocused();
  await expect(reloadedWarmup.getByLabel('Group rounds')).toHaveValue('3');

});

test('Build drags rows to reorder, join a circuit, and leave it, refusing a drop that would change the rest', async ({ page, request }) => {
  await seedDraft(request, [
    { kind: 'group', rounds: 3, children: [prescribe('E2E Solo A')] },
    { kind: 'group', rounds: 3, rest: '60s', children: [prescribe('E2E Pair B'), prescribe('E2E Pair C')] },
    { kind: 'group', rounds: 2, rest: '90s', children: [prescribe('E2E Solo D')] },
  ]);
  await fitBuildOnScreen(page);
  await page.goto(`/builder/${issueBuilderClientEmail}`);
  await openBuild(page);

  const mainWork = page.getByRole('region', { name: 'Main Work section' });
  const order = () => mainWork.getByRole('checkbox').evaluateAll((boxes) =>
    boxes.map((box) => box.getAttribute('aria-label')!.replace(/^Select (E2E )?/, '').replace(/ to group$/, '')));
  const grip = (name: string) => mainWork.getByRole('button', { name: `Drag ${name}` });
  await expect.poll(order).toEqual(['Solo A', 'Group', 'Pair B', 'Pair C', 'Solo D']);

  // Reorder: Solo D goes above Solo A.
  await drag(page, grip('E2E Solo D'), rowOf(mainWork, 'E2E Solo A'), 'top');
  await expect.poll(order).toEqual(['Solo D', 'Solo A', 'Group', 'Pair B', 'Pair C']);

  // Join: Solo A drops under Pair C and becomes the circuit's third exercise.
  await drag(page, grip('E2E Solo A'), rowOf(mainWork, 'E2E Pair C'), 'bottom', async () => {
    await expect(mainWork.getByText('joins Superset · runs ×3', { exact: true })).toBeVisible();
  });
  await expect.poll(order).toEqual(['Solo D', 'Group', 'Pair B', 'Pair C', 'Solo A']);
  await expect(mainWork.getByText('E2E Pair B → E2E Pair C → E2E Solo A, back to back, 3 rounds')).toBeVisible();

  // Refused: Solo D rests 90s and the circuit rests 60s, so it cannot join.
  await drag(page, grip('E2E Solo D'), rowOf(mainWork, 'E2E Pair B'), 'bottom', async () => {
    await expect(mainWork.getByText("can't join", { exact: true })).toBeVisible();
    await expect(mainWork.getByText(/E2E Solo D rests 90s and the Circuit rests 60s/)).toBeVisible();
  });
  await expect.poll(order).toEqual(['Solo D', 'Group', 'Pair B', 'Pair C', 'Solo A']);

  // Leave: Pair B drops below the circuit as its own straight set.
  await drag(page, grip('E2E Pair B'), mainWork, 'bottom');
  await expect.poll(order).toEqual(['Solo D', 'Group', 'Pair C', 'Solo A', 'Pair B']);

  const [draftResponse] = await Promise.all([
    page.waitForResponse((response) => response.url().endsWith('/api/draft') && response.request().method() === 'POST'),
    page.getByRole('button', { name: 'Save Draft' }).click(),
  ]);
  expect(draftResponse.status(), await draftResponse.text()).toBe(200);
  const storedDraft = await (await request.get(`/api/draft?email=${encodeURIComponent(issueClientEmail)}`)).json() as { weekPlan: string };
  expect(JSON.parse(storedDraft.weekPlan)[0].nodes[0].children).toMatchObject([
    { kind: 'group', rounds: 2, rest: '90s', children: [{ name: 'E2E Solo D' }] },
    { kind: 'group', rounds: 3, rest: '60s', children: [{ name: 'E2E Pair C' }, { name: 'E2E Solo A', kind: 'prescription' }] },
    { kind: 'group', rounds: 3, rest: '60s', children: [{ name: 'E2E Pair B' }] },
  ]);
});

test('the Rail keeps a large Library searchable, keyboard accessible and draggable across tab switches', async ({ page }) => {
  const name = (index: number) => `Rail exercise ${String(index).padStart(3, '0')}`;
  const exercises = Array.from({ length: 240 }, (_, id) => ({
    id, name: name(id), stableId: null, aliases: [], modalityTerms: [],
    tagTerms: id % 2 ? [{ name: 'Strength', governanceStatus: 'active' }] : [],
    default_demo_url: id === 1 ? '/rail-demo.svg' : null,
  }));
  await page.route('**/rail-demo.svg', route => route.fulfill({
    contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="80"/>',
  }));
  await page.route('**/api/client-workspace?*', route => route.fulfill({ json: {
    clientEmail, initialExercises: exercises, clientHistory: [], initialData: { name: 'Sample', trainingPlan: [] },
    initialAssignedExercises: [], initialResources: [], publishedWorkouts: [], publishedDates: [],
  } }));
  await page.goto(`/builder/${encodeURIComponent(clientEmail)}?view=build`);
  const rail = page.locator('.build-rail');
  const card = (index: number) => rail.locator('div.group').filter({ hasText: name(index) });
  await expect(card(1)).toBeVisible();
  const mounted = await rail.getByTitle('Add to workout').count();
  expect(mounted).toBeLessThan(exercises.length / 2);

  // Follow the native tab order past the end of the initially mounted rows.
  await card(mounted - 1).getByTitle('Add to workout').focus();
  await page.keyboard.press('Tab');
  await expect(card(mounted).getByTitle('Fix media')).toBeFocused();

  const list = rail.getByRole('list', { name: 'Exercises' });
  await list.evaluate(el => el.scrollTop = 0);
  await card(1).getByTitle('View Demo').click();
  const preview = card(1).getByRole('img');
  await expect(preview).toBeVisible();
  await expect.poll(async () => {
    const image = await preview.boundingBox();
    return (await card(2).boundingBox())!.y >= image!.y + image!.height;
  }).toBe(true);
  await list.evaluate(el => el.scrollTop = el.scrollHeight);
  await expect(card(239)).toBeInViewport();
  await expect(preview).toBeAttached();
  await page.getByRole('button', { name: 'Progress', exact: true }).click();
  await expect(page.locator('.client-progress')).toBeVisible();
  await page.getByRole('button', { name: 'Build', exact: true }).click();
  await expect(card(239)).toBeInViewport();
  await fitBuildOnScreen(page);
  await addNamedSection(page, 'Warm-up');
  const section = page.getByRole('region', { name: 'Warm-up section' });
  await drag(page, card(239), section, 'middle', async () => {
    await list.evaluate(el => el.scrollTop = 0);
    await expect(preview).toBeInViewport();
    await expect(card(239)).toBeAttached();
  });
  await expect(section.getByText(name(239), { exact: true })).toBeVisible();

  await findOnRail(page, name(180));
  await expect(rail.getByTitle('Add to workout')).toHaveCount(1);
});

test('Rail search and opt-in facets compose without legacy modality exclusions', async ({ page, request }) => {
  await request.delete('/api/draft', { data: { email: clientEmail } });
  await page.addInitScript((email) => {
    localStorage.setItem(`excludedModalities_${email}`, JSON.stringify(['Cable', 'Dumbbell']));
  }, clientEmail);
  await page.goto(`/builder/${encodeURIComponent(clientEmail)}`);
  await openBuild(page);

  const search = page.getByPlaceholder('Search Exercises...');
  const splitSquat = page.getByText('E2E Split Squat', { exact: true });
  const cableRow = page.getByText('E2E Cable Row', { exact: true });

  await expect(splitSquat).toBeVisible();
  await expect(cableRow).toBeVisible();
  await expect(page.getByRole('button', { name: 'Name', exact: true })).toHaveCount(0);

  await search.fill('Legs');
  await expect(splitSquat).toHaveCount(0);
  await search.fill('');

  await page.getByTitle('Filter by modality').click();
  await page.getByRole('button', { name: 'Dumbbell', exact: true }).click();
  await expect(splitSquat).toBeVisible();
  await expect(cableRow).toHaveCount(0);

  await page.getByRole('button', { name: 'Cable', exact: true }).click();
  await expect(splitSquat).toBeVisible();
  await expect(cableRow).toBeVisible();

  await page.getByTitle('Filter by tag').click();
  await page.getByRole('button', { name: '#Legs', exact: true }).click();
  await expect(splitSquat).toBeVisible();
  await expect(cableRow).toHaveCount(0);

  await page.getByRole('button', { name: '#Back', exact: true }).click();
  await expect(splitSquat).toBeVisible();
  await expect(cableRow).toBeVisible();

  const modalityHeader = page.getByText('Filter by Modality', { exact: true }).locator('..');
  await modalityHeader.getByRole('button', { name: 'Clear All' }).click();
  await expect(page.getByTitle('Filter by modality')).toContainText('Modality');

  const tagHeader = page.getByText('Filter by Tag', { exact: true }).locator('..');
  await tagHeader.getByRole('button', { name: 'Clear All' }).click();
  await expect(page.getByTitle('Filter by tag')).toContainText('Tag');
  await expect(splitSquat).toBeVisible();
  await expect(cableRow).toBeVisible();
});

// ---------------------------------------------------------------------------
// #279: swap an Exercise in place from the Rail
// ---------------------------------------------------------------------------

const swapEmail = 'issue-279-swap@example.com';
const swapShots = 'test-results/issue-279-swap';

const swapMarkers = {
  lacticStyle: { stableId: 'instruction-marker:lactic-style', label: 'Lactic style', compactIdentity: { kind: 'icon', value: 'Flame' }, shape: 'capsule', color: 'amber' },
  alternating: { stableId: 'instruction-marker:alternating', label: 'Alternating', compactIdentity: { kind: 'icon', value: 'ArrowLeftRight' }, shape: 'capsule', color: 'teal' },
  pulses: { stableId: 'instruction-marker:pulses', label: 'Pulses', compactIdentity: { kind: 'icon', value: 'Activity' }, shape: 'capsule', color: 'violet' },
};

const rowOf = (scope: Locator, name: string) =>
  scope.locator('div.rounded-md').filter({ has: scope.page().getByLabel(`Select ${name} to group`) });
const rampColumn = (row: Locator, column: number) =>
  row.locator('tbody tr').evaluateAll((rows, c) => rows.map((tr) => (tr.querySelectorAll('input')[c] as HTMLInputElement).value), column);
const isDirty = (page: Page) => page.evaluate(() => {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
});

async function ensureVocabulary(page: Page) {
  const current = await (await page.request.get('/api/instruction-vocabulary-changes')).json() as { baselineDefinitions?: unknown[] };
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

test.describe('Swap an Exercise in place from the Rail', () => {
  // Build keeps its scroll inside a fixed-height pane, so a tall viewport is
  // what lets one screenshot show the whole day.
  test.use({ viewport: { width: 1440, height: 1500 } });

  test('swapping a nested-circuit member keeps its slot, ramp, notes and markers', async ({ page, request }) => {
    test.setTimeout(120_000);
    mkdirSync(swapShots, { recursive: true });

    const pressRows = [
      { reps: '10', load: '100 lb', rpe: '' },
      { reps: '8', load: '110 lb', rpe: '' },
      { reps: '6', load: '120 lb', rpe: '' },
    ];
    const seededPress = {
      kind: 'prescription', occurrenceId: 'occ-press', name: 'Seeded Press',
      perRound: pressRows, uniform: false, notes: 'Elbows tucked',
      markers: [swapMarkers.pulses],
      demo: { video: 'https://example.invalid/old-press.mp4' },
    };
    const seededCarry = {
      kind: 'prescription', occurrenceId: 'occ-carry', name: 'Seeded Carry',
      perRound: [{ reps: '40 m', load: '', rpe: '' }], uniform: true, notes: 'Walk tall',
    };
    const seededWarmRow = {
      kind: 'prescription', occurrenceId: 'occ-warm-row', name: 'Seeded Warm Row',
      perRound: [{ reps: '12', load: '', rpe: '' }], uniform: true, notes: '',
    };
    const nestedCircuit = {
      kind: 'group', rounds: 3, rest: '45 sec', sideOrder: 'left-right',
      markers: [swapMarkers.alternating], children: [seededPress, seededCarry],
    };
    const outerCircuit = {
      kind: 'group', rounds: 2, rest: '90 sec', notes: 'Move briskly between stations.',
      markers: [swapMarkers.lacticStyle], children: [seededWarmRow, nestedCircuit],
    };

    await ensureVocabulary(page);
    await request.delete('/api/draft', { data: { email: swapEmail } });
    const seeded = await request.post('/api/draft', {
      data: {
        email: swapEmail,
        weekStart: draftWeekStart,
        weekPlan: [{
          date: draftWeekStart,
          title: 'Swap day',
          nodes: [{ kind: 'group', rounds: 1, title: 'Swap Lab', children: [outerCircuit] }],
        }],
        coachNotes: '',
      },
    });
    expect(seeded.status(), await seeded.text()).toBe(200);

    await page.goto(`/builder/${encodeURIComponent(swapEmail)}`);
    await openBuild(page);
    await chooseDay(page, 'MON');

    const lab = page.getByRole('region', { name: 'Swap Lab section' });
    const swapPress = lab.getByRole('button', { name: 'Swap Seeded Press', exact: true });
    const press = rowOf(lab, 'Seeded Press');
    const swapStatus = page.getByLabel('Rail swap target');
    const swapButtons = lab.getByRole('button', { name: /^Swap / });
    const swapButtonNames = () => swapButtons.evaluateAll((buttons) => buttons.map((button) => button.getAttribute('aria-label')));

    await expect(press).toBeVisible();
    await expect(swapButtons).toHaveCount(3);
    expect(await swapButtonNames()).toEqual(['Swap Seeded Warm Row', 'Swap Seeded Press', 'Swap Seeded Carry']);
    await expect(swapPress).toHaveAttribute('aria-pressed', 'false');
    await expect(swapStatus).toHaveCount(0);
    expect(await isDirty(page)).toBe(false);

    // 1. Choosing Swap carries the row to the Rail.
    await swapPress.click();
    await expect(swapPress).toHaveAttribute('aria-pressed', 'true');
    await expect(swapPress).toHaveAttribute('title', 'Cancel swapping Seeded Press');
    await expect(press).toHaveClass(/border-coach-accent/);
    await expect(press).toHaveClass(/ring-2/);
    await expect(swapStatus).toHaveText('Swap \u201CSeeded Press\u201D \u2192 pick a replacement');

    // 2. Escape cancels and leaves the day untouched.
    await page.keyboard.press('Escape');
    await expect(swapStatus).toHaveCount(0);
    await expect(swapPress).toHaveAttribute('aria-pressed', 'false');
    await expect(press).not.toHaveClass(/ring-2/);
    await expect(page.getByText('Unsaved changes')).toHaveCount(0);
    expect(await isDirty(page)).toBe(false);
    expect(await swapButtonNames()).toEqual(['Swap Seeded Warm Row', 'Swap Seeded Press', 'Swap Seeded Carry']);

    // ...and closing MediaFixDrawer on Escape must close only the drawer and preserve the active swap (#557).
    await swapPress.click();
    await expect(swapStatus).toBeVisible();
    const mediaTrigger = page.locator('button[title="Media details"], button[title="Fix media"]').first();
    await mediaTrigger.click();
    const mediaDrawer = page.getByRole('dialog', { name: /^Media for / });
    await expect(mediaDrawer).toBeVisible();
    await expect(mediaDrawer).toHaveAttribute('aria-modal', 'true');
    await page.keyboard.press('Escape');
    await expect(mediaDrawer).toHaveCount(0);
    await expect(mediaTrigger).toBeFocused();
    await expect(swapStatus).toHaveText('Swap \u201CSeeded Press\u201D \u2192 pick a replacement');
    // A second Escape, now with the drawer closed, cancels the swap.
    await page.keyboard.press('Escape');
    await expect(swapStatus).toHaveCount(0);

    // ...and so does the Rail's own Cancel button.
    await swapPress.click();
    await expect(swapStatus).toBeVisible();
    await swapStatus.locator('..').getByRole('button', { name: 'Cancel' }).click();
    await expect(swapStatus).toHaveCount(0);
    await expect(swapPress).toHaveAttribute('aria-pressed', 'false');
    await expect(page.getByText('Unsaved changes')).toHaveCount(0);
    expect(await isDirty(page)).toBe(false);

    // 3. Start again, find the replacement in the Rail, and swap it in.
    await swapPress.click();
    await expect(swapStatus).toHaveText('Swap \u201CSeeded Press\u201D \u2192 pick a replacement');
    await page.getByPlaceholder('Search Exercises...').fill('E2E Split Squat');
    const railCard = page.locator('div.group').filter({ hasText: 'E2E Split Squat' }).first();
    await expect(railCard.getByText('E2E Split Squat', { exact: true })).toBeVisible();
    await expect(railCard.getByTitle('Add to workout')).toHaveCount(0);
    const swapIn = page.getByRole('button', { name: 'Swap in E2E Split Squat for Seeded Press' });
    await expect(swapIn).toHaveAttribute('title', 'Swap in for Seeded Press');
    await expect(swapIn).toBeVisible();
    await page.screenshot({ path: `${swapShots}/01-swap-state.png`, fullPage: true });
    await swapIn.click();

    // 4. The row now reads the new name, in the same place, with its programming intact.
    const swapped = rowOf(lab, 'E2E Split Squat');
    await expect(swapped).toBeVisible();
    await expect(rowOf(lab, 'Seeded Press')).toHaveCount(0);
    await expect(swapButtons).toHaveCount(3);
    expect(await swapButtonNames()).toEqual(['Swap Seeded Warm Row', 'Swap E2E Split Squat', 'Swap Seeded Carry']);
    await expect(swapStatus).toHaveCount(0);
    await expect(railCard.getByTitle('Add to workout')).toBeVisible();
    await expect(page.getByRole('button', { name: /^Swap in / })).toHaveCount(0);
    await expect(page.getByText('Unsaved changes')).toBeVisible();
    await expect(swapped).not.toHaveClass(/ring-2/);
    await expect(swapped.getByText('Elbows tucked', { exact: true })).toBeVisible();
    await expect(swapped.getByText('ramp', { exact: true })).toBeVisible();
    await expect(swapped).toContainText('ramps over 3 rounds \u00B7 10 \u2192 8 \u2192 6');
    await expect(swapped.getByLabel('Exercise instruction marker controls')).toContainText('Pulses');
    await expect(lab.getByLabel('Group instruction marker controls').first()).toContainText('Lactic style');
    await swapped.getByTitle('Expand grid').click();
    expect(await rampColumn(swapped, 0)).toEqual(['10', '8', '6']);
    expect(await rampColumn(swapped, 1)).toEqual(['100 lb', '110 lb', '120 lb']);
    await expect(swapped.getByPlaceholder('Cues / notes\u2026')).toHaveValue('Elbows tucked');
    await page.screenshot({ path: `${swapShots}/02-after-swap.png`, fullPage: true });

    // 5. The saved draft carries the swap at the exact tree path.
    const [draftResponse] = await Promise.all([
      page.waitForResponse((response) => response.url().endsWith('/api/draft') && response.request().method() === 'POST'),
      page.getByRole('button', { name: 'Save Draft' }).click(),
    ]);
    expect(draftResponse.status(), await draftResponse.text()).toBe(200);
    await expect(page.getByText('Unsaved changes')).toHaveCount(0);
    expect(await isDirty(page)).toBe(false);

    const stored = await (await request.get(`/api/draft?email=${encodeURIComponent(swapEmail)}`)).json() as { weekPlan: string };
    const week = JSON.parse(stored.weekPlan) as Array<{ date: string; nodes: any[] }>;
    // The builder saves the whole week; only Monday carries work.
    const monday = week.find((day) => day.date === draftWeekStart)!;
    expect(monday).toBeTruthy();
    expect(week.filter((day) => day.date !== draftWeekStart).every((day) => day.nodes.length === 0)).toBe(true);
    expect(monday.nodes).toHaveLength(1);
    const [section] = monday.nodes;
    expect(section.children).toHaveLength(1);
    const outer = section.children[0];
    expect(outer).toMatchObject({ kind: 'group', rounds: 2, rest: '90 sec', notes: 'Move briskly between stations.', markers: [swapMarkers.lacticStyle] });
    expect(outer.children).toHaveLength(2);
    expect(outer.children[0]).toMatchObject({ kind: 'prescription', name: 'Seeded Warm Row', occurrenceId: 'occ-warm-row' });
    const nested = outer.children[1];
    expect(nested).toMatchObject({ kind: 'group', rounds: 3, rest: '45 sec', sideOrder: 'left-right', markers: [swapMarkers.alternating] });
    expect(nested.children).toHaveLength(2);

    const [swappedRow, sibling] = nested.children;
    expect(swappedRow.kind).toBe('prescription');
    expect(swappedRow.name).toBe('E2E Split Squat');
    expect(typeof swappedRow.exerciseStableId).toBe('string');
    expect(swappedRow.exerciseStableId.length).toBeGreaterThan(0);
    expect(typeof swappedRow.occurrenceId).toBe('string');
    expect(swappedRow.occurrenceId.length).toBeGreaterThan(0);
    expect(swappedRow.occurrenceId).not.toBe('occ-press');
    expect(swappedRow.perRound).toEqual(pressRows);
    expect(swappedRow.uniform).toBe(false);
    expect(swappedRow.notes).toBe('Elbows tucked');
    expect(swappedRow.markers).toEqual([swapMarkers.pulses]);
    expect(swappedRow.draft).toBeUndefined();
    // The old Exercise's demo is gone; the new Exercise's media took its place.
    expect(swappedRow.demo?.video).toBeUndefined();
    expect(JSON.stringify(swappedRow)).not.toContain('old-press.mp4');
    expect(
      swappedRow.demo?.images?.includes('https://example.invalid/e2e-split-squat.jpg') || swappedRow.exerciseMedia?.length > 0,
      'the new Exercise media is on the row',
    ).toBe(true);

    expect(sibling).toMatchObject({ kind: 'prescription', name: 'Seeded Carry', occurrenceId: 'occ-carry', notes: 'Walk tall', uniform: true });
    expect(sibling.perRound).toEqual(seededCarry.perRound);

    // The saved swap survives a reload, in the same nested slot.
    await page.reload();
    await openBuild(page);
    await chooseDay(page, 'MON');
    const reloadedLab = page.getByRole('region', { name: 'Swap Lab section' });
    await expect(rowOf(reloadedLab, 'E2E Split Squat')).toBeVisible();
    await expect(rowOf(reloadedLab, 'Seeded Press')).toHaveCount(0);
    await expect(reloadedLab.getByRole('button', { name: /^Swap / })).toHaveCount(3);
  });
});

test('Build holds a side-ordered group inside a repeating block at one pass per round (#314)', async ({ page, request }) => {
  await fitBuildOnScreen(page);
  // Alexis's shape as published before #314: a superset ×3 whose sided pair says ×2.
  await seedDraft(request, [{
    kind: 'group', rounds: 3, children: [
      { kind: 'group', rounds: 2, sideOrder: 'left-right', children: [prescribe('Sided Rotations'), prescribe('Sided Hovers')] },
      prescribe('Bilateral Abductions'),
    ],
  }]);
  await page.goto(`/builder/${issueBuilderClientEmail}`);
  await openBuild(page);
  await chooseDay(page, 'MON');

  const main = page.getByRole('region', { name: 'Main Work section' });
  const roundInputs = main.getByLabel('Group rounds', { exact: true });
  await expect(main.getByText('one pass of both sides per round of the block')).toBeVisible();
  await expect(main.getByLabel('Group rounds fixed at 1')).toHaveText('×1');
  // Only the superset's count is editable; the sided pair's is fixed.
  await expect(roundInputs).toHaveCount(1);
  await expect(roundInputs).toHaveValue('3');
  const fix = main.getByRole('button', { name: 'Saved as ×2 · set to 1' });
  await expect(fix).toBeVisible();
  mkdirSync('test-results/issue-314', { recursive: true });
  await page.screenshot({ path: 'test-results/issue-314/01-saved-as-2.png', fullPage: true });

  await fix.click();
  await expect(fix).toHaveCount(0);
  await expect(page.getByText('Unsaved changes')).toBeVisible();
  // Changing the block's count leaves the pair at one pass.
  await roundInputs.fill('4');
  await expect(roundInputs).toHaveValue('4');
  await expect(main.getByLabel('Group rounds fixed at 1')).toHaveText('×1');
  await page.screenshot({ path: 'test-results/issue-314/02-one-pass.png', fullPage: true });

  const [saved] = await Promise.all([
    page.waitForResponse((response) => response.url().endsWith('/api/draft') && response.request().method() === 'POST'),
    page.getByRole('button', { name: 'Save Draft' }).click(),
  ]);
  expect(saved.status(), await saved.text()).toBe(200);
  const stored = await (await request.get(`/api/draft?email=${issueBuilderClientEmail}`)).json() as { weekPlan: string };
  const monday = (JSON.parse(stored.weekPlan) as Array<{ date: string; nodes: any[] }>).find((day) => day.date === draftWeekStart)!;
  const superset = monday.nodes[0].children[0];
  expect(superset).toMatchObject({ kind: 'group', rounds: 4 });
  expect(superset.children[0]).toMatchObject({ kind: 'group', rounds: 1, sideOrder: 'left-right' });
});

test('Build modals open as native <dialog> with Escape, backdrop click, and focus return (#557)', async ({ page, request }) => {
  await fitBuildOnScreen(page);
  await seedDraft(request, [{ kind: 'group', rounds: 3, children: [prescribe('Goblet Squat')] }]);
  await page.goto(`/builder/${issueBuilderClientEmail}`);
  await openBuild(page);
  await chooseDay(page, 'MON');

  // TemplateDialog: Escape dismissal + focus restoration + backdrop click dismissal.
  const loadTemplateBtn = page.getByTitle('Load Template');
  await loadTemplateBtn.click();
  const templateDialog = page.getByRole('dialog', { name: 'Load Template' });
  await expect(templateDialog).toBeVisible();
  await expect(templateDialog).toHaveAttribute('aria-modal', 'true');
  await page.keyboard.press('Escape');
  await expect(templateDialog).toHaveCount(0);
  await expect(loadTemplateBtn).toBeFocused();

  await loadTemplateBtn.click();
  await expect(templateDialog).toBeVisible();
  // Clicking the top-left corner of the viewport hits the <dialog> backdrop outside the centered card.
  await page.mouse.click(4, 4);
  await expect(templateDialog).toHaveCount(0);
  await expect(loadTemplateBtn).toBeFocused();

  // ResourceDialog: Escape dismissal + focus restoration.
  await page.getByRole('button', { name: /Client Resources/ }).click();
  const addResourceBtn = page.getByRole('button', { name: 'Add Resource' });
  await addResourceBtn.click();
  const resourceDialog = page.getByRole('dialog', { name: 'Add New Resource' });
  await expect(resourceDialog).toBeVisible();
  await expect(resourceDialog).toHaveAttribute('aria-modal', 'true');
  await page.keyboard.press('Escape');
  await expect(resourceDialog).toHaveCount(0);
  await expect(addResourceBtn).toBeFocused();
});
