import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { savePlanFixture } from './support/plan-fixture';
import { expect, test } from '@playwright/test';
import { serviceIdentity } from './support/service-identity';
import { prepareVideoReplays } from '../tools/coach-os/src/lib/clientVideoReplays';

const serviceHeaders = { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret };
const admin = 'http://127.0.0.1:4324/api/admin/communication';

function openD1() {
  const directory = path.resolve('.e2e-state/d1/v3/d1/miniflare-D1DatabaseObject');
  const files = readdirSync(directory).filter(file => /^[a-f0-9]{64}\.sqlite$/.test(file));
  expect(files).toHaveLength(1);
  return new DatabaseSync(path.join(directory, files[0]));
}

test('the coach inbox loads exercises on selection and can retry without losing the message', async ({ page, request }) => {
  const email = `e2e-choices-${crypto.randomUUID()}@example.com`;
  const date = '2026-09-09';
  const day = { date, title: 'Hip stability', nodes: [{ kind: 'group', title: 'Warm-up', rounds: 2, children: [
    { kind: 'prescription', occurrenceId: 'occurrence:hold', name: 'Adductor hold', uniform: true, perRound: [{ reps: '', duration: '30s', load: '', rpe: '' }], notes: '' },
  ] }] };
  const plan = { name: 'Choice Client', email, joined: '2026-01-01', trainingPlan: [day] };
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', { headers: serviceHeaders, data: { email, data: JSON.stringify(plan) } });
  expect(saved.status(), await saved.text()).toBe(200);
  const choices: string[] = [];
  await page.route(url => url.pathname === '/api/client-communication' && url.searchParams.get('view') === 'workout-exercises', route => {
    choices.push(new URL(route.request().url()).searchParams.get('workoutDate')!);
    return choices.length === 1 ? route.fulfill({ status: 503, json: {} }) : route.continue();
  });
  const inbox = page.waitForResponse(res => new URL(res.url()).searchParams.get('view') === 'inbox');
  await page.goto(`/builder/${encodeURIComponent(email)}?view=messages`);
  const data = await (await inbox).json();
  expect(data.workouts).toEqual([{ date, title: day.title }]);
  expect(data).not.toHaveProperty('videoWorkouts');
  const message = page.getByRole('textbox', { name: 'Message Choice Client', exact: true });
  await message.fill('Hold for 30 seconds.');
  expect(choices).toEqual([]);
  await page.getByLabel('About', { exact: true }).selectOption(date);
  await page.getByRole('alert').getByRole('button', { name: 'Retry' }).click();
  await page.getByLabel('Exercise (optional)', { exact: true }).selectOption('occurrence:hold');
  await expect(message).toHaveValue('Hold for 30 seconds.');
  expect(choices).toEqual([date, date]);
});

test('dashboard conversation round trip keeps private notes private and review distinct from read', async ({ page, request, browser }) => {
  // Retries share the seeded database, so each attempt needs its own inbox.
  const email = `e2e-communication-${crypto.randomUUID()}@example.com`;
  const plan = { name: 'Communication Client', email, joined: '2026-01-01', trainingPlan: [{ date: '2026-09-09', title: 'Hip stability', nodes: [{ kind: 'group', title: 'Warm-up', rounds: 2, children: [{ kind: 'prescription', occurrenceId: 'occurrence:comm-hold', name: 'Adductor hold', uniform: true, perRound: [{ reps: '', duration: '30s', load: '', rpe: '' }], notes: '' }] }] }] };
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', { headers: serviceHeaders, data: { email, data: JSON.stringify(plan) } });
  expect(saved.status(), await saved.text()).toBe(200);
  const brief = await request.post(`${admin}?email=${encodeURIComponent(email)}`, { headers: serviceHeaders, data: { action: 'brief', summary: 'Mobility improving; review the next workout response.', privateNote: 'PRIVATE coaching reminder 9127' } });
  expect(brief.status(), await brief.text()).toBe(200);
  await page.goto(`/builder/${encodeURIComponent(email)}?view=messages`);
  await page.getByText('How Communication Client is doing', { exact: false }).click();
  await expect(page.getByText('Mobility improving; review the next workout response.', { exact: true }).first()).toBeVisible();
  await page.getByLabel('Message Communication Client', { exact: true }).fill('How did the hip session feel?');
  await expect(page.getByLabel('Also notify by email')).not.toBeChecked();
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.getByText('Message sent to the dashboard.', { exact: true })).toBeVisible();
  // The send notice precedes the thread and inbox refresh. Finish those reads before switching roles.
  await expect(page.locator('.comm-conversation')).toHaveAttribute('aria-busy', 'false');

  const clientContext = await browser.newContext();
  const client = await clientContext.newPage();
  await client.goto(`http://127.0.0.1:4323/dashboard/messages?impersonate=${encodeURIComponent(email)}`);
  await client.getByRole('button', { name: /How did the hip session feel/ }).click();
  await expect(client.getByText('How did the hip session feel?', { exact: true }).last()).toBeVisible();
  await expect(client.getByText('PRIVATE coaching reminder 9127')).toHaveCount(0);
  await expect(client.locator('.comm-conversation')).toHaveAttribute('aria-busy', 'false');
  // Read with the client's cookies without tying the assertion to a dev-server reload.
  const communicationUrl = new URL(client.url());
  communicationUrl.pathname = '/api/communication';
  const clientResponse = await clientContext.request.get(communicationUrl.toString());
  expect(clientResponse.status()).toBe(200);
  const clientData = await clientResponse.text();
  expect(clientData).not.toContain('PRIVATE coaching reminder');
  expect(clientData).not.toContain('private_note');
  await client.getByLabel('Reply', { exact: true }).fill('Felt much easier today.');
  await client.getByRole('button', { name: 'Send reply', exact: true }).click();
  await expect(client.getByText('Message sent to the dashboard.', { exact: true })).toBeVisible();
  await expect(client.locator('.comm-conversation')).toHaveAttribute('aria-busy', 'false');

  // Client Messages uses the cobalt Ledger theme, 16px iOS inputs, and >=44px touch targets (#480).
  const coachAccent = 'rgb(119, 229, 197)';
  const coachAccentSoft = 'rgb(40, 72, 88)';
  const clientStyles = await client.evaluate((workspaceColors) => {
    const h1 = document.querySelector('h1')!;
    const list = document.querySelector('.comm-client-list')!;
    const conversation = document.querySelector('.comm-conversation')!;
    const activeThread = document.querySelector('.comm-inbox li > button[aria-current="true"]')!;
    const primary = document.querySelector('.communication button.comm-primary')!;
    const attach = document.querySelector('.communication .comm-attach')!;
    const textarea = document.querySelector('.communication textarea')!;
    const buttons = Array.from(document.querySelectorAll('.communication button'));
    const coachColors = new Set([
      ...workspaceColors,
      'rgb(23, 108, 96)', 'rgb(23, 122, 112)', 'rgb(23, 119, 108)', 'rgb(18, 87, 79)',
      'rgb(36, 124, 111)', 'rgb(234, 240, 238)', 'rgb(231, 239, 237)',
    ]);
    const leakedCoachColors: string[] = [];
    for (const el of document.querySelectorAll('.communication, .communication *')) {
      const style = getComputedStyle(el);
      for (const prop of ['color', 'backgroundColor', 'borderTopColor', 'borderLeftColor', 'outlineColor'] as const) {
        if (coachColors.has(style[prop])) leakedCoachColors.push(`${el.tagName}.${el.className}:${prop}=${style[prop]}`);
      }
    }
    return {
      h1Text: h1.textContent?.trim(),
      h1FontSize: getComputedStyle(h1).fontSize,
      h1Color: getComputedStyle(h1).color,
      listBg: getComputedStyle(list).backgroundColor,
      listRadius: getComputedStyle(list).borderRadius,
      conversationBg: getComputedStyle(conversation).backgroundColor,
      conversationRadius: getComputedStyle(conversation).borderRadius,
      activeThreadBg: getComputedStyle(activeThread).backgroundColor,
      primaryBg: getComputedStyle(primary).backgroundColor,
      textareaFontSize: getComputedStyle(textarea).fontSize,
      attachHeight: attach.getBoundingClientRect().height,
      minButtonHeight: Math.min(...buttons.map(button => button.getBoundingClientRect().height)),
      leakedCoachColors,
    };
  }, [coachAccent, coachAccentSoft]);
  expect(clientStyles.h1Text).toBe('Messages');
  expect(clientStyles.h1FontSize).toBe('24px');
  expect(clientStyles.h1Color).toBe('rgb(21, 33, 59)');
  expect(clientStyles.listBg).toBe('rgb(255, 255, 255)');
  expect(clientStyles.listRadius).toBe('12px');
  expect(clientStyles.conversationBg).toBe('rgb(255, 255, 255)');
  expect(clientStyles.conversationRadius).toBe('12px');
  expect(clientStyles.activeThreadBg).toBe('rgb(230, 236, 250)');
  expect(clientStyles.primaryBg).toBe('rgb(40, 80, 200)');
  expect(clientStyles.textareaFontSize).toBe('16px');
  expect(clientStyles.attachHeight).toBeGreaterThanOrEqual(44);
  expect(clientStyles.minButtonHeight).toBeGreaterThanOrEqual(44);
  expect(clientStyles.leakedCoachColors).toEqual([]);
  // With no unread conversations, the All / Unread filter stays hidden to reduce clutter.
  await expect(client.locator('.comm-client-seg')).toHaveCount(0);

  await page.reload();
  const coachThread = page.getByRole('button', { name: /How did the hip session feel/ });
  await page.getByRole('button', { name: 'Unread', exact: true }).click();
  await coachThread.click();
  await expect(page.locator('.comm-messages').getByText('Felt much easier today.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Nothing needed', exact: true })).toBeVisible();
  await expect(page.locator('.comm-conversation')).toHaveAttribute('aria-busy', 'false');

  const reply = page.locator('.comm-messages li').filter({ hasText: 'Felt much easier today.' });
  await reply.locator('.comm-later summary').click();
  await reply.getByRole('button', { name: 'Reply later', exact: true }).click();
  const followUp = page.getByRole('dialog', { name: 'Reply later' });
  await expect(followUp.getByLabel('Follow-up')).toHaveValue('Felt much easier today.');
  await followUp.getByRole('button', { name: 'Cancel' }).click();

  // Reading the reply clears Unread but leaves it in To review until it is dealt with.
  await expect(coachThread).toHaveCount(0);
  const reviewFilter = page.getByRole('button', { name: 'To review', exact: true });
  await reviewFilter.click();
  await expect(coachThread).toHaveAttribute('aria-current', 'true');

  // Coach Messages follows the dark workspace palette and keeps desktop density.
  const sendReply = page.getByRole('button', { name: 'Send reply', exact: true });
  await expect(sendReply).toHaveCSS('background-color', coachAccent);
  await expect(sendReply).toHaveCSS('color', 'rgb(0, 0, 0)');
  await expect(reviewFilter).toHaveAttribute('aria-pressed', 'true');
  await expect(reviewFilter).toHaveCSS('background-color', coachAccentSoft);
  await expect(reviewFilter).toHaveCSS('color', coachAccent);
  await expect(coachThread).toHaveCSS('background-color', coachAccentSoft);
  await expect(page.getByLabel('Reply', { exact: true })).toHaveCSS('font-size', '14px');

  await page.getByRole('button', { name: 'Nothing needed', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Reopen', exact: true })).toBeVisible();
  await expect(coachThread).toHaveCount(0);

  const newMessage = client.getByRole('button', { name: 'New message', exact: true });
  await expect(newMessage).toBeEnabled();
  await newMessage.click();
  await expect(client.getByRole('heading', { name: 'New message', exact: true })).toBeVisible();
  await client.getByRole('button', { name: '+ Link a workout or exercise', exact: true }).click();
  await client.getByLabel('About', { exact: true }).selectOption('2026-09-09');
  const selectMetrics = await client.evaluate(() =>
    Array.from(document.querySelectorAll('.communication select')).map(select => ({
      fontSize: getComputedStyle(select).fontSize,
      height: select.getBoundingClientRect().height,
    })),
  );
  expect(selectMetrics).toHaveLength(2);
  for (const metric of selectMetrics) {
    expect(metric.fontSize).toBe('16px');
    expect(metric.height).toBeGreaterThanOrEqual(44);
  }
  await client.getByLabel('Exercise (optional)', { exact: true }).selectOption('occurrence:comm-hold');
  await client.getByLabel('Message Coach', { exact: true }).fill('Should the stretch stay on the same side?');
  await client.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(client.getByRole('heading', { name: 'Adductor hold', exact: true })).toBeVisible();
  const workoutLink = client.getByRole('link', { name: 'Back to Adductor hold' });
  await expect(workoutLink).toBeVisible();
  const workoutHref = new URL((await workoutLink.getAttribute('href'))!, 'http://127.0.0.1:4323');
  expect(workoutHref.pathname).toBe('/dashboard');
  expect(workoutHref.searchParams.get('date')).toBe('2026-09-09');
  await expect(client.locator('.comm-conversation')).toHaveAttribute('aria-busy', 'false');
  await page.reload();
  await page.getByRole('button', { name: /Adductor hold/ }).click();
  await expect(page.locator('.comm-messages').getByText('Should the stretch stay on the same side?', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Open workout: .*Sep 9/ })).toBeVisible();
  await expect(page.getByRole('link', { name: /workout →/ })).toHaveCount(0);
  await expect(page.locator('.comm-conversation')).toHaveAttribute('aria-busy', 'false');
  await page.screenshot({ path: 'test-results/playwright/client-communication.png', fullPage: true });
  await client.screenshot({ path: 'test-results/playwright/client-messages.png', fullPage: true, style: 'astro-dev-toolbar { display: none; }' });
  await client.setViewportSize({ width: 390, height: 844 });
  await expect(client.getByRole('button', { name: 'Back to messages', exact: true })).toBeVisible();
  await expect(client.locator('.comm-inbox')).toHaveCount(0);
  expect(await client.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await client.screenshot({ path: 'test-results/playwright/client-messages-mobile.png', fullPage: true, style: 'astro-dev-toolbar { display: none; }' });
  await page.getByRole('button', { name: /^Open workout: / }).click();
  await expect(page.getByRole('button', { name: 'Build', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText('Feedback · 2026-09-09', { exact: true })).toBeVisible();
  await expect(page.locator('aside').filter({ hasText: 'Feedback · 2026-09-09' }).getByText('Should the stretch stay on the same side?', { exact: true })).toBeVisible();
  await expect(page.getByText('Week of 2026-09-07', { exact: true }).first()).toBeVisible();
  await clientContext.close();
});

test('client Messages uses mobile master-detail, supports deep links, auto-scrolls long threads, and links back to workouts (#487)', async ({ page, request, browser }) => {
  // Its own clients each time, so a retry does not find the last attempt's thread too.
  const mobileEmail = `e2e-mobile-messages-${Date.now()}@example.com`;
  const otherEmail = `e2e-mobile-messages-other-${Date.now()}@example.com`;
  const workoutDate = '2026-09-09';
  const occurrenceId = 'occurrence:mobile-hold';
  const legacyDate = '2026-08-01';
  const workoutThreadId = `e2e-long-thread-${Date.now()}`;
  const generalThreadId = `e2e-general-thread-${Date.now()}`;
  const otherThreadId = `e2e-other-thread-${Date.now()}`;

  const plan = {
    name: 'Mobile Messages Client',
    email: mobileEmail,
    joined: '2026-01-01',
    trainingPlan: [{
      date: workoutDate,
      title: 'Hip stability mobile',
      nodes: [{
        kind: 'group',
        title: 'Warm-up',
        rounds: 2,
        children: [{ kind: 'prescription', occurrenceId, name: 'Adductor hold', uniform: true, perRound: [{ reps: '', duration: '30s', load: '', rpe: '' }], notes: '' }],
      }],
    }, {
      // Published before occurrence ids (#524 L12).
      date: legacyDate,
      title: 'Older full body',
      nodes: [{ kind: 'group', rounds: 1, children: [{ kind: 'prescription', name: 'Goblet squat', uniform: true, perRound: [{ reps: '8', load: '', rpe: '' }], notes: '' }] }],
    }],
  };
  for (const [recipient, data] of [
    [mobileEmail, plan],
    [otherEmail, { name: 'Other Mobile Client', email: otherEmail, joined: '2026-01-01', trainingPlan: [] }],
  ] as const) {
    const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', {
      headers: serviceHeaders,
      data: { email: recipient, data: JSON.stringify(data) },
    });
    expect(saved.status(), await saved.text()).toBe(200);
  }

  // Seed a 105-message workout-scoped thread (to exercise auto-scroll + "Earlier messages" pagination),
  // a general thread, and a foreign thread belonging to another client.
  const baseTs = Date.now() - 200_000;
  const d1 = openD1();
  try {
    d1.exec('BEGIN');
    d1.prepare('INSERT INTO client_conversations (id, client_email, title, workout_date, occurrence_id, exercise_name, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(workoutThreadId, mobileEmail, 'Adductor hold', workoutDate, occurrenceId, 'Adductor hold', baseTs + 105_000);
    const insertMsg = d1.prepare('INSERT INTO client_messages (id, conversation_id, sender, body, created_at) VALUES (?, ?, ?, ?, ?)');
    for (let i = 1; i <= 105; i++) {
      insertMsg.run(`${workoutThreadId}-m-${String(i).padStart(3, '0')}`, workoutThreadId, i % 2 === 0 ? 'coach' : 'client', `Long thread message ${i}`, baseTs + i * 1000);
    }
    d1.prepare('INSERT INTO client_conversations (id, client_email, title, workout_date, occurrence_id, exercise_name, updated_at) VALUES (?, ?, ?, NULL, NULL, NULL, ?)')
      .run(generalThreadId, mobileEmail, 'General check-in note', baseTs + 50_000);
    insertMsg.run(`${generalThreadId}-m-1`, generalThreadId, 'coach', 'General check-in note', baseTs + 50_000);
    d1.prepare('INSERT INTO client_conversations (id, client_email, title, workout_date, occurrence_id, exercise_name, updated_at) VALUES (?, ?, ?, NULL, NULL, NULL, ?)')
      .run(otherThreadId, otherEmail, 'Private other client thread', baseTs + 60_000);
    insertMsg.run(`${otherThreadId}-m-1`, otherThreadId, 'coach', 'Private other client message', baseTs + 60_000);
    d1.exec('COMMIT');
  } finally {
    d1.close();
  }

  // 1. 375px phone viewport opens to a full-screen conversation list (no 230px nested scroll box).
  const phoneContext = await browser.newContext({ viewport: { width: 375, height: 812 } });
  const phone = await phoneContext.newPage();
  const baseMessagesUrl = `http://127.0.0.1:4323/dashboard/messages?impersonate=${encodeURIComponent(mobileEmail)}`;
  await phone.goto(baseMessagesUrl);
  await expect(phone.locator('.comm-inbox')).toBeVisible();
  await expect(phone.locator('.comm-conversation')).toHaveCount(0);
  await expect(phone.getByRole('heading', { name: 'Messages', level: 1, exact: true })).toBeVisible();
  const listMetrics = await phone.evaluate(() => {
    const inbox = document.querySelector('.comm-inbox')!;
    const list = document.querySelector('.comm-inbox ul')!;
    const newBtn = document.querySelector('.communication button[data-new-message]')!;
    const refreshBtn = document.querySelector('.communication button[aria-label="Refresh conversations"]')!;
    const buttons = Array.from(document.querySelectorAll('.communication button'));
    return {
      scrollWidth: document.documentElement.scrollWidth,
      listMaxHeight: getComputedStyle(list).maxHeight,
      listOverflowY: getComputedStyle(list).overflowY,
      newBtnBg: getComputedStyle(newBtn).backgroundColor,
      refreshBtnBg: getComputedStyle(refreshBtn).backgroundColor,
      refreshWidth: refreshBtn.getBoundingClientRect().width,
      inboxWidth: inbox.getBoundingClientRect().width,
      minButtonHeight: Math.min(...buttons.map(button => button.getBoundingClientRect().height)),
    };
  });
  expect(listMetrics.scrollWidth).toBeLessThanOrEqual(375);
  expect(listMetrics.listMaxHeight).toBe('none');
  expect(listMetrics.listOverflowY).toBe('visible');
  expect(listMetrics.newBtnBg).toBe('rgb(40, 80, 200)');
  expect(listMetrics.refreshBtnBg).toBe('rgba(0, 0, 0, 0)');
  expect(listMetrics.refreshWidth).toBeLessThan(listMetrics.inboxWidth * 0.5);
  expect(listMetrics.minButtonHeight).toBeGreaterThanOrEqual(44);
  await phone.screenshot({ path: 'test-results/playwright/client-messages-mobile-list.png', fullPage: true, style: 'astro-dev-toolbar { display: none; }' });

  // 2. Tapping a long workout-scoped thread opens full-width detail view with sticky Back button, auto-scrolls to latest,
  //    preserves scroll position on "Earlier messages", honors unsaved-draft confirmation, and links to the workout.
  await phone.getByRole('button', { name: /Adductor hold/ }).click();
  await expect(phone.locator('.comm-conversation')).toBeVisible();
  await expect(phone.locator('.comm-inbox')).toHaveCount(0);
  await expect(phone.getByRole('heading', { name: 'Messages', level: 1 })).toHaveCount(0);
  const backButton = phone.getByRole('button', { name: 'Back to messages', exact: true });
  await expect(backButton).toBeVisible();
  const latestMsg = phone.locator('.comm-messages li[data-message-id]').filter({ hasText: 'Long thread message 105' });
  await expect(latestMsg).toBeVisible();
  await expect(latestMsg).toBeInViewport();
  await expect(backButton).toBeInViewport();
  expect(await phone.evaluate(() => window.scrollY)).toBeGreaterThan(0);

  // Sending a reply keeps both the newest message and sticky Back bar in view.
  await phone.getByLabel('Reply', { exact: true }).fill('Long thread message 106');
  await phone.getByRole('button', { name: 'Send reply', exact: true }).click();
  const sentMsg = phone.locator('.comm-messages li[data-message-id]').filter({ hasText: 'Long thread message 106' });
  await expect(sentMsg).toBeVisible();
  await expect(sentMsg).toBeInViewport();
  await expect(backButton).toBeInViewport();
  expect(await phone.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await phone.screenshot({ path: 'test-results/playwright/client-messages-mobile-thread.png', style: 'astro-dev-toolbar { display: none; }' });

  // "Earlier messages" prepends older messages without jumping back to the bottom.
  // After sending message 106, the 100-message page starts at message 7. Until
  // the send has refreshed the page, message 6 is still there, and losing it moves the rest.
  const earlierBtn = phone.getByRole('button', { name: 'Earlier messages', exact: true });
  await expect(earlierBtn).toBeEnabled();
  await phone.evaluate(() => window.scrollTo(0, 0));
  const anchorMsg = phone.locator('.comm-messages li[data-message-id]').filter({ has: phone.locator('p', { hasText: /^Long thread message 7$/ }) });
  const anchorTopBefore = await anchorMsg.evaluate(el => el.getBoundingClientRect().top);
  await earlierBtn.click();
  await expect(phone.locator('.comm-messages li[data-message-id]').filter({ has: phone.locator('p', { hasText: /^Long thread message 1$/ }) })).toBeAttached();
  const anchorTopAfter = await anchorMsg.evaluate(el => el.getBoundingClientRect().top);
  expect(Math.abs(anchorTopAfter - anchorTopBefore)).toBeLessThanOrEqual(8);
  await expect(sentMsg).not.toBeInViewport();

  // Friendly workout link navigates to /dashboard?date=2026-09-09 (and preserves impersonate in dev/e2e).
  await phone.evaluate(() => window.scrollTo(0, 0));
  const mobileWorkoutLink = phone.getByRole('link', { name: 'Back to Adductor hold' });
  await expect(mobileWorkoutLink).toBeVisible();
  const mobileWorkoutUrl = new URL((await mobileWorkoutLink.getAttribute('href'))!, 'http://127.0.0.1:4323');
  expect(mobileWorkoutUrl.pathname).toBe('/dashboard');
  expect(mobileWorkoutUrl.searchParams.get('date')).toBe(workoutDate);

  // Back honors unsaved-draft confirmation (dismiss stays; accept returns to list).
  await phone.getByRole('textbox', { name: 'Reply', exact: true }).fill('Draft that should prompt');
  phone.once('dialog', dialog => dialog.dismiss());
  await phone.getByRole('button', { name: 'Back to messages', exact: true }).click();
  await expect(phone.locator('.comm-conversation')).toBeVisible();
  await expect(phone.getByRole('textbox', { name: 'Reply', exact: true })).toHaveValue('Draft that should prompt');
  phone.once('dialog', dialog => dialog.accept());
  await phone.getByRole('button', { name: 'Back to messages', exact: true }).click();
  await expect(phone.locator('.comm-inbox')).toBeVisible();
  await expect(phone.locator('.comm-conversation')).toHaveCount(0);

  // Going back clears the active thread, so refreshing the inbox keeps a new reply on that thread unread and reveals the Unread filter.
  const newReply = await request.post(`${admin}?email=${encodeURIComponent(mobileEmail)}`, {
    headers: serviceHeaders,
    data: { action: 'send', messageId: crypto.randomUUID(), conversationId: workoutThreadId, body: 'New coach reply after back', notify: false },
  });
  expect(newReply.status(), await newReply.text()).toBe(200);
  await phone.getByRole('button', { name: 'Refresh conversations', exact: true }).click();
  await expect(phone.getByRole('button', { name: /Adductor hold/ }).locator('.comm-unread')).toBeVisible();
  await expect(phone.getByRole('group', { name: 'Filter conversations' }).getByRole('button', { name: 'Unread', exact: true })).toBeVisible();

  // General thread has no workout link; New message opens full-width composer with Back.
  // Each is opened and left by keyboard: the thread's heading takes focus, and Back returns it to the
  // inbox button that opened the thread, since both views replace the focused button (#524 L3).
  const generalButton = phone.getByRole('button', { name: /General check-in note/ });
  await generalButton.focus();
  await phone.keyboard.press('Enter');
  await expect(phone.getByRole('heading', { name: 'General check-in note', exact: true })).toBeVisible();
  await expect(phone.getByRole('heading', { name: 'General check-in note', exact: true })).toBeFocused();
  await expect(phone.getByRole('link', { name: /workout →/ })).toHaveCount(0);
  await phone.getByRole('button', { name: 'Back to messages', exact: true }).focus();
  await phone.keyboard.press('Enter');
  await expect(generalButton).toBeFocused();
  await phone.getByRole('button', { name: 'New message', exact: true }).focus();
  await phone.keyboard.press('Enter');
  await expect(phone.getByRole('heading', { name: 'New message', exact: true })).toBeVisible();
  await expect(phone.getByRole('heading', { name: 'New message', exact: true })).toBeFocused();
  await expect(phone.getByRole('button', { name: 'Back to messages', exact: true })).toBeVisible();
  await phone.getByRole('button', { name: 'Back to messages', exact: true }).focus();
  await phone.keyboard.press('Enter');
  await expect(phone.getByRole('button', { name: 'New message', exact: true })).toBeFocused();

  // 3. Deep links (?conversationId=, ?compose=1, ?occurrenceId=...&formCheck=1) land directly in thread/composer on mobile.
  await phone.goto(`${baseMessagesUrl}&conversationId=${encodeURIComponent(workoutThreadId)}`);
  await expect(phone.locator('.comm-conversation')).toBeVisible();
  await expect(phone.locator('.comm-inbox')).toHaveCount(0);
  await expect(phone.getByRole('button', { name: 'Back to messages', exact: true })).toBeInViewport();
  await expect(phone.locator('.comm-messages li[data-message-id]').filter({ hasText: 'New coach reply after back' })).toBeInViewport();

  // Unknown or another client's ?conversationId= is a safe no-op (no error banner, stays on conversation list).
  for (const invalidId of ['missing-thread-id', otherThreadId]) {
    await phone.goto(`${baseMessagesUrl}&conversationId=${encodeURIComponent(invalidId)}`);
    await expect(phone.locator('.comm-inbox')).toBeVisible();
    await expect(phone.locator('.comm-conversation')).toHaveCount(0);
    await expect(phone.getByRole('alert')).toHaveCount(0);
    await expect(phone.getByText('Private other client message')).toHaveCount(0);
  }

  await phone.goto(`${baseMessagesUrl}&compose=1`);
  await expect(phone.locator('.comm-conversation')).toBeVisible();
  await expect(phone.locator('.comm-inbox')).toHaveCount(0);
  await expect(phone.getByRole('heading', { name: 'New message', exact: true })).toBeVisible();
  await expect(phone.getByRole('button', { name: 'Back to messages', exact: true })).toBeVisible();
  await expect(phone.getByLabel('Message Coach', { exact: true })).toBeFocused();
  expect(new URL(phone.url()).searchParams.has('compose')).toBe(false);

  // Form Check on an exercise with an unread conversation loads it once: the inbox, the occurrence lookup's
  // detail, and one read acknowledgement, with no second detail or inbox fetch (#524 L8).
  const unreadReply = await request.post(`${admin}?email=${encodeURIComponent(mobileEmail)}`, {
    headers: serviceHeaders,
    data: { action: 'send', messageId: crypto.randomUUID(), conversationId: workoutThreadId, body: 'Coach reply before form check', notify: false },
  });
  expect(unreadReply.status(), await unreadReply.text()).toBe(200);
  const formCheckRequests: string[] = [];
  const recordFormCheckRequest = (item: import('@playwright/test').Request) => {
    const url = new URL(item.url());
    if (url.pathname === '/api/communication') formCheckRequests.push(`${item.method()} ${[...url.searchParams.keys()].filter(key => key !== 'impersonate').sort().join(',')}`);
  };
  phone.on('request', recordFormCheckRequest);
  const readAcknowledged = phone.waitForResponse(response => new URL(response.url()).pathname === '/api/communication' && response.request().method() === 'POST');
  await phone.goto(`${baseMessagesUrl}&workoutDate=${encodeURIComponent(workoutDate)}&occurrenceId=${encodeURIComponent(occurrenceId)}&formCheck=1`);
  await expect(phone.locator('.comm-conversation')).toBeVisible();
  await expect(phone.locator('.comm-inbox')).toHaveCount(0);
  await expect(phone.getByRole('heading', { name: 'Adductor hold', exact: true })).toBeVisible();
  await expect(phone.getByRole('note').filter({ hasText: 'Form check:' })).toBeVisible();
  await expect(phone.getByRole('button', { name: 'Back to messages', exact: true })).toBeVisible();
  await expect(phone.locator('.comm-messages li[data-message-id]').filter({ hasText: 'Coach reply before form check' })).toBeVisible();
  expect((await readAcknowledged).request().postDataJSON()).toMatchObject({ action: 'read', conversationId: workoutThreadId });
  await phone.getByRole('button', { name: 'Back to messages', exact: true }).click();
  await expect(phone.getByRole('button', { name: /Adductor hold/ })).toBeVisible();
  await expect(phone.getByRole('button', { name: /Adductor hold/ }).locator('.comm-unread')).toHaveCount(0);
  phone.off('request', recordFormCheckRequest);
  expect(formCheckRequests).toEqual(['GET filter', 'GET occurrenceId', 'POST ']);
  await phone.getByRole('button', { name: /Adductor hold/ }).click();

  // Clicking the workout link navigates straight to that workout date (#483).
  await phone.evaluate(() => window.scrollTo(0, 0));
  await phone.getByRole('link', { name: 'Back to Adductor hold' }).click();
  await expect(phone).toHaveURL(new RegExp(`/dashboard\\?date=${workoutDate}`));
  await expect(phone.getByRole('heading', { name: 'Hip stability mobile', exact: true })).toBeVisible();

  expect(new URL(phone.url()).searchParams.get('occurrenceId')).toBe(occurrenceId);
  const exerciseRow = phone.locator('[data-exercise-occurrence]').filter({ hasText: 'Adductor hold' }).first();
  await expect(exerciseRow).toBeFocused();
  const check = exerciseRow.getByRole('link', { name: 'Form check for Adductor hold' });
  const workoutUrl = phone.url();
  await check.click();
  const dialog = phone.getByRole('dialog', { name: 'Form check' });
  await expect(dialog).toContainText('Coach reply before form check');
  await expect(phone).toHaveURL(workoutUrl);
  await dialog.getByRole('textbox').fill('Draft');
  phone.once('dialog', popup => popup.dismiss());
  await phone.keyboard.press('Escape');
  await expect(dialog.getByRole('textbox')).toHaveValue('Draft');
  await dialog.getByRole('textbox').fill('');
  await phone.keyboard.press('Escape');
  await expect(check).toBeFocused();

  const stale = new URL(workoutUrl);
  stale.searchParams.set('occurrenceId', 'removed-exercise');
  await phone.goto(stale.href);
  await expect(phone.getByText('The exercise from your message is no longer on this day.')).toBeVisible();
  await expect(phone.getByRole('heading', { name: 'Hip stability mobile', exact: true })).toBeVisible();

  // A row without an occurrence id offers a workout-level form check that opens a composer linked to its workout (#524 L12).
  await phone.goto(`http://127.0.0.1:4323/dashboard?date=${legacyDate}&impersonate=${encodeURIComponent(mobileEmail)}`);
  await expect(phone.getByRole('link', { name: 'Form check for Goblet squat', exact: true })).toHaveCount(0);
  await phone.getByRole('link', { name: 'Workout form check, from Goblet squat', exact: true }).click();
  const sheet = phone.getByRole('dialog', { name: 'Form check' });
  await expect(sheet.getByRole('note')).toContainText('Form check:');
  expect(new URL(phone.url()).searchParams.get('date')).toBe(legacyDate);
  await expect(sheet.getByRole('textbox')).toBeVisible();
  await sheet.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(phone.getByRole('link', { name: 'Workout form check, from Goblet squat' })).toBeFocused();
  await phoneContext.close();

  // 4. Desktop ?conversationId= deep link opens the thread alongside the list and scrolls latest message into view.
  const desktopContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const desktop = await desktopContext.newPage();
  await desktop.goto(`${baseMessagesUrl}&conversationId=${encodeURIComponent(workoutThreadId)}`);
  await expect(desktop.locator('.comm-inbox')).toBeVisible();
  await expect(desktop.locator('.comm-conversation')).toBeVisible();
  await expect(desktop.locator('.comm-messages li[data-message-id]').filter({ hasText: 'New coach reply after back' })).toBeInViewport();
  await expect(desktop.getByRole('button', { name: 'Back to messages' })).toHaveCount(0);
  await desktopContext.close();

  // 5. Coach OS Messages keeps its existing desktop and mobile layout and scroll behavior untouched.
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(`/builder/${encodeURIComponent(mobileEmail)}?view=messages`);
  await expect(page.locator('.comm-inbox')).toBeVisible();
  await expect(page.locator('.comm-conversation')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Back to messages' })).toHaveCount(0);
  expect(await page.locator('.comm-inbox ul').evaluate(el => getComputedStyle(el).maxHeight)).toBe('230px');
  await page.getByRole('button', { name: /Adductor hold/ }).click();
  const coachLatest = page.locator('.comm-messages li').filter({ hasText: 'New coach reply after back' });
  await expect(coachLatest).toBeAttached();
  await expect(coachLatest).not.toBeInViewport();
  await expect(page.locator('.comm-inbox')).toBeInViewport();
});

test('communication endpoints enforce recipient, role, origin, and no-store', async ({ request }) => {
  const owner = 'e2e-message-owner@example.com';
  const other = 'e2e-message-other@example.com';
  for (const recipient of [owner, other]) {
    const response = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', { headers: serviceHeaders, data: { email: recipient, data: JSON.stringify({ name: 'Access fixture', email: recipient, joined: '2026-01-01', trainingPlan: [] }) } });
    expect(response.status()).toBe(200);
  }
  const response = await request.post(`${admin}?email=${encodeURIComponent(owner)}`, { headers: serviceHeaders, data: { action: 'send', messageId: crypto.randomUUID(), body: 'Only the selected recipient may read this.', notify: false } });
  expect(response.status()).toBe(200);
  const { message } = await response.json();
  const origin = 'http://127.0.0.1:4323';
  const ownerUrl = `${origin}/api/communication?impersonate=${encodeURIComponent(owner)}`;
  const wrong = await request.get(`${origin}/api/communication?impersonate=${encodeURIComponent(other)}&conversationId=${encodeURIComponent(message.conversation_id)}`);
  expect(wrong.status()).toBe(404);
  const privateAction = await request.post(ownerUrl, { headers: { Origin: origin }, data: { action: 'brief', summary: 'Not permitted', privateNote: 'Not permitted' } });
  expect(privateAction.status()).toBe(403);
  const crossOrigin = await request.post(ownerUrl, { headers: { Origin: 'https://untrusted.invalid' }, data: { action: 'send', messageId: crypto.randomUUID(), body: 'Not permitted', notify: false } });
  expect(crossOrigin.status()).toBe(403);
  const inbox = await request.get(ownerUrl);
  expect(inbox.status()).toBe(200);
  expect(inbox.headers()['cache-control']).toContain('no-store');
  // Port 4324 intentionally inject every request as the service identity. The
  // 4321 fixture boundary supplies no service credentials and proves rejection.
  const notService = await request.get(`http://127.0.0.1:4321/api/admin/communication?email=${encodeURIComponent(owner)}`);
  expect(notService.status()).toBe(401);
});

test('a sent coach reply is saved for the client file in one action and queued for the next brief (issue #295)', async ({ page, request }) => {
  const noteEmail = 'e2e-file-note@example.com';
  const plan = { name: 'File Note Client', email: noteEmail, joined: '2026-01-01', trainingPlan: [] };
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', { headers: serviceHeaders, data: { email: noteEmail, data: JSON.stringify(plan) } });
  expect(saved.status(), await saved.text()).toBe(200);
  const reply = `Compensation spotted: left knee drifts in at the bottom. Slow the descent. ${Date.now()}`;
  await page.goto(`/builder/${encodeURIComponent(noteEmail)}?view=messages`);
  await page.getByLabel('Message File Note Client', { exact: true }).fill(reply);
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.getByText('Message sent to the dashboard.', { exact: true })).toBeVisible();
  const sent = page.locator('.comm-messages li.comm-from-coach').filter({ hasText: reply });

  await sent.getByRole('button', { name: 'Save to client file', exact: true }).click();
  await expect(sent.getByText('Saved for the client file · the next brief proposes it', { exact: true })).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: new RegExp(reply.slice(0, 30)) }).click();
  await expect(sent.getByText('Saved for the client file · the next brief proposes it', { exact: true })).toBeVisible();

  // Trim the note while it waits.
  await sent.getByRole('button', { name: 'Edit note', exact: true }).click();
  await sent.getByRole('textbox', { name: 'Note for the client file', exact: true }).fill('Compensation spotted: left knee drifts in at the bottom.');
  await sent.getByRole('button', { name: 'Save note', exact: true }).click();
  await expect(sent.getByText('Note: Compensation spotted: left knee drifts in at the bottom.', { exact: true })).toBeVisible();
  await page.screenshot({ path: 'test-results/playwright/coach-reply-file-note.png', fullPage: true });

  // The brief's read sees the trimmed note; once resolved it leaves the queue and the reply says so.
  const queueUrl = `${admin}?email=${encodeURIComponent(noteEmail)}&view=file-notes`;
  const queued = await (await request.get(queueUrl, { headers: serviceHeaders })).json();
  expect(queued.fileNotes).toHaveLength(1);
  expect(queued.fileNotes[0].note).toBe('Compensation spotted: left knee drifts in at the bottom.');
  const resolved = await request.post(`${admin}?email=${encodeURIComponent(noteEmail)}`, { headers: serviceHeaders, data: { action: 'file-note-resolve', messageId: queued.fileNotes[0].message_id, outcome: 'approved' } });
  expect(resolved.status(), await resolved.text()).toBe(200);
  expect((await (await request.get(queueUrl, { headers: serviceHeaders })).json()).fileNotes).toHaveLength(0);
  await page.reload();
  await page.getByRole('button', { name: new RegExp(reply.slice(0, 30)) }).click();
  await expect(sent.getByText('Added to the client file', { exact: true })).toBeVisible();
  await expect(sent.getByRole('button', { name: 'Edit note' })).toHaveCount(0);
});

test('client stages form-check video before sending, can change or remove it, guards unsaved drafts, and can send without text (#490)', async ({ browser, request }) => {
  const stageEmail = 'e2e-stage-video@example.com';
  const plan = { name: 'Stage Video Client', email: stageEmail, joined: '2026-01-01', trainingPlan: [] };
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', { headers: serviceHeaders, data: { email: stageEmail, data: JSON.stringify(plan) } });
  expect(saved.status(), await saved.text()).toBe(200);
  const firstThread = await request.post(`${admin}?email=${encodeURIComponent(stageEmail)}`, {
    headers: serviceHeaders,
    data: { action: 'send', messageId: crypto.randomUUID(), body: 'First check-in thread', notify: false },
  });
  expect(firstThread.status(), await firstThread.text()).toBe(200);
  const secondThread = await request.post(`${admin}?email=${encodeURIComponent(stageEmail)}`, {
    headers: serviceHeaders,
    data: { action: 'send', messageId: crypto.randomUUID(), body: 'Second check-in thread', notify: false },
  });
  expect(secondThread.status(), await secondThread.text()).toBe(200);

  const clientContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const client = await clientContext.newPage();
  const videoPosts: string[] = [];
  client.on('request', item => {
    if (item.method() === 'POST' && new URL(item.url()).pathname === '/api/communication/videos') videoPosts.push(item.url());
  });
  await client.goto(`http://127.0.0.1:4323/dashboard/messages?impersonate=${encodeURIComponent(stageEmail)}`);
  await client.getByRole('button', { name: /First check-in thread/ }).click();
  await expect(client.getByRole('heading', { name: 'First check-in thread', exact: true })).toBeVisible();
  await expect(client.getByLabel('Record or choose a video')).toBeEnabled();

  const fixture = (name: string) => path.join('e2e', 'fixtures', name);
  const staged = client.getByRole('list', { name: 'Attachments to send' });
  const sendReply = client.getByRole('button', { name: 'Send reply', exact: true });
  await expect(sendReply).toBeDisabled();

  // >2-minute video is refused at staging time without uploading.
  await client.getByLabel('Record or choose a video').setInputFiles(fixture('client-video-125s.webm'));
  await expect(client.getByRole('alert')).toContainText('Videos can be up to 2 minutes. Try trimming it in Photos, then send it again.');
  await expect(staged).toHaveCount(0);
  expect(videoPosts).toHaveLength(0);

  // Picking a valid video stages it without uploading; label changes to "Change video" and Send is enabled even with empty text.
  await client.getByLabel('Record or choose a video').setInputFiles(fixture('client-video-3s.webm'));
  await expect(staged).toBeVisible();
  await expect(staged).toContainText('client-video-3s.webm · 0:03');
  await expect(client.getByLabel('Change video')).toBeVisible();
  await expect(sendReply).toBeEnabled();
  expect(videoPosts).toHaveLength(0);

  // Picking an invalid replacement shows the error and preserves the staged video.
  await client.getByLabel('Change video').setInputFiles(fixture('client-video-125s.webm'));
  await expect(client.getByRole('alert')).toContainText('Videos can be up to 2 minutes.');
  await expect(staged).toContainText('client-video-3s.webm · 0:03');

  // Picking another valid video via "Change video" replaces the staged video cleanly.
  const clipBytes = readFileSync(fixture('client-video-3s.webm'));
  await client.getByLabel('Change video').setInputFiles({ name: 'second-angle.webm', mimeType: 'video/webm', buffer: clipBytes });
  await expect(staged).toContainText('second-angle.webm · 0:03');
  await expect(client.getByRole('alert')).toHaveCount(0);
  expect(videoPosts).toHaveLength(0);

  // Switching threads with a staged video triggers the unsaved-draft guard (dismiss keeps it; accept discards it).
  client.once('dialog', dialog => { expect(dialog.message()).toBe('Discard this unsent message?'); return dialog.dismiss(); });
  await client.getByRole('button', { name: /Second check-in thread/ }).click();
  await expect(client.getByRole('heading', { name: 'First check-in thread', exact: true })).toBeVisible();
  await expect(staged).toContainText('second-angle.webm · 0:03');

  // Closing/leaving the tab triggers beforeunload while a video is staged.
  const beforeUnloadPrevented = await client.evaluate(() => {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  });
  expect(beforeUnloadPrevented).toBe(true);

  // Remove clears the staged video, disables empty Send, and clears the unsaved-draft guard.
  await staged.getByRole('button', { name: 'Remove second-angle.webm' }).click();
  await expect(staged).toHaveCount(0);
  await expect(client.getByLabel('Record or choose a video')).toBeVisible();
  await expect(sendReply).toBeDisabled();
  const afterRemovePrevented = await client.evaluate(() => {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  });
  expect(afterRemovePrevented).toBe(false);

  // Stage again, confirm thread-switch discards it when accepted, then send a video with empty text on the second thread.
  await client.getByLabel('Record or choose a video').setInputFiles(fixture('client-video-3s.webm'));
  await expect(staged).toContainText('client-video-3s.webm · 0:03');
  client.once('dialog', dialog => dialog.accept());
  await client.getByRole('button', { name: /Second check-in thread/ }).click();
  await expect(client.getByRole('heading', { name: 'Second check-in thread', exact: true })).toBeVisible();
  await expect(staged).toHaveCount(0);
  await expect(client.getByLabel('Record or choose a video')).toBeEnabled();

  await client.getByLabel('Record or choose a video').setInputFiles(fixture('client-video-3s.webm'));
  await expect(staged).toContainText('client-video-3s.webm · 0:03');
  await expect(client.getByLabel('Reply', { exact: true })).toHaveValue('');
  await expect(sendReply).toBeEnabled();

  // While the storage POST is pending, thread switching, New message, and the textarea lock; on a 500 failure the draft unlocks for retry.
  let releasePendingPost: (() => void) | null = null;
  let postAttempt = 0;
  await client.route('**/api/communication/videos*', async route => {
    if (route.request().method() !== 'POST' || new URL(route.request().url()).pathname !== '/api/communication/videos') return route.fallback();
    postAttempt += 1;
    if (postAttempt === 1) {
      await new Promise<void>(resolve => { releasePendingPost = resolve; });
      return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Temporary server error.' }) });
    }
    return route.fallback();
  });

  await sendReply.click();
  await expect.poll(() => releasePendingPost !== null).toBe(true);
  await expect(client.getByLabel('Reply', { exact: true })).toBeDisabled();
  await expect(client.getByRole('button', { name: 'New message', exact: true })).toBeDisabled();
  await expect(client.getByRole('button', { name: /First check-in thread/ })).toBeDisabled();
  releasePendingPost!();
  await expect(client.getByText('Temporary server error.')).toBeVisible();
  await expect(client.getByLabel('Reply', { exact: true })).toBeEnabled();
  await expect(staged).toContainText('client-video-3s.webm · 0:03');

  const started = client.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/communication/videos');
  await client.getByRole('button', { name: 'Resume upload', exact: true }).click();
  const startResponse = await started;
  expect(startResponse.status(), await startResponse.text()).toBe(200);
  const startBody = await startResponse.json() as { message: { body: string; video: { status: string } } };
  expect(startBody.message).toMatchObject({ body: '', video: { status: 'uploading' } });
  await expect(staged).toHaveCount(0);
  await expect(client.getByText('Video sent. It will play here once it has processed.', { exact: true })).toBeVisible({ timeout: 30_000 });
  expect(videoPosts).toHaveLength(2);
  await clientContext.close();
});

test('dashboard tab bar shows cobalt unread count on desktop and mobile and clears it after reading (#488)', async ({ browser, request }) => {
  const badgeEmail = `e2e-unread-badge-${Date.now()}@example.com`;
  const plan = { name: 'Unread Badge Client', email: badgeEmail, joined: '2026-01-01', trainingPlan: [] };
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', {
    headers: serviceHeaders,
    data: { email: badgeEmail, data: JSON.stringify(plan) },
  });
  expect(saved.status(), await saved.text()).toBe(200);

  for (const body of ['First unread coach note', 'Second unread coach note']) {
    const sent = await request.post(`${admin}?email=${encodeURIComponent(badgeEmail)}`, {
      headers: serviceHeaders,
      data: { action: 'send', messageId: crypto.randomUUID(), body, notify: false },
    });
    expect(sent.status(), await sent.text()).toBe(200);
  }

  const clientContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const client = await clientContext.newPage();
  const dashboardUrl = `http://127.0.0.1:4323/dashboard?impersonate=${encodeURIComponent(badgeEmail)}`;
  const messagesUrl = `http://127.0.0.1:4323/dashboard/messages?impersonate=${encodeURIComponent(badgeEmail)}`;

  // Desktop top bar shows cobalt pill with count 2 and announces "Messages (2 unread)".
  await client.goto(dashboardUrl);
  const closeDevSwitcher = client.getByRole('button', { name: '✕', exact: true });
  if (await closeDevSwitcher.isVisible()) await closeDevSwitcher.click();
  const desktopNav = client.getByRole('navigation', { name: 'Dashboard', exact: true }).first();
  const desktopMessagesLink = desktopNav.getByRole('link', { name: 'Messages (2 unread)', exact: true });
  await expect(desktopMessagesLink).toBeVisible();
  const desktopBadge = desktopMessagesLink.locator('span[aria-hidden="true"]');
  await expect(desktopBadge).toHaveText('2');
  const desktopBadgeStyle = await desktopBadge.evaluate(el => ({
    bg: getComputedStyle(el).backgroundColor,
    color: getComputedStyle(el).color,
  }));
  expect(desktopBadgeStyle).toEqual({ bg: 'rgb(40, 80, 200)', color: 'rgb(255, 255, 255)' });
  await client.screenshot({ path: 'test-results/playwright/dashboard-unread-badge-desktop.png', style: 'astro-dev-toolbar { display: none; }' });

  // Narrow desktop (710px) keeps the first tab's icon inside the scrollable row instead of clipping left.
  await client.setViewportSize({ width: 710, height: 800 });
  const workoutLeft = await desktopNav.getByRole('link', { name: 'Workout', exact: true }).evaluate(el => el.getBoundingClientRect().left);
  expect(workoutLeft).toBeGreaterThanOrEqual(0);

  // Mobile bottom bar shows the cobalt badge on the Messages tab without overflowing the bar.
  await client.setViewportSize({ width: 375, height: 812 });
  const mobileNav = client.getByRole('navigation', { name: 'Dashboard', exact: true }).last();
  const mobileMessagesLink = mobileNav.getByRole('link', { name: 'Messages (2 unread)', exact: true });
  await expect(mobileMessagesLink).toBeVisible();
  const mobileBadge = mobileMessagesLink.locator('span[aria-hidden="true"]');
  await expect(mobileBadge).toHaveText('2');
  const mobileMetrics = await mobileNav.evaluate((nav) => {
    const badge = nav.querySelector('a[href="/dashboard/messages"] span[aria-hidden="true"]')!;
    const navRect = nav.getBoundingClientRect();
    const badgeRect = badge.getBoundingClientRect();
    return {
      bg: getComputedStyle(badge).backgroundColor,
      color: getComputedStyle(badge).color,
      scrollWidth: document.documentElement.scrollWidth,
      insideTop: badgeRect.top >= navRect.top,
      insideBottom: badgeRect.bottom <= navRect.bottom,
    };
  });
  expect(mobileMetrics).toEqual({
    bg: 'rgb(40, 80, 200)',
    color: 'rgb(255, 255, 255)',
    scrollWidth: 375,
    insideTop: true,
    insideBottom: true,
  });
  await client.screenshot({ path: 'test-results/playwright/dashboard-unread-badge-mobile.png', style: 'astro-dev-toolbar { display: none; }' });

  // Reading one thread drops the badge from 2 to 1 on subsequent load; reading the second removes it.
  await client.setViewportSize({ width: 1280, height: 800 });
  await client.goto(messagesUrl);
  const waitRead = () => client.waitForResponse(response =>
    response.request().method() === 'POST'
    && new URL(response.url()).pathname === '/api/communication'
    && response.request().postDataJSON()?.action === 'read');

  const firstRead = waitRead();
  await client.getByRole('button', { name: /First unread coach note/ }).click();
  expect((await firstRead).status()).toBe(200);

  await client.goto(dashboardUrl);
  await expect(desktopNav.getByRole('link', { name: 'Messages (1 unread)', exact: true })).toBeVisible();
  await expect(desktopNav.getByRole('link', { name: 'Messages (1 unread)', exact: true }).locator('span[aria-hidden="true"]')).toHaveText('1');

  await client.goto(messagesUrl);
  const secondRead = waitRead();
  await client.getByRole('button', { name: /Second unread coach note/ }).click();
  expect((await secondRead).status()).toBe(200);

  await client.goto(dashboardUrl);
  const clearMessagesLink = desktopNav.getByRole('link', { name: 'Messages', exact: true });
  await expect(clearMessagesLink).toBeVisible();
  await expect(clearMessagesLink.locator('span[aria-hidden="true"]')).toHaveCount(0);
  await client.setViewportSize({ width: 375, height: 812 });
  const clearMobileLink = mobileNav.getByRole('link', { name: 'Messages', exact: true });
  await expect(clearMobileLink).toBeVisible();
  await expect(clearMobileLink.locator('span[aria-hidden="true"]')).toHaveCount(0);

  await clientContext.close();
});

test('a push tap on the open Messages page refreshes the inbox, keeps the draft and reads only the open conversation (#524 L7)', async ({ browser, request }) => {
  const pushEmail = `e2e-push-refresh-${Date.now()}@example.com`;
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', {
    headers: serviceHeaders,
    data: { email: pushEmail, data: JSON.stringify({ name: 'Push Refresh Client', email: pushEmail, joined: '2026-01-01', trainingPlan: [] }) },
  });
  expect(saved.status(), await saved.text()).toBe(200);
  const send = async (body: string) => {
    const sent = await request.post(`${admin}?email=${encodeURIComponent(pushEmail)}`, {
      headers: serviceHeaders,
      data: { action: 'send', messageId: crypto.randomUUID(), body, notify: false },
    });
    expect(sent.status(), await sent.text()).toBe(200);
  };
  await send('Open thread note');
  await send('Other unread note');

  const clientContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const client = await clientContext.newPage();
  await client.goto(`http://127.0.0.1:4323/dashboard/messages?impersonate=${encodeURIComponent(pushEmail)}`);
  const opened = client.waitForResponse(response => response.request().method() === 'POST' && response.request().postDataJSON()?.action === 'read');
  await client.getByRole('button', { name: /Open thread note/ }).click();
  expect((await opened).status()).toBe(200);
  await client.getByLabel('Reply', { exact: true }).fill('Draft kept across the refresh');

  // A new conversation arrives while the page sits idle; nothing on it changes.
  await send('Arrived while away');
  await expect(client.getByRole('button', { name: /Arrived while away/ })).toHaveCount(0);

  // public/sw.js posts this when a notification tap focuses the page as it is.
  await client.evaluate(() => navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'notification-refresh' } })));
  await expect(client.getByRole('button', { name: /Arrived while away/ })).toBeVisible();
  await expect(client.getByRole('button', { name: 'Refresh conversations', exact: true }).first()).toBeEnabled();
  // By role: React mirrors the draft into the textarea's text, which joins the label's text.
  await expect(client.getByRole('textbox', { name: 'Reply', exact: true })).toHaveValue('Draft kept across the refresh');
  await expect(client.getByText('Open thread note', { exact: true }).last()).toBeVisible();

  const d1 = openD1();
  try {
    const reads = d1.prepare('SELECT title, client_read_at FROM client_conversations WHERE client_email = ? ORDER BY title').all(pushEmail) as Array<{ title: string; client_read_at: number }>;
    expect(reads.map(row => [row.title, row.client_read_at > 0])).toEqual([
      ['Arrived while away', false],
      ['Open thread note', true],
      ['Other unread note', false],
    ]);
  } finally {
    d1.close();
  }
  await clientContext.close();
});

test('post-workout feedback routes into Messages, joins the workout thread, and session recap links carry context (#489)', async ({ browser, request }) => {
  const feedbackEmail = `e2e-feedback-messages-${Date.now()}@example.com`;
  const pad = (value: number) => String(value).padStart(2, '0');
  const now = new Date();
  const workoutDate = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const plan = {
    name: 'Feedback Flow Client',
    email: feedbackEmail,
    joined: '2026-01-01',
    trainingPlan: [{
      date: workoutDate,
      title: 'Full body strength',
      nodes: [{
        kind: 'prescription',
        occurrenceId: 'occurrence:fb-squat',
        name: 'Goblet squat',
        uniform: true,
        perRound: [{ reps: '10', load: '', rpe: '' }],
        notes: '',
      }],
    }],
  };
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', {
    headers: serviceHeaders,
    data: { email: feedbackEmail, data: JSON.stringify(plan) },
  });
  expect(saved.status(), await saved.text()).toBe(200);

  // Seed two published session recaps (latest + older) for the recap cross-link checks.
  for (const item of [
    { sessionId: 'recap-latest-489', date: '2026-09-15', overview: 'Latest recap overview.' },
    { sessionId: 'recap-older-489', date: '2026-08-20', overview: 'Older recap overview.' },
  ]) {
    const published = await request.post('http://127.0.0.1:4324/api/admin/session-recaps', {
      headers: serviceHeaders,
      data: {
        publicationId: crypto.randomUUID(),
        sessionId: item.sessionId,
        clientEmail: feedbackEmail,
        revision: 1,
        date: item.date,
        overview: item.overview,
        topics: [],
        recap: { takeaways: 'Good control throughout.', feedback: '', nextSteps: 'Keep the tempo slow.' },
      },
    });
    expect(published.status(), await published.text()).toBe(200);
  }

  const clientContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const client = await clientContext.newPage();
  const impersonate = encodeURIComponent(feedbackEmail);
  await client.goto(`http://127.0.0.1:4323/dashboard?impersonate=${impersonate}`);
  const closeDevSwitcher = client.getByRole('button', { name: '✕', exact: true });
  if (await closeDevSwitcher.isVisible()) await closeDevSwitcher.click();
  await expect(client.getByRole('heading', { name: 'Full body strength', exact: true })).toBeVisible();

  // Marking the whole workout done elevates the bottom feedback CTA with cobalt emphasis.
  await expect(client.getByRole('button', { name: 'Log feedback on this session', exact: true })).toBeVisible();
  await client.getByRole('button', { name: 'Mark whole workout done', exact: true }).click();
  const feedbackCta = client.getByRole('button', { name: 'How did this workout go? Tell Coach', exact: true });
  await expect(feedbackCta).toBeVisible();
  await expect(feedbackCta).toHaveCSS('background-color', 'rgb(40, 80, 200)');

  // Submitting feedback creates a workout thread in Messages and shows "Sent to Coach" with "View in Messages →".
  await feedbackCta.click();
  const dialog = client.getByRole('dialog', { name: 'Workout Feedback' });
  const sentDialog = client.getByRole('dialog', { name: 'Sent to Coach' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('textbox', { name: 'Your feedback' }).fill('Squats felt crisp and steady.');
  await dialog.getByRole('button', { name: 'Submit Feedback', exact: true }).click();
  await expect(sentDialog.getByRole('heading', { name: 'Sent to Coach', exact: true })).toBeVisible();
  await expect(sentDialog.getByText('Your note is saved in Messages for this workout. Replies show up there.')).toBeVisible();
  const viewLink = sentDialog.getByRole('link', { name: 'View in Messages →', exact: true });
  await expect(viewLink).toBeVisible();
  await client.screenshot({ path: 'test-results/playwright/feedback-sent-sheet.png', style: 'astro-dev-toolbar { display: none; }' });
  await viewLink.click();

  // Lands directly in that exact conversation on mobile master-detail.
  await expect(client).toHaveURL(/\/dashboard\/messages\?conversationId=/);
  const firstConversationId = new URL(client.url()).searchParams.get('conversationId')!;
  expect(firstConversationId).toBeTruthy();
  await expect(client.getByRole('heading', { name: 'Full body strength', exact: true })).toBeVisible();
  await expect(client.locator('.comm-messages').getByText('Squats felt crisp and steady.', { exact: true })).toBeVisible();

  // Sending a second post-workout note for the same day joins the same conversation thread (no duplicate).
  await client.goto(`http://127.0.0.1:4323/dashboard?impersonate=${impersonate}`);
  const closeDevSwitcherAgain = client.getByRole('button', { name: '✕', exact: true });
  if (await closeDevSwitcherAgain.isVisible()) await closeDevSwitcherAgain.click();
  await client.getByRole('button', { name: /Log feedback on this session|How did this workout go\? Tell Coach/ }).click();
  await dialog.getByRole('textbox', { name: 'Your feedback' }).fill('Also did an extra mobility round.');
  await dialog.getByRole('button', { name: 'Submit Feedback', exact: true }).click();
  await expect(sentDialog.getByRole('heading', { name: 'Sent to Coach', exact: true })).toBeVisible();
  const secondHref = new URL((await sentDialog.getByRole('link', { name: 'View in Messages →', exact: true }).getAttribute('href'))!, 'http://127.0.0.1:4323');
  expect(secondHref.searchParams.get('conversationId')).toBe(firstConversationId);
  await sentDialog.getByRole('link', { name: 'View in Messages →', exact: true }).click();
  await expect(client.locator('.comm-messages').getByText('Squats felt crisp and steady.', { exact: true })).toBeVisible();
  await expect(client.locator('.comm-messages').getByText('Also did an extra mobility round.', { exact: true })).toBeVisible();

  // Session recaps: the current shortcut names today, and "Message Coach" pre-fills recap context.
  await client.goto(`http://127.0.0.1:4323/dashboard/sessions?session=recap-older-489&impersonate=${impersonate}`);
  await expect(client.getByText('Older recap overview.', { exact: true })).toBeVisible();
  await expect(client.getByRole('link', { name: 'Today’s workout', exact: true })).toBeVisible();

  await client.goto(`http://127.0.0.1:4323/dashboard/sessions?session=recap-latest-489&impersonate=${impersonate}`);
  await expect(client.getByText('Latest recap overview.', { exact: true })).toBeVisible();
  await expect(client.getByRole('link', { name: 'Today’s workout', exact: true })).toBeVisible();
  await client.getByRole('link', { name: /^Message Coach about Sep 15/ }).click();
  const composer = client.getByRole('textbox', { name: 'Message Coach', exact: true });
  await expect(composer).toBeVisible();
  await expect(composer).toHaveValue('Re: Sep 15, 2026 session recap: ');
  await expect(composer).toBeFocused();
  expect(new URL(client.url()).searchParams.has('compose')).toBe(false);
  expect(new URL(client.url()).searchParams.has('recapDate')).toBe(false);
  await expect(client.getByRole('button', { name: 'Send message', exact: true })).toBeDisabled();

  // Backing out without typing does not trigger an unsaved-draft confirmation.
  let prompted = false;
  client.once('dialog', dialog => { prompted = true; return dialog.dismiss(); });
  await client.getByRole('button', { name: 'Back to messages', exact: true }).click();
  expect(prompted).toBe(false);
  await expect(client.locator('.comm-inbox')).toBeVisible();

  // Re-opening from the recap, typing after the pre-filled context enables Send and delivers the message.
  await client.goto(`http://127.0.0.1:4323/dashboard/sessions?session=recap-latest-489&impersonate=${impersonate}`);
  await client.getByRole('link', { name: /^Message Coach about Sep 15/ }).click();
  await expect(composer).toHaveValue('Re: Sep 15, 2026 session recap: ');
  await expect(composer).toBeFocused();
  await client.keyboard.type('Should I keep doing the hip drill daily?');
  await expect(composer).toHaveValue('Re: Sep 15, 2026 session recap: Should I keep doing the hip drill daily?');
  await client.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(client.locator('.comm-messages').getByText('Re: Sep 15, 2026 session recap: Should I keep doing the hip drill daily?', { exact: true })).toBeVisible();

  await clientContext.close();
});

test('Library filters personal videos, plays only the tapped submission and keeps the demo separate', async ({ page, request }) => {
  const worker = 'http://127.0.0.1:4323';
  const email = `library-${crypto.randomUUID()}@example.com`;
  const other = `other-${crypto.randomUUID()}@example.com`;
  const workoutDate = '2026-09-09';
  const exercise = { kind: 'prescription', uniform: true, perRound: [{ reps: '8', load: '', rpe: '' }], notes: '' };
  const plan = { name: 'Library client', joined: '2026-01-01', trainingPlan: [{ date: workoutDate, title: 'Strength', nodes: [
    { ...exercise, occurrenceId: 'squat', name: 'Box squat', demo: { video: `${worker}/demo.webm` } },
    { ...exercise, occurrenceId: 'carry', name: 'Suitcase carry' },
  ] }] };
  for (const client of [email, other]) {
    const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', {
      headers: serviceHeaders, data: { email: client, data: JSON.stringify({ ...plan, email: client }) },
    });
    expect(saved.status(), await saved.text()).toBe(200);
  }

  const now = Date.now();
  const [older, newer, carry] = Array.from({ length: 3 }, () => crypto.randomUUID());
  const db = openD1();
  try {
    db.prepare('INSERT INTO client_exercises (client_email, exercise_id) VALUES (?, 9002)').run(email);
    for (const [id, occurrence, name, sent] of [
      [older, 'squat', 'Box squat', now - 86400000],
      [newer, 'squat', 'Box squat', now - 60000],
      [carry, 'carry', 'Suitcase carry', now - 1000],
    ] as const) {
      db.prepare('INSERT INTO client_conversations (id, client_email, title, workout_date, occurrence_id, exercise_name, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, email, 'Private thread', workoutDate, occurrence, name, sent);
      db.prepare("INSERT INTO client_messages (id, conversation_id, sender, body, created_at) VALUES (?, ?, 'client', 'Private message', ?)").run(id, id, sent);
      db.prepare(`INSERT INTO client_message_videos (message_id, client_email, stream_uid, status, size_bytes, duration_seconds, width, height,
        preview_url, upload_expires_at, created_at, scheduled_deletion_at) VALUES (?, ?, ?, 'ready', 1024, 2, 640, 360, ?, ?, ?, ?)`)
        .run(id, email, `clip-${id}`, `https://customer-e2e.cloudflarestream.com/clip-${id}/watch`, sent, sent, sent + 90 * 86400000);
    }
  } finally { db.close(); }

  // Only the external player is mocked. The Worker authorizes and signs against the local Stream adapter.
  const clip = readFileSync('e2e/fixtures/markup-source-2s-30fps.webm');
  await page.route(`${worker}/demo.webm`, route => route.fulfill({ contentType: 'video/webm', body: clip }));
  await page.route('https://customer-e2e.cloudflarestream.com/**', route => route.fulfill({
    contentType: 'text/html', body: `<style>body{margin:0}video{width:100%}</style><video controls muted autoplay loop src="data:video/webm;base64,${clip.toString('base64')}"></video>`,
  }));
  const playback: string[] = [];
  page.on('request', item => {
    if (item.url().includes('/api/communication/videos/')) playback.push(new URL(item.url()).pathname);
  });
  await page.setViewportSize({ width: 375, height: 812 });
  await page.context().addCookies([{ name: 'coach-os-mock-email', value: email, url: worker }]);
  await page.goto(`${worker}/dashboard/library`);
  await page.getByRole('link', { name: /Exercises/ }).click();
  const library = page.locator('astro-island[component-url*="ClientExerciseLibrary"]:not([ssr])');
  await library.waitFor();
  const props = await library.getAttribute('props');
  expect(props).toContain(newer);
  expect(props).not.toMatch(/Private thread|Private message|cloudflarestream|clip-|archived_at|occurrenceId/);
  await expect(page.getByRole('heading', { name: 'E2E Cable Row' })).toBeVisible();
  const filter = page.getByRole('button', { name: 'My videos', exact: true });
  await filter.click();
  await expect(filter).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('heading', { name: 'E2E Cable Row' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Show demo for Suitcase carry' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'My videos for Suitcase carry (1)' })).toBeVisible();
  const toggle = page.getByRole('button', { name: 'My videos for Box squat (2)' });
  const demo = page.getByRole('button', { name: 'Show demo for Box squat' });
  await toggle.click();
  const list = page.getByRole('region', { name: 'My videos for Box squat' });
  const videos = list.getByRole('button', { name: /Play video/ });
  await expect(videos).toHaveCount(2);
  await expect(videos.first()).toContainText('0:02');
  await expect(videos.first()).toContainText('Workout');
  await expect(videos.first().locator('time')).toHaveAttribute('datetime', new Date(now - 60000).toISOString());
  await expect(page.locator('iframe, video')).toHaveCount(0);
  expect(playback).toEqual([]);
  await videos.first().click();
  const iframe = list.locator('iframe');
  await expect(iframe).toHaveAttribute('src', new RegExp(`/e2e-signed-token-clip-${newer}/iframe.*autoplay=true`));
  expect(playback).toEqual([`/api/communication/videos/${newer}/playback`]);
  const playing = iframe.contentFrame().locator('video');
  await expect.poll(() => playing.evaluate((video: HTMLVideoElement) => !video.paused && video.currentTime > 0.1 && video.videoWidth > 0)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await page.screenshot({ path: 'test-results/library-videos.png', style: 'astro-dev-toolbar { display: none }' });

  await demo.click();
  await expect(iframe).toHaveCount(0);
  const demoVideo = page.getByRole('region', { name: 'Exercise media for Box squat' }).locator('video');
  await expect(demoVideo).toBeVisible();
  await demoVideo.evaluate((video: HTMLVideoElement) => video.play());
  await expect.poll(() => demoVideo.evaluate((video: HTMLVideoElement) => video.currentTime)).toBeGreaterThan(0);
  await toggle.click();
  await expect(demoVideo).toHaveCount(0);
  expect(playback).toHaveLength(1);

  const update = openD1();
  try {
    update.prepare('UPDATE client_message_videos SET scheduled_deletion_at = ? WHERE message_id = ?').run(Date.now() - 1, older);
  } finally { update.close(); }
  await videos.last().click();
  await expect(page.getByRole('status').filter({ hasText: 'This video has expired' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'My videos for Box squat (1)' })).toBeVisible();
  await expect(videos).toHaveCount(1);
  await expect(iframe).toHaveCount(0);
  await page.getByRole('button', { name: 'My videos for Suitcase carry (1)' }).click();
  await page.getByRole('region', { name: 'My videos for Suitcase carry' }).getByRole('button', { name: /Play video/ }).click();
  await expect(page.locator('iframe')).toHaveAttribute('src', new RegExp(`clip-${carry}/iframe`));

  const otherLibrary = await request.get(`${worker}/dashboard/library?view=exercises&impersonate=${encodeURIComponent(other)}`);
  expect(otherLibrary.status()).toBe(200);
  expect(otherLibrary.headers()['cache-control']).toContain('no-store');
  const html = await otherLibrary.text();
  expect(html).toContain('Box squat');
  expect(html).not.toContain(newer);
  expect(html).not.toContain('My videos');
  expect((await request.get(`${worker}/api/communication/videos/${newer}/playback?impersonate=${encodeURIComponent(other)}`)).status()).toBe(403);
});

test('mobile Library plays an archived MP4 through the Worker, seeks and rechecks access', async ({ browser }, testInfo) => {
  const worker = 'http://127.0.0.1:4323';
  const id = crypto.randomUUID();
  const email = `replay-${id}@example.com`;
  const other = `other-${id}@example.com`;
  const sent = Date.now() - 140 * 86_400_000;
  const db = openD1();
  const context = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });
  const videosDir = mkdtempSync(path.join(tmpdir(), 'replay-'));
  try {
    const page = await context.newPage();
    // Record a synthetic moving square in Chromium. A trailing MP4 free box
    // exercises a second upload part without keeping any video in Git.
    const sample = await page.evaluate(async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 320;
      canvas.height = 180;
      const ctx = canvas.getContext('2d')!;
      const stream = canvas.captureStream(15);
      const recorder = new MediaRecorder(stream, { mimeType: 'video/mp4;codecs=avc1.42E01E' });
      const recorded = new Promise<Blob>(resolve => { recorder.ondataavailable = event => resolve(event.data); });
      recorder.start();
      for (let frame = 0; frame < 70; frame++) {
        ctx.fillStyle = '#012d4b';
        ctx.fillRect(0, 0, 320, 180);
        ctx.fillStyle = '#0adbd3';
        ctx.fillRect(frame * 4, 74, 32, 32);
        await new Promise(resolve => setTimeout(resolve, 67));
      }
      recorder.stop();
      stream.getTracks().forEach(track => track.stop());
      return Array.from(new Uint8Array(await (await recorded).arrayBuffer()));
    });
    const padding = Buffer.alloc(16 * 1024 * 1024);
    padding.writeUInt32BE(padding.length);
    padding.write('free', 4);
    const clip = Buffer.concat([Buffer.from(sample), padding]);
    for (const client of [email, other]) {
      db.prepare("INSERT INTO clients (email, name) VALUES (?, 'Replay client')").run(client);
    }
    db.prepare('INSERT INTO client_conversations (id, client_email, title, updated_at) VALUES (?, ?, ?, ?)')
      .run(id, email, 'Private thread', sent);
    db.prepare("INSERT INTO client_messages (id, conversation_id, sender, body, created_at) VALUES (?, ?, 'client', '', ?)").run(id, id, sent);
    db.prepare(`INSERT INTO client_message_videos (message_id, client_email, stream_uid, status, size_bytes, duration_seconds,
      width, height, upload_expires_at, created_at, scheduled_deletion_at, archived_at, archive_size_bytes,
      exercise_name, workout_date, occurrence_id, set_round, set_side)
      VALUES (?, ?, ?, 'ready', 110000, 5, 320, 180, ?, ?, ?, ?, ?, 'Box squat', '2026-01-01', 'squat', 2, 'right')`)
      .run(id, email, `private-stream-${id}`, sent, sent, sent + 90 * 86_400_000, sent, clip.length);

    mkdirSync(path.join(videosDir, email), { recursive: true });
    writeFileSync(path.join(videosDir, email, `${id}.mp4`), clip);
    const options = { apiUrl: admin, headers: serviceHeaders, videosDir };
    expect(await prepareVideoReplays(options)).toEqual({ prepared: 1, failed: 0 });
    expect(await prepareVideoReplays(options)).toEqual({ prepared: 0, failed: 0 });
    // Playback must continue without a reachable coach or the temporary fixture.
    rmSync(videosDir, { recursive: true });
    const { object_key: key } = db.prepare('SELECT object_key FROM client_video_replays WHERE message_id = ?').get(id)!;
    const base = `${worker}/api/communication/videos/${id}`;
    const replay = `${base}/replay`;
    const reads: number[] = [];
    page.on('response', response => { if (response.url() === replay) reads.push(response.status()); });
    await context.addCookies([{ name: 'coach-os-mock-email', value: email, url: worker }]);
    await page.goto(`${worker}/dashboard/library?view=exercises`);
    const library = page.locator('astro-island[component-url*="ClientExerciseLibrary"]:not([ssr])');
    const props = await library.getAttribute('props');
    expect(props).not.toContain(String(key));
    expect(props).not.toMatch(/private-stream|Private thread|archive_size|ticket|upload_id/);
    await page.getByRole('button', { name: 'My videos for Box squat (1)' }).tap();
    const list = page.getByRole('region', { name: 'My videos for Box squat' });
    await expect(list).toContainText('Set 2 · Right');
    await expect(list).toContainText('two years');
    expect(reads).toEqual([]);
    const play = list.getByRole('button', { name: /Play video/ });
    const close = list.getByRole('button', { name: /Close video/ });
    const video = list.locator('video');
    await play.tap();
    await expect(video).toHaveAttribute('src', replay);
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => !v.paused && v.currentTime > 0 && v.videoWidth)).toBe(320);
    await video.evaluate(async (v: HTMLVideoElement) => {
      const sought = new Promise(resolve => v.addEventListener('seeked', resolve, { once: true }));
      v.currentTime = 2;
      await sought;
    });
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => !v.seeking && v.currentTime > 2.1)).toBe(true);
    expect(reads).toContain(206);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
    await page.screenshot({ path: testInfo.outputPath('mobile-replay.png'), style: 'astro-dev-toolbar { display: none }' });
    await close.tap();
    await page.route(replay, route => route.fulfill({ status: 503 }), { times: 1 });
    await play.tap();
    await expect(list.getByRole('alert')).toContainText('Video unavailable');
    await play.tap();
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime > 0)).toBe(true);

    const adminAttempt = await context.request.post(`${worker}/api/admin/communication/videos/replays`, { data: { action: 'claim' } });
    expect(adminAttempt.status()).toBe(403);
    const metadata = await context.request.head(replay);
    expect(metadata.headers()['content-length']).toBe(String(clip.length));
    expect(metadata.headers()['accept-ranges']).toBe('bytes');
    const seek = { headers: { Range: 'bytes=211-382' } };
    const part = await context.request.get(replay, seek);
    expect(part.status()).toBe(206);
    expect(part.headers()['content-range']).toBe(`bytes 211-382/${clip.length}`);
    expect(part.headers()['cache-control']).toContain('no-store');
    expect(await part.body()).toEqual(clip.subarray(211, 383));
    expect((await context.request.get(`${base}/playback`)).status()).toBe(410);
    expect((await context.request.get(`${replay}?impersonate=${other}`, seek)).status()).toBe(404);
    db.prepare("UPDATE clients SET status = 'archived' WHERE email = ?").run(email);
    expect((await context.request.get(replay, seek)).status()).toBe(404);
    expect((await context.request.get(`${base}/playback?library=1`)).status()).toBe(403);

    const erased = await context.request.post('http://127.0.0.1:4324/api/admin/clients/erasure', {
      headers: serviceHeaders, data: { email, execute: true },
    });
    expect(erased.status(), await erased.text()).toBe(200);
    expect((await erased.json()).tables.client_video_replays).toBe(1);
    expect(db.prepare('SELECT 1 FROM client_video_replays WHERE object_key = ?').get(key)).toBeUndefined();
  } finally {
    rmSync(videosDir, { recursive: true, force: true });
    await context.close();
    db.close();
  }
});
