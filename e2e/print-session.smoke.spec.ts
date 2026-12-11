import { savePlanFixture } from './support/plan-fixture';
import { expect, test } from './support/react-browser-test';
import { serviceIdentity } from './support/service-identity';
import { publishedDay } from './support/published-plan';
import { coachDay } from '../tools/coach-os/src/lib/dateKeys';

const TEST_TIME_ZONE = 'America/Chicago';
// Seed "today" in the tenant's configured zone and show the pages in that zone, so the seed and
// the dashboard agree whatever zone the machine runs in (#380).
test.use({ timezoneId: TEST_TIME_ZONE });

const serviceHeaders = {
  'CF-Access-Client-Id': serviceIdentity.id,
  'CF-Access-Client-Secret': serviceIdentity.secret,
};

/**
 * Printing a modern session (#136).
 *
 * Print read the pre-identity `demo` field alone, and nothing wrote that field
 * after the media identity rollout — so every plan published since printed with
 * the images toggle on and no images out, through a whole rewrite of the sheet.
 * This is the assertion that was missing.
 */
test('a printed session shows the composed Exercise Media a client was published', async ({ page, request }, testInfo) => {
  const today = coachDay(new Date(), TEST_TIME_ZONE);
  const clientEmail = 'print-media@example.com';
  const legacyDemoUrl = 'https://cdn.example.invalid/print-legacy-demo.jpg';
  // Keep print rendering deterministic; the URLs and signing are still asserted below.
  const demoImage = '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="160"><rect width="240" height="160" fill="#e5e7eb"/><text x="120" y="85" text-anchor="middle" font-size="18">Exercise demo</text></svg>';
  for (const url of ['https://imagedelivery.net/**', '**/cdn-cgi/image/**', legacyDemoUrl]) {
    await page.route(url, route => route.fulfill({ contentType: 'image/svg+xml', body: demoImage }));
  }

  expect((await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: {
      stableId: 'media-asset:e2e-print-image',
      providerAssetId: 'e2e-print-image',
      provider: 'cloudflare-images',
      mediaType: 'image',
      title: 'Print composed image',
    },
  })).status()).toBe(200);

  const plan = {
    name: 'Print media client',
    email: clientEmail,
    joined: '2026-07-14',
    trainingPlan: [publishedDay({
      date: today,
      title: 'Print day',
      sections: [{
        title: 'Main',
        exercises: [
          {
            name: 'E2E Print Composed',
            sets: '3',
            reps: '8',
            exerciseMedia: [{
              exerciseMediaStableId: 'exercise-media:e2e-print-image',
              mediaAssetStableId: 'media-asset:e2e-print-image',
              mediaType: 'image',
              url: 'https://imagedelivery.net/e2e-account-hash/e2e-print-image/coach-preview',
              isPrimary: true,
              displayOrder: 0,
              caption: null,
              accessibilityDescription: null,
              thumbnail: null,
            }],
          },
          // ADR 0034's second layer: a plan published before media identity
          // existed still prints the only thing it carries.
          { name: 'E2E Print Legacy', sets: '2', reps: '10', demo: { images: [legacyDemoUrl] } },
        ],
      }],
    })],
  };
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4321/api/admin/save-plan', {
    headers: serviceHeaders,
    data: { email: clientEmail, data: JSON.stringify(plan) },
  });
  expect(saved.status(), await saved.text()).toBe(200);

  await page.goto(`http://127.0.0.1:4323/dashboard?impersonate=${encodeURIComponent(clientEmail)}`);
  await page.getByRole('button', { name: 'Print', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Print Workout' })).toBeVisible();

  // Private media is signed on demand, so the sheet is not printable the instant
  // the modal opens — the button says so, and only then is the sheet complete.
  const printNow = page.getByRole('button', { name: /Print Now|Preparing/ });
  await expect(printNow).toBeEnabled({ timeout: 15_000 });
  await expect(printNow).toHaveText(/Print Now/);

  // The settings are a named modal dialog; the image toggle says its state, not only its colour (#381 A81, #481).
  const settings = page.getByRole('dialog', { name: 'Print Workout' });
  expect(await settings.evaluate(element => element.tagName === 'DIALOG' && element.matches(':modal'))).toBe(true);
  const images = settings.getByRole('button', { name: 'Include Images' });
  await expect(images).toHaveAttribute('aria-pressed', 'true');
  const closeButton = settings.getByRole('button', { name: 'Close' });
  await expect(closeButton).toBeVisible();
  expect((await closeButton.boundingBox())!.width).toBeGreaterThanOrEqual(44);
  expect((await closeButton.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect((await images.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect((await printNow.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  const desktopPrintBox = (await settings.boundingBox())!;
  expect(desktopPrintBox.y).toBeGreaterThan(20);
  expect(desktopPrintBox.y + desktopPrintBox.height).toBeLessThan(page.viewportSize()!.height - 20);

  // The sheet lives in a `display:none` container until the print dialog opens,
  // so it is read by attribute rather than by visibility.
  const sheet = page.locator('#printable-workout');
  const composed = sheet.locator('img[alt="E2E Print Composed"]');
  await expect(composed).toHaveCount(1);
  // A signed delivery URL, not the snapshot's own reference: print resolves
  // media by identity exactly as the session view does.
  // The still is the zone transformation over the signed upload, read through the zone's own Images path.
  await expect(composed).toHaveAttribute('src', /\/cdn-cgi\/imagedelivery\/.*e2e-print-image.*[?&]sig=/);
  // Lazy loading inside a hidden subtree may never fetch before the page is
  // rasterised, so the sheet's images are eager.
  await expect(composed).not.toHaveAttribute('loading', 'lazy');

  await expect(sheet.locator('img[alt="E2E Print Legacy"]')).toHaveAttribute('src', legacyDemoUrl);

  await page.emulateMedia({ media: 'print' });
  await expect(sheet.getByText('E2E Print Composed', { exact: true })).toBeVisible();
  await expect(sheet.getByText('E2E Print Legacy', { exact: true })).toBeVisible();
  await expect.poll(() => sheet.locator('img').evaluateAll((images: HTMLImageElement[]) =>
    images.every(image => image.complete && image.naturalWidth > 0))).toBe(true);
  await sheet.screenshot({ path: testInfo.outputPath('print-sheet.png') });
  await page.pdf({ path: testInfo.outputPath('print-workout.pdf'), format: 'Letter' });

  // Toggling flips aria-pressed; Tab stays trapped; Escape and backdrop tap close and return focus to Print.
  await page.emulateMedia({ media: 'screen' });
  await images.click();
  await expect(images).toHaveAttribute('aria-pressed', 'false');
  for (let step = 0; step < 6; step += 1) {
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => {
      const active = document.activeElement;
      return !active || active === document.body || Boolean(active.closest('dialog[open]'));
    })).toBe(true);
  }
  await page.keyboard.press('Escape');
  await expect(settings).toBeHidden();
  const printOpener = page.getByRole('button', { name: 'Print', exact: true });
  await expect(printOpener).toBeFocused();

  // On phones (< sm), Print Workout anchors flush to the bottom edge and closes on backdrop tap.
  await page.setViewportSize({ width: 390, height: 844 });
  await printOpener.click();
  await expect(settings).toBeVisible();
  const mobilePrintBox = (await settings.boundingBox())!;
  expect(Math.abs(mobilePrintBox.y + mobilePrintBox.height - 844)).toBeLessThanOrEqual(1);
  expect(mobilePrintBox.width).toBe(390);
  await page.mouse.click(5, 5);
  await expect(settings).toBeHidden();
  await expect(printOpener).toBeFocused();
});

/**
 * A sided pair inside a superset (#315). The sheet draws the pair's rows once
 * per side, so without a mark the bilateral rows after it read as more of the
 * right side. The first of them says both sides follow, as the dashboard does.
 */
test('a printed superset marks where its sided pair ends and the bilateral rows begin', async ({ page, request }, testInfo) => {
  const today = coachDay(new Date(), TEST_TIME_ZONE);
  const clientEmail = 'print-sided-pair@example.com';
  const prescription = (name: string, reps: string) => ({
    kind: 'prescription', occurrenceId: `occurrence:${name}`, name, perRound: [{ reps, load: '', rpe: '' }], uniform: true, notes: '',
  });
  const plan = {
    name: 'Print sided pair client',
    email: clientEmail,
    joined: '2026-07-14',
    trainingPlan: [{ date: today, title: 'Sided pair day', nodes: [{
      kind: 'group', title: 'Posterior Chain', rounds: 1, children: [{ kind: 'group', rounds: 3, children: [
        { kind: 'group', rounds: 1, sideOrder: 'left-right', children: [
          prescription('E2E Print Shoulder Rotation', '10'),
          prescription('E2E Print Prone Hover', '8'),
        ] },
        prescription('E2E Print Hover Abduction', '10'),
        prescription('E2E Print Floor Press', '15'),
      ] }],
    }] }],
  };
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4321/api/admin/save-plan', {
    headers: serviceHeaders,
    data: { email: clientEmail, data: JSON.stringify(plan) },
  });
  expect(saved.status(), await saved.text()).toBe(200);

  await page.goto(`http://127.0.0.1:4323/dashboard?impersonate=${encodeURIComponent(clientEmail)}`);
  await page.getByRole('button', { name: 'Print', exact: true }).click();
  await page.emulateMedia({ media: 'print' });

  const sheet = page.locator('#printable-workout');
  const rows = sheet.locator('tbody tr');
  // Left side, right side, then the bilateral rows, the first of them marked.
  await expect(rows).toHaveCount(6);
  await expect(rows.nth(0)).toContainText('Left');
  await expect(rows.nth(0)).toContainText('E2E Print Shoulder Rotation');
  await expect(rows.nth(2)).toContainText('Right');
  await expect(rows.nth(3)).toContainText('E2E Print Prone Hover');
  const marker = sheet.getByText('Then, both sides', { exact: true });
  await expect(marker).toHaveCount(1);
  await expect(marker).toBeVisible();
  await expect(rows.nth(4)).toContainText('Then, both sides');
  await expect(rows.nth(4)).toContainText('E2E Print Hover Abduction');
  await expect(rows.nth(5)).not.toContainText('Then, both sides');
  // Print-sized: the same type as the side labels it answers.
  await expect(marker).toHaveCSS('font-size', '10px');
  await sheet.screenshot({ path: testInfo.outputPath('print-sided-pair.png') });
});

/**
 * Dashboard landmarks and focus (#381 A84, A87), kept beside the print
 * dialog's checks because both seed the same workout page. The page is titled
 * after itself with one main landmark, and opening, closing or finishing a
 * workout section leaves focus on a section header, not on <body>.
 */
test('workout sections keep focus on a header as they open, close and finish', async ({ page, request }) => {
  const today = coachDay(new Date(), TEST_TIME_ZONE);
  const clientEmail = 'section-focus@example.com';
  const prescription = (name: string) => ({
    kind: 'prescription', occurrenceId: `occurrence:${name}`, name, perRound: [{ reps: '8', load: '', rpe: '' }], uniform: true, notes: '',
  });
  const plan = {
    name: 'Section focus client',
    email: clientEmail,
    joined: '2026-07-14',
    trainingPlan: [{ date: today, title: 'Focus day', nodes: [
      { kind: 'group', title: 'Warm-up', rounds: 2, children: [prescription('E2E Focus Bridge')] },
      { kind: 'group', title: 'Main', rounds: 2, children: [prescription('E2E Focus Row')] },
    ] }],
  };
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4321/api/admin/save-plan', {
    headers: serviceHeaders,
    data: { email: clientEmail, data: JSON.stringify(plan) },
  });
  expect(saved.status(), await saved.text()).toBe(200);

  await page.goto(`http://127.0.0.1:4323/dashboard?impersonate=${encodeURIComponent(clientEmail)}`);
  await expect(page).toHaveTitle('Workout - Coach OS');
  await expect(page.locator('main')).toHaveCount(1);

  const header = (title: string, expanded: boolean) => page.getByRole('button', { name: title, expanded });
  await header('Warm-up', true).focus();
  await page.keyboard.press('Enter');
  await expect(header('Warm-up', false)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(header('Warm-up', true)).toBeFocused();

  // Finishing the last round swaps its button out; focus moves to the next section's header.
  await page.getByRole('button', { name: 'Round 1 done' }).click();
  await page.getByRole('button', { name: 'Round 2 done' }).click();
  await expect(header('Main', true)).toBeFocused();

  // Finishing the last section leaves focus on its own header.
  await page.getByRole('button', { name: 'Round 1 done' }).click();
  await page.getByRole('button', { name: 'Round 2 done' }).click();
  await expect(header('Main', true)).toBeFocused();
});
