import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { APIRequestContext, Page } from '@playwright/test';
import { expect, test } from './support/react-browser-test';
import { addDaysToKey, coachDay } from '../tools/coach-os/src/lib/dateKeys';

/**
 * Session Review's Closeout tab (issue #465, mock A) against the real
 * `/api/session-closeout`, `/api/session-agenda` and `/api/follow-ups`: link
 * the day's agenda, queue one promise, decline one, edit one, queue a
 * client-file line and copy the workshop snippet; and close out an agenda
 * with no recording from Session history. Each test has its own client.
 */

const TEST_TIME_ZONE = 'America/Chicago';
test.use({ timezoneId: TEST_TIME_ZONE });

const queuedFor: string[] = [];
test.afterEach(async ({ request }) => {
  for (const email of queuedFor.splice(0)) await dropOpen(request, email);
});

const coachOs = 'http://127.0.0.1:4322';
const run = Date.now().toString(36);
const day = addDaysToKey(coachDay(new Date(), TEST_TIME_ZONE), -1);

function registerClient(email: string, name: string) {
  const path = process.env.COACH_OS_DB_PATH!;
  expect(path).toContain('.e2e-state');
  const database = new DatabaseSync(path);
  database.prepare("INSERT OR IGNORE INTO clients (email,name,status) VALUES (?,?,'active')").run(email, name);
  database.close();
}

async function write(request: APIRequestContext, path: string, data: Record<string, unknown>, method: 'post' | 'put' = 'post') {
  const response = await request[method](`${coachOs}${path}`, { headers: { Origin: coachOs }, data });
  expect(response.ok(), `${path} ${JSON.stringify(data)} answered ${response.status()}`).toBe(true);
  return response.json();
}

async function closedAgenda(request: APIRequestContext, email: string, liveNote: string) {
  const items = [
    { id: 'hinge', text: 'Recheck hip hinge depth', tag: 'check', checked: true },
    { id: 'stance', text: 'Try the split squat regression', tag: 'check', checked: false },
  ];
  const { agenda } = await write(request, '/api/session-agenda', { action: 'create', email, agendaId: randomUUID(), scheduledDate: day, items });
  return (await write(request, '/api/session-agenda', { action: 'update', email, agendaId: agenda.agendaId, revision: 1, status: 'closed', liveNote })).agenda;
}

async function openSessions(page: Page, email: string) {
  await page.goto(`/builder/${encodeURIComponent(email)}?view=sessions`);
  await page.waitForFunction(() => {
    const selector = document.querySelector('select[aria-label="Switch client workspace"]');
    return selector?.closest('astro-island') && !selector.closest('astro-island')?.hasAttribute('ssr');
  });
}

/** Drops what a test queued, so the shared follow-ups page and its open cap are as they were. */
async function dropOpen(request: APIRequestContext, email: string) {
  for (const item of await followUps(request, email)) {
    if (item.state === 'open') await write(request, '/api/follow-ups', { action: 'drop', key: item.key });
  }
}

async function followUps(request: APIRequestContext, email: string) {
  const response = await request.get(`${coachOs}/api/follow-ups?email=${encodeURIComponent(email)}`);
  return (await response.json()).items as Array<{ key: string; state: string; outcome?: string; title: string; note?: { text: string; section: string } }>;
}

test('Closeout links the day\'s agenda, then queues, declines and edits promises and queues a client-file line without touching the recap', async ({ page, request, context }) => {
  const email = `closeout-${run}@example.com`;
  queuedFor.push(email);
  registerClient(email, 'Closeout Client');
  await closedAgenda(request, email, '#1 ✓ hinge looks better\nsend the band link');
  const { session } = await write(request, '/api/sessions', { email, date: day, title: 'Strength' });
  const draft = {
    date: session.date, title: session.title, segments: session.segments, checklist: session.checklist, dictation: session.dictation,
    notes: { ...session.notes, plan: 'Coach follow-ups: Coach will send the hinge drill video; Coach will book a physio referral.' },
    recap: { ...session.recap, overview: 'We worked on the hinge.', nextSteps: '- Practise the hinge drill three times' },
  };
  const saved = (await write(request, '/api/sessions', { email, id: session.id, revision: session.revision, draft }, 'put')).session;
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);

  await openSessions(page, email);
  await page.getByRole('button', { name: 'Closeout', exact: true }).click();
  const panel = page.getByRole('region', { name: 'Closeout' });
  const promises = panel.getByRole('region', { name: 'Promises' });
  await expect(promises.locator('li')).toHaveCount(2);

  // The agenda on the session's day has no recording yet: link it, and its live note joins the closeout.
  await expect(panel.getByRole('heading', { name: 'No agenda linked' })).toBeVisible();
  await panel.getByRole('button', { name: 'Link this agenda' }).click();
  await expect(panel.getByRole('heading', { name: 'Agenda · 1 of 2 ticked' })).toBeVisible();
  await expect(page.getByText('Agenda only, no recording')).toHaveCount(0);
  await expect(panel.getByLabel('Live note', { exact: true })).toContainText('send the band link');
  await expect(promises.locator('li')).toHaveText([/Coach will send the hinge drill video/, /Coach will book a physio referral/, /send the band link/]);

  // Rows by their promise's own text: an evidence quote can mention another promise.
  const row = (text: string) => promises.locator('li').filter({ has: page.getByText(text, { exact: true }) });
  await row('Coach will send the hinge drill video').getByRole('button', { name: 'Queue' }).click();
  await expect(row('Coach will send the hinge drill video')).toHaveAttribute('data-status', 'queued');
  await row('Coach will book a physio referral').getByRole('button', { name: 'Decline' }).click();
  await expect(row('Coach will book a physio referral')).toHaveAttribute('data-status', 'declined');
  await expect(row('Coach will book a physio referral').getByRole('button', { name: 'Restore' })).toBeVisible();
  await row('send the band link').getByRole('button', { name: 'Edit' }).click();
  await promises.getByLabel('Promise text').fill('Send the band link tonight');
  await promises.getByRole('button', { name: 'Save' }).click();
  await expect(row('Send the band link tonight')).toHaveAttribute('data-status', 'proposed');

  // A client-file line goes to the note queue as already noted; the nightly job writes it.
  const file = panel.getByRole('region', { name: 'Client file' });
  await file.getByLabel('Client file line').fill('Knee: stairs pain-free since the step-down work');
  await file.getByLabel('Client file section').selectOption('Body');
  await file.getByRole('button', { name: 'Queue note' }).click();
  await expect(file.locator('li')).toHaveText([/Knee: stairs pain-free.*Body.*Queued/]);

  await panel.getByRole('button', { name: 'Workshop this session' }).click();
  const snippet = panel.getByLabel('Workshop snippet');
  await expect(snippet).toContainText('Workshop Closeout: the session on');
  await expect(snippet).toContainText('Already on the follow-ups page: Coach will send the hinge drill video.');
  await expect(snippet).toContainText('Declined: Coach will book a physio referral.');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('Still to decide: Send the band link tonight.');
  await page.screenshot({ path: 'test-results/playwright/session-closeout.png', fullPage: true, style: 'astro-dev-toolbar { display: none; }' });

  // The follow-ups page holds the queued promise and the noted line, nothing for the declined one.
  const items = await followUps(request, email);
  expect(items.map((item) => [item.title, item.outcome ?? item.state]).sort()).toEqual([
    ['Client file: Body', 'noted'],
    ['Coach will send the hinge drill video', 'open'],
  ]);
  // The recap is as it was: same revision, nothing reopened.
  const after = (await (await request.get(`${coachOs}/api/sessions?email=${encodeURIComponent(email)}&id=${session.id}`)).json()).session;
  expect(after.revision).toBe(saved.revision);

  // The tab counts what still waits on a decision.
  await openSessions(page, email);
  await expect(page.getByRole('button', { name: 'Closeout · 1' })).toBeVisible();
});

test('an agenda closed with no recording is a closeout of its own in Session history', async ({ page, request }) => {
  const email = `closeout-agenda-${run}@example.com`;
  queuedFor.push(email);
  registerClient(email, 'Agenda Only');
  await closedAgenda(request, email, 'email the gym schedule');

  await openSessions(page, email);
  await page.getByRole('button', { name: /Closeout.*1 of 2 ticked/ }).click();
  await expect(page.getByRole('button', { name: /Closeout.*1 of 2 ticked/ })).toHaveAttribute('aria-current', 'true');
  const panel = page.getByRole('region', { name: 'Closeout' });
  await expect(panel).toContainText('no recording');
  const row = panel.getByRole('region', { name: 'Promises' }).locator('li', { hasText: 'email the gym schedule' });
  await row.getByRole('button', { name: 'Queue' }).click();
  await expect(row).toHaveAttribute('data-status', 'queued');
  expect((await followUps(request, email)).map((item) => item.title)).toEqual(['email the gym schedule']);
});

test('what is typed in one closeout stays there, and opening an agenda closeout keeps unsaved session edits without asking', async ({ page, request }) => {
  const email = `closeout-switch-${run}@example.com`;
  registerClient(email, 'Switch Client');
  await closedAgenda(request, email, 'check in Friday');
  await write(request, '/api/sessions', { email, date: addDaysToKey(day, -7), title: 'Older' });
  await write(request, '/api/sessions', { email, date: day, title: 'Newer' });
  let dialogs = 0;
  page.on('dialog', (dialog) => { dialogs += 1; void dialog.dismiss(); });

  await openSessions(page, email);
  const history = (name: RegExp) => page.getByRole('button', { name });
  await history(/^Newer/).click();
  await page.getByRole('button', { name: 'Closeout', exact: true }).click();
  const line = page.getByRole('region', { name: 'Client file' }).getByLabel('Client file line');
  await line.fill('Half-typed line for the newer session');
  await history(/^Older/).click();
  await expect(page.getByRole('region', { name: 'Closeout' })).toContainText("No unlinked agenda on this session's day.");
  await expect(line).toHaveValue('');

  // An unsaved title edit survives a look at an agenda-only closeout, with no discard prompt.
  await page.getByLabel('Session title').fill('Older, renamed');
  await history(/^Closeout.*ticked/).click();
  await expect(page.getByRole('region', { name: 'Closeout' })).toContainText('no recording');
  await history(/^Older/).click();
  await expect(page.getByLabel('Session title')).toHaveValue('Older, renamed');
  await expect(page.getByText('Unsaved changes')).toBeVisible();
  expect(dialogs).toBe(0);
});
