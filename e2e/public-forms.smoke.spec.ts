import type { Page } from '@playwright/test';
import { expect, test } from './support/react-browser-test';

const publicApp = 'http://127.0.0.1:4323';

async function installTurnstileFake(page: Page) {
  await page.route('https://challenges.cloudflare.com/turnstile/v0/api.js**', (route) => route.fulfill({
    contentType: 'application/javascript',
    body: `(() => {
      let tokenNumber = 0;
      window.turnstile = {
        render: (container, options) => {
          const complete = document.createElement('button');
          complete.type = 'button'; complete.textContent = 'Complete CAPTCHA';
          complete.setAttribute('data-testid', 'turnstile-complete');
          complete.onclick = () => options.callback('e2e-turnstile-token-' + ++tokenNumber);
          const expire = document.createElement('button');
          expire.type = 'button'; expire.textContent = 'Expire CAPTCHA';
          expire.setAttribute('data-testid', 'turnstile-expire');
          expire.onclick = () => options['expired-callback']?.();
          container.append(complete, expire);
          return 'e2e-widget';
        },
        remove: () => {}, reset: () => {}, getResponse: () => 'e2e-turnstile-token-' + tokenNumber,
      };
      const callbackName = new URL(document.currentScript.src).searchParams.get('onload');
      if (callbackName && typeof window[callbackName] === 'function') window[callbackName]();
    })();`,
  }));
}

// Mock every POST at the browser boundary: this tests React state, payloads and
// error recovery, not provider verification, email delivery or database writes.
test('tokenized intake hydrates and preserves answers while recovering from a server error', async ({ page, request }) => {
  await installTurnstileFake(page);
  let submissions = 0;
  await page.route('**/api/intake', async (route) => {
    submissions++;
    const payload = route.request().postDataJSON();
    expect(payload).toMatchObject({
      token: 'e2e-intake-valid-token', name: 'E2E Intake Prospect',
      email: 'intake@example.invalid', pricingAck: true, consent: true, confirm_email: '',
      cf_turnstile_token: 'e2e-turnstile-token-1',
    });
    expect(payload.pricingInterest).not.toBe('');
    expect(Object.values(payload.answers)).toContain('E2E browser fixture answer.');
    if (submissions === 1) {
      await route.fulfill({ status: 500, json: { error: 'Temporary submission failure.' } });
    } else {
      await route.fulfill({ status: 200, json: { success: true } });
    }
  });

  const serverHtml = await request.get(`${publicApp}/intake/e2e-intake-valid-token`);
  expect(serverHtml.status()).toBe(200);
  expect(await serverHtml.text()).toMatch(/<astro-island[^>]*component-url="[^"]*IntakeForm[^>]*\bssr(?:=|\s|>)/);
  await page.goto(`${publicApp}/intake/e2e-intake-valid-token`);
  const intakeIsland = page.locator('astro-island:has(form)');
  await expect(page.getByRole('heading', { name: 'Client Intake' })).toBeVisible();
  await expect(intakeIsland).not.toHaveAttribute('ssr');
  const submit = page.getByRole('button', { name: 'Submit Intake' });
  await expect(submit).toBeDisabled();

  await page.getByLabel('Name', { exact: true }).fill('E2E Intake Prospect');
  await page.getByLabel('Email', { exact: true }).fill('intake@example.invalid');
  for (const field of await page.locator('textarea[required]').all()) await field.fill('E2E browser fixture answer.');
  for (const field of await page.locator('select[required]').all()) await field.selectOption({ index: 1 });
  // Pricing note, then the privacy consent (#383), which links to the notice.
  await page.locator('input[type="checkbox"][required]').first().check();
  const consent = page.getByRole('checkbox', { name: /store the health information I share/ });
  await expect(consent).not.toBeChecked();
  await expect(page.getByRole('link', { name: 'Privacy Notice' })).toHaveAttribute('href', '/privacy');
  await consent.check();
  await page.getByTestId('turnstile-complete').click();
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(page.getByText('Temporary submission failure.')).toBeVisible();
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(page.getByRole('heading', { name: 'Intake submitted' })).toBeVisible();
  expect(submissions).toBe(2);
});

test('expired intake link is unavailable in server-rendered HTML', async ({ page }) => {
  const response = await page.goto(`${publicApp}/intake/e2e-intake-expired-token`);
  expect(response?.status()).toBe(200);
  await expect(page.getByRole('heading', { name: 'This intake link is not available' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Submit Intake' })).toHaveCount(0);
});
