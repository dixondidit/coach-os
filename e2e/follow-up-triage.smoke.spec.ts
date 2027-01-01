import { readQueue, writeQueue, type TriageItem } from '../tools/coach-os/src/lib/followUpTriage';
import { expect, test, type Page } from '@playwright/test';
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

test('triage totals follow the cards through reversed responses and a retry', async ({ page }) => {
  const dir = '.e2e-state/follow-ups';
  const previous = readQueue(dir);
  const item = (title: string): TriageItem => ({
    key: `session:${title}#1`, title, email: CLIENT, client: 'Erin', source: 'Test session',
    kind: 'owed', state: 'open', returned: false, addedOn: '2026-01-01', deadline: '2099-01-01',
    prepared: { type: 'message', text: 'Initial draft' },
  });
  writeQueue(dir, { version: 1, items: [item('First'), { ...item('Weekly'), state: 'weekly' }, { ...item('Draft'), byHand: true }] });
  try {
    const posts: string[] = [];
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route('**/api/follow-ups', async (route) => {
      const { key } = route.request().postDataJSON();
      posts.push(key);
      if (key === 'session:First#1') {
        const response = await route.fetch();
        held.resolve();
        await release.promise;
        return route.fulfill({ response });
      }
      if (key === 'session:Draft#1' && posts.filter((post) => post === key).length === 1) {
        return route.fulfill({ status: 503, json: { error: 'Try again' } });
      }
      return route.continue();
    });
    await page.goto('/follow-ups');
    await page.waitForSelector('astro-island[component-url*="FollowUpTriage"]:not([ssr])');
    const card = (title: string) => page.getByRole('article', { name: `Erin: ${title}` });
    const draft = page.getByLabel('Edit the draft');
    await card('Draft').getByText('Edit').click();
    await draft.fill('Keep this edit');
    await card('First').getByText('Done').click();
    await held.promise;
    await page.getByText('Weekly list (1)').click();
    await card('Weekly').getByText('Snooze', { exact: true }).click();
    await card('Weekly').getByRole('button', { name: /^Tomorrow/ }).click();
    await expect(page.getByText('Snoozed (1)')).toBeVisible();
    await card('Draft').getByText('Drop').click();
    await expect(page.getByRole('alert')).toHaveText('Try again');
    await expect(draft).toHaveValue('Keep this edit');
    release.resolve();
    await expect(card('First')).toHaveCount(0);
    const totals = async (view: Page) => ({
      cap: await view.locator('.triage-cap').innerText(),
      lit: await view.locator('.triage-meter [data-on]').count(),
      detail: await view.locator('.triage-sub').innerText(),
    });
    const reversed = await totals(page);
    await expect(draft).toHaveValue('Keep this edit');
    await expect(page.getByRole('alert')).toHaveText('Try again');
    const fresh = await page.context().newPage();
    await fresh.goto('/follow-ups');
    expect(reversed).toEqual(await totals(fresh));
    await fresh.close();
    expect(reversed).toMatchObject({ cap: '1 of 7 open', lit: 1, detail: expect.stringContaining('1 snoozed · weekly list 0 · 1 added by hand') });
    await card('Draft').getByText('Drop').click();
    await expect(card('Draft')).toHaveCount(0);
    await expect(page.locator('.triage-sub')).not.toContainText('added by hand');
    expect(posts).toEqual(['session:First#1', 'session:Weekly#1', 'session:Draft#1', 'session:Draft#1']);
  } finally {
    writeQueue(dir, previous);
  }
});
