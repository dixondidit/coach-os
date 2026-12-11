import { expect, test } from '@playwright/test';
import { savePlanFixture } from './support/plan-fixture';
import { serviceIdentity } from './support/service-identity';

// Follow-ups triage (issue #431): the job's queue writes, then Coach's taps on the page.
const ORIGIN = 'http://127.0.0.1:4322';
const CLIENT = 'e2e-triage@example.com';
const serviceHeaders = { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret };

test('triage cards send an edited draft to the thread and snooze a note', async ({ page, request }) => {
  // Production must know the client before it takes a message for them.
  const plan = { name: 'Triage Client', email: CLIENT, joined: '2026-01-01', trainingPlan: [] };
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', { headers: serviceHeaders, data: { email: CLIENT, data: JSON.stringify(plan) } });
  expect(saved.status(), await saved.text()).toBe(200);
  const queue = (item: Record<string, unknown>) => request.post('/api/follow-ups', { headers: { Origin: ORIGIN }, data: { action: 'queue', item } });
  const base = { email: CLIENT, client: 'Erin', source: 'You said it in session Wed 12 Nov' };
  expect((await (await queue({ ...base, key: 'session:triage-spec#1', kind: 'owed', title: 'Send the hinge drill video', prepared: { type: 'message', text: 'Hi Erin, here is the hinge drill.' } })).json()).action).toBe('queued');
  expect((await (await queue({ ...base, key: 'session:triage-spec#2', kind: 'proposed', title: 'Add to client file', prepared: { type: 'note', text: 'Prefers 7am sessions.', section: 'Preferences' } })).json()).action).toBe('queued');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/follow-ups');
  await page.waitForFunction(() => { const island = document.querySelector('astro-island[component-url*="FollowUpTriage"]'); return island && !island.hasAttribute('ssr'); });
  await expect(page.getByText('2 of 7 open')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  const message = page.getByRole('article', { name: 'Erin: Send the hinge drill video' });
  await expect(message.getByText('If untouched by')).toContainText('back once');
  await message.getByRole('button', { name: 'Edit' }).click();
  const unique = `Hi Erin, here is the hinge drill. Sent from triage ${Date.now()}`;
  await message.getByLabel('Edit the draft').fill(unique);
  await message.getByRole('button', { name: 'Send' }).click();
  await expect(message).toBeHidden();
  await expect(page.getByText('1 of 7 open')).toBeVisible();
  const thread = await (await request.get(`/api/client-communication?email=${encodeURIComponent(CLIENT)}`)).text();
  expect(thread).toContain(unique.slice(0, 60));

  const note = page.getByRole('article', { name: 'Erin: Add to client file' });
  await expect(note.getByText('If untouched by')).toContainText('drops');
  await note.getByRole('button', { name: 'Snooze' }).click();
  await note.getByRole('button', { name: /^Tomorrow/ }).click();
  await expect(page.getByText('Nothing to triage.')).toBeVisible();
  await page.getByText('Snoozed (1)').click();
  await expect(page.getByRole('article', { name: 'Erin: Add to client file' }).getByText(/snoozed to/)).toBeVisible();
});
