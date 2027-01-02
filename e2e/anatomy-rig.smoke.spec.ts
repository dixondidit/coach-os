import type { Page } from '@playwright/test';
import { expect, test } from './support/react-browser-test';
import { anatomyMotion, figureBounds } from './support/anatomy-motion';
import { savePlanFixture } from './support/plan-fixture';
import { serviceIdentity } from './support/service-identity';

const COACH_URL = 'http://127.0.0.1:4322';
const CLIENT_URL = 'http://127.0.0.1:4323';
const ADMIN_URL = 'http://127.0.0.1:4324';

const MOCK_MANIFEST = {
  schema_version: '2.0.0',
  base_figure: 'base.glb',
  muscle_zones: [
    { id: 'quads', label: 'Quads', bone: 'thigh', material: 'mat_quads' },
    { id: 'glutes', label: 'Glutes', bone: 'pelvis', material: 'mat_glutes' },
  ],
  motions: [
    {
      id: 'kettlebell-goblet-squat',
      name: 'Kettlebell Goblet Squat',
      description: 'Controlled torso-upright squat.',
      glb: 'motions/kettlebell-goblet-squat.glb',
      fps: 30,
      duration_s: 2,
      loop: true,
      recommended_views: ['three_quarter', 'front'],
      muscles: { primary: ['quads'], secondary: ['glutes'] },
      phases: [
        { t: 0, label: 'Start', cue: 'Tall torso', active_muscles: { primary: ['quads'], secondary: [] } },
        { t: 1, label: 'Bottom', cue: 'Crease below knee', active_muscles: { primary: ['quads', 'glutes'], secondary: [] } },
      ],
    },
    {
      id: 'barbell-romanian-deadlift',
      name: 'Barbell Romanian Deadlift',
      description: 'Hinge pattern keeping bar close.',
      glb: 'motions/barbell-romanian-deadlift.glb',
      fps: 30,
      duration_s: 2,
      loop: true,
      recommended_views: ['side_right'],
      muscles: { primary: ['glutes'], secondary: [] },
      phases: [
        { t: 0, label: 'Top', cue: 'Stack ribs', active_muscles: { primary: ['glutes'], secondary: [] } },
        { t: 1, label: 'Bottom', cue: 'Push hips back', active_muscles: { primary: ['glutes'], secondary: [] } },
      ],
    },
    {
      id: 'bulgarian-split-squat',
      name: 'Bulgarian Split Squat',
      description: 'Single-leg knee flexion pattern.',
      glb: 'motions/bulgarian-split-squat.glb',
      fps: 30,
      duration_s: 2,
      loop: true,
      recommended_views: ['three_quarter'],
      muscles: { primary: ['quads'], secondary: ['glutes'] },
      phases: [
        { t: 0, label: 'Setup', cue: 'Back foot light', active_muscles: { primary: ['quads'], secondary: [] } },
      ],
    },
    {
      id: 'kettlebell-swing',
      name: 'Kettlebell Swing',
      description: 'Crisp ballistic hinge.',
      glb: 'motions/kettlebell-swing.glb',
      fps: 30,
      duration_s: 2,
      loop: true,
      recommended_views: ['side_right'],
      muscles: { primary: ['glutes'], secondary: [] },
      phases: [
        { t: 0, label: 'Hike', cue: 'Pack lats', active_muscles: { primary: ['glutes'], secondary: [] } },
      ],
    },
  ],
};

async function routeAnatomyAssets(page: Page) {
  // On the context, so requests the service worker makes are mocked too.
  await page.context().route('https://anatomy-assets.example/**', async (route) => {
    const url = route.request().url();
    if (url.endsWith('/motions/manifest.json')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'Access-Control-Allow-Origin': '*' },
        body: JSON.stringify(MOCK_MANIFEST),
      });
      return;
    }
    if (url.endsWith('/posters/barbell-romanian-deadlift.webp')) {
      await route.fulfill({ status: 200, contentType: 'image/svg+xml', headers: { 'Access-Control-Allow-Origin': '*' }, body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="400"><rect width="300" height="400" fill="#fff"/></svg>' });
      return;
    }
    await route.fulfill({
      status: 404,
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: 'Not seeded in smoke harness',
    });
  });

  await page.route('https://imagedelivery.net/**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480"><rect width="640" height="480" fill="#dbeafe"/><path d="M160 360L320 120l160 240" fill="none" stroke="#07695f" stroke-width="24"/></svg>',
    });
  });
}

async function waitForLibraryHydration(page: Page) {
  await page.waitForFunction(() => {
    const input = document.querySelector('input[placeholder="Search exercises..."]');
    const island = input?.closest('astro-island');
    return island && !island.hasAttribute('ssr');
  });
}

function todayLocalKey() {
  const now = new Date();
  return [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
  ].join('-');
}

test.describe('Anatomy Rig Viewer integration (#632)', () => {
  test('Coach OS Exercise Library keeps 0 WebGL canvases in grid and stages 3D anatomy on a draft', async ({ page, request }) => {
    const pageErrors: Error[] = [];
    page.on('pageerror', (err) => pageErrors.push(err));
    await routeAnatomyAssets(page);

    await page.goto(`${COACH_URL}/library?view=all`);
    if (await page.getByText('No Library Baseline pulled yet.').isVisible()) {
      await Promise.all([
        page.waitForResponse('**/api/library-baseline'),
        page.getByRole('button', { name: 'Pull latest Library Baseline' }).click(),
      ]);
    }
    await waitForLibraryHydration(page);
    const browser = page.getByRole('region', { name: 'Exercise browser' });
    const editor = page.getByRole('complementary', { name: 'Selected exercise editor' });
    await expect(browser).toBeVisible();

    // Never mount WebGL canvases inside the 48-tile Exercise Library grid.
    await expect(browser.locator('canvas')).toHaveCount(0);

    let draftStableId: string | null = null;
    try {
      const [createDraftRes] = await Promise.all([
        page.waitForResponse((res) => res.url().includes('/api/library-drafts') && res.request().method() === 'POST'),
        page.getByRole('button', { name: 'Add Exercise' }).click(),
      ]);
      const created = await createDraftRes.json() as { stableId: string };
      draftStableId = created.stableId;

      const nameInput = editor.getByLabel('Exercise name');
      await nameInput.fill('E2E 3D Anatomy Draft');
      await Promise.all([
        page.waitForResponse((res) => res.url().includes('/api/library-drafts') && res.request().method() === 'PUT'),
        nameInput.press('Enter'),
      ]);

      await editor.getByRole('button', { name: 'Add 3D anatomy' }).click();
      const drawer = page.getByRole('dialog', { name: /3D Anatomy Demo for/ });
      await expect(drawer).toBeVisible();

      // A new exercise opens on the clip picker. Find the clip by name and choose it.
      await drawer.getByRole('searchbox', { name: 'Search clips' }).fill('goblet squat');
      await drawer.getByRole('button', { name: 'Use Kettlebell Goblet Squat' }).first().click();
      await expect(drawer.getByRole('region', { name: '3D clip', exact: true })).toContainText('Kettlebell Goblet Squat');
      await expect(drawer.getByLabel('Camera preset')).toHaveValue('three_quarter');

      await drawer.getByLabel('Show my video before the 3D figure').check();
      await Promise.all([
        page.waitForResponse((res) => res.url().includes('/api/library-drafts') && res.request().method() === 'PUT'),
        drawer.getByRole('button', { name: 'Stage 3D anatomy' }).click(),
      ]);
      await expect(drawer).toBeHidden();
      await editor.getByRole('button', { name: 'Configure 3D anatomy' }).click();
      await expect(drawer.getByRole('region', { name: '3D clip', exact: true })).toContainText('Kettlebell Goblet Squat');
      await expect(drawer.getByLabel('Show my video before the 3D figure')).toBeChecked();
      await drawer.getByRole('button', { name: 'Cancel' }).click();
      await expect(editor).toContainText('kettlebell-goblet-squat');

      // Grid still mounts 0 canvases and shows a static 3D badge on the tile.
      const tile = browser.getByRole('article', { name: 'E2E 3D Anatomy Draft', exact: true });
      await expect(tile.locator('.library-thumbnail__anatomy-badge')).toHaveText('3D');
      await expect(browser.locator('canvas')).toHaveCount(0);
      expect(pageErrors).toEqual([]);
    } finally {
      if (draftStableId) {
        await request.delete(`${COACH_URL}/api/library-drafts`, {
          headers: { Origin: COACH_URL },
          data: { stableId: draftStableId },
        }).catch(() => undefined);
      }
    }
  });

  test('Client workout rows enforce zero collapsed WebGL, smart coexistence order, fallback UI, and zero-canvas PrintSheet', async ({ page, request }) => {
    const pageErrors: Error[] = [];
    page.on('pageerror', (err) => pageErrors.push(err));
    await routeAnatomyAssets(page);

    // Disable WebGL cleanly to verify graceful fallback when unavailable or uncached.
    await page.addInitScript(() => {
      HTMLCanvasElement.prototype.getContext = (() => null) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    });

    const email = 'e2e-anatomy-client@example.com';
    const date = todayLocalKey();
    const data = {
      name: 'Anatomy Client',
      email,
      joined: '2026-01-01',
      trainingPlan: [
        {
          date,
          title: '3D Coexistence Check',
          nodes: [
            {
              kind: 'group',
              title: 'Strength',
              rounds: 2,
              children: [
                {
                  kind: 'prescription',
                  occurrenceId: 'occ-anatomy-only',
                  name: 'E2E 3D Only Swing',
                  perRound: [{ reps: '12', load: '24 kg', rpe: '' }],
                  uniform: true,
                  notes: '',
                  anatomyDemo: {
                    motionId: 'kettlebell-swing',
                    cameraPreset: 'side_right',
                    defaultPhase: null,
                    playbackConfig: { speed: 1, autoPlay: true, autoMuscleHighlight: true },
                    poster: null,
                  },
                },
                {
                  kind: 'prescription',
                  occurrenceId: 'occ-talk-through',
                  name: 'E2E 3D Talk-through RDL',
                  perRound: [{ reps: '8', load: '135 lb', rpe: '' }],
                  uniform: true,
                  notes: '',
                  exerciseMedia: [
                    {
                      exerciseMediaStableId: 'em-talk-rdl',
                      mediaAssetStableId: null,
                      url: 'https://imagedelivery.net/e2e-account/e2e-talk-rdl/public.png',
                      mediaType: 'external',
                      isPrimary: true,
                      displayOrder: 0,
                      caption: null,
                      accessibilityDescription: null,
                      thumbnail: null,
                      containsSpokenInstruction: true,
                    },
                  ],
                  anatomyDemo: {
                    motionId: 'barbell-romanian-deadlift',
                    cameraPreset: 'side_right',
                    defaultPhase: 'Bottom',
                    playbackConfig: { speed: 1, autoPlay: true, autoMuscleHighlight: true },
                    poster: null,
                  },
                },
                {
                  kind: 'prescription',
                  occurrenceId: 'occ-video-first',
                  name: 'E2E Video First Split Squat',
                  perRound: [{ reps: '8/side', load: '35 lb', rpe: '' }],
                  uniform: true,
                  notes: '',
                  exerciseMedia: [
                    {
                      exerciseMediaStableId: 'em-spoken-split',
                      mediaAssetStableId: null,
                      url: 'https://imagedelivery.net/e2e-account/e2e-spoken-split/public.png',
                      mediaType: 'external',
                      isPrimary: true,
                      displayOrder: 0,
                      caption: 'Coach Talk-Through',
                      accessibilityDescription: null,
                      thumbnail: null,
                      containsSpokenInstruction: true,
                    },
                  ],
                  anatomyDemo: {
                    motionId: 'bulgarian-split-squat',
                    cameraPreset: 'three_quarter',
                    defaultPhase: null,
                    playbackConfig: { speed: 1, autoPlay: true, autoMuscleHighlight: true, coachVideoFirst: true },
                    poster: null,
                  },
                },
                {
                  kind: 'prescription',
                  occurrenceId: 'occ-unmapped',
                  name: 'E2E Unmapped Press',
                  perRound: [{ reps: '10', load: '40 lb', rpe: '' }],
                  uniform: true,
                  notes: '',
                },
              ],
            },
          ],
        },
      ],
    };

    const saved = await savePlanFixture(request, `${ADMIN_URL}/api/admin/save-plan`, {
      headers: {
        'CF-Access-Client-Id': serviceIdentity.id,
        'CF-Access-Client-Secret': serviceIdentity.secret,
      },
      data: { email, data: JSON.stringify(data) },
    });
    expect(saved.status(), await saved.text()).toBe(200);

    await page.goto(`${CLIENT_URL}/dashboard?impersonate=${encodeURIComponent(email)}`);
    await expect(page.getByRole('heading', { name: 'E2E 3D Only Swing' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'E2E Unmapped Press' })).toBeVisible();

    // Collapsed workout rows must never render WebGL canvases.
    await expect(page.locator('canvas')).toHaveCount(0);

    // 3D-only collapsed row still renders static 3D badge.
    const swingRow = page.locator('[data-exercise-occurrence="occ-anatomy-only"]');
    await expect(swingRow.getByText('3D', { exact: true })).toBeVisible();
    await swingRow.getByRole('button', { name: 'Show details for E2E 3D Only Swing' }).click();
    await expect(swingRow.locator('[data-anatomy-fallback][data-anatomy-motion="kettlebell-swing"]')).toBeVisible();
    await expect(swingRow).toContainText('3D viewer requires WebGL support in this browser.');

    // 3D leads even over a talk-through: the row rests on the motion's poster, and Coach Demo is tab 2.
    const rdlRow = page.locator('[data-exercise-occurrence="occ-talk-through"]');
    await expect(rdlRow.locator('img')).toHaveAttribute('src', 'https://anatomy-assets.example/v0.2.0/posters/barbell-romanian-deadlift.webp');
    await rdlRow.getByRole('button', { name: 'Show details for E2E 3D Talk-through RDL' }).click();
    const rdlTabs = rdlRow.getByRole('tablist').getByRole('tab');
    await expect(rdlTabs).toHaveCount(2);
    await expect(rdlTabs.nth(0)).toHaveText('3D Anatomy');
    await expect(rdlTabs.nth(0)).toHaveAttribute('aria-selected', 'true');
    await expect(rdlTabs.nth(1)).toHaveText('Coach Demo');
    await rdlTabs.nth(1).click();
    await expect(rdlTabs.nth(1)).toHaveAttribute('aria-selected', 'true');
    await rdlTabs.nth(0).click();
    await expect(rdlRow.locator('[data-anatomy-fallback][data-anatomy-motion="barbell-romanian-deadlift"]')).toBeVisible();

    // The coach's override -> their media leads the row and tab 1; 3D Anatomy sits as tab 2.
    const splitRow = page.locator('[data-exercise-occurrence="occ-video-first"]');
    await expect(splitRow.locator('img')).toHaveAttribute('src', /e2e-spoken-split/);
    await splitRow.getByRole('button', { name: 'Show details for E2E Video First Split Squat' }).click();
    const splitTabs = splitRow.getByRole('tablist').getByRole('tab');
    await expect(splitTabs).toHaveCount(2);
    await expect(splitTabs.nth(0)).toContainText('Primary');
    await expect(splitTabs.nth(0)).toHaveAttribute('aria-selected', 'true');
    await expect(splitTabs.nth(1)).toHaveText('3D Anatomy');

    // Opening Print must mount #printable-workout with zero <canvas> elements.
    await page.getByRole('button', { name: 'Print' }).click();
    await expect(page.getByRole('heading', { name: 'Print Workout' })).toBeVisible();
    const printSheet = page.locator('#printable-workout');
    await expect(printSheet).toBeAttached();
    await expect(printSheet.locator('canvas')).toHaveCount(0);

    // Client Exercise Library renders cleanly with zero collapsed WebGL canvases.
    await page.goto(`${CLIENT_URL}/dashboard/library?view=exercises&impersonate=${encodeURIComponent(email)}`);
    await expect(page.locator('canvas')).toHaveCount(0);
    expect(pageErrors).toEqual([]);
  });

  test('workout and Exercise Library fullscreen keep moving figures in view next to the controls', async ({ page, request }) => {
    test.slow();
    const email = 'landscape-demo@example.com';
    const clips = [
      { id: 'standing-squat', name: 'Standing squat', width: 1180, height: 820, floor: false },
      { id: 'floor-push-up', name: 'Floor push-up', width: 1366, height: 768, floor: true },
    ];
    const nodes = clips.map(({ id, name }) => ({
      kind: 'prescription', occurrenceId: id, name, perRound: [{ reps: '8', load: '', rpe: '' }],
      uniform: true, notes: '', anatomyDemo: {
        motionId: id, cameraPreset: 'front', defaultPhase: null, playbackConfig: {}, poster: null,
      },
    }));
    const saved = await savePlanFixture(request, `${ADMIN_URL}/api/admin/save-plan`, {
      headers: { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret },
      data: { email, data: JSON.stringify({ email, name: 'Demo Client', joined: '2026-01-01',
        trainingPlan: [{ date: todayLocalKey(), title: 'Demo', nodes }] }) },
    });
    expect(saved.status(), await saved.text()).toBe(200);
    // The dashboard's service worker fetches these assets on the page's behalf.
    await page.context().route('https://anatomy-assets.example/**', route => {
      const headers = { 'access-control-allow-origin': '*' };
      const clip = clips.find(({ id }) => route.request().url().endsWith(id + '.glb'));
      if (clip) return route.fulfill({ headers, json: anatomyMotion(clip.floor) });
      return route.fulfill({ headers, json: {
        ...MOCK_MANIFEST, motions: clips.map(({ id, name, floor }) => ({
          ...MOCK_MANIFEST.motions[0], id, name, glb: `motions/${id}.glb`, duration_s: 4,
          phases: MOCK_MANIFEST.motions[0].phases.map((phase, i) => ({
            ...phase, t: i * 2, cue: floor ? 'Keep your back straight.' : phase.cue,
          })),
        })),
      } });
    });
    for (const { name, width, height, floor } of clips) {
      await page.setViewportSize({ width, height });
      const path = floor ? '/dashboard/library?view=exercises&' : '/dashboard?';
      await page.goto(`${CLIENT_URL}${path}impersonate=${encodeURIComponent(email)}`);
      await page.locator('astro-island:not([ssr])').getByRole('button', { name: 'Show details for ' + name }).click();
      await page.getByRole('button', { name: 'View fullscreen' }).click({ timeout: 20_000 });
      const dialog = page.getByRole('dialog', { name });
      const canvas = dialog.locator('canvas');
      await expect(dialog.getByRole('button', { name: 'Pause' })).toBeVisible();
      await dialog.getByRole('button', { name: 'Demo settings' }).click();
      const time = dialog.getByLabel('Scrub 3D animation');
      const initial = await time.inputValue();
      await expect.poll(() => time.inputValue()).not.toBe(initial);
      await time.press('Home');
      await expect(dialog.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
      const box = (await canvas.boundingBox())!;
      expect(box.height).toBeGreaterThan(height - 2);
      expect(box.width).toBeGreaterThan(width * .7);
      await expect.poll(async () => {
        const figure = await figureBounds(canvas);
        return floor ? figure.width / box.width : figure.height / box.height;
      }).toBeGreaterThan(.75);
      const figure = await figureBounds(canvas);
      expect(figure.left).toBeGreaterThan(2);
      expect(figure.top).toBeGreaterThan(2);
      expect(figure.left + figure.width).toBeLessThan(box.width - 2);
      expect(figure.top + figure.height).toBeLessThan(box.height - 2);
      if (process.env.LIVE_LAYOUT_SHOTS) await page.screenshot({ path: `${process.env.LIVE_LAYOUT_SHOTS}/${floor ? 'library' : 'workout'}.png` });
      await dialog.getByRole('button', { name: 'Exit fullscreen' }).click();
      await expect(dialog).toBeHidden();
    }
  });
});
