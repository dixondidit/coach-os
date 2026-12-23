import { savePlanFixture } from './support/plan-fixture';
import { expect, test } from './support/react-browser-test';
import type { Page } from '@playwright/test';
import { serviceIdentity } from './support/service-identity';

// Workout feedback dialog keyboard and screen-reader behaviour (issue #354).
const admin = { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret };
const planUrl = 'http://127.0.0.1:4324/api/admin/save-plan';
// The dashboard runs as the mock user, so the test gives that user a session today and puts the plan back after.
const email = 'coach@example.com';

const pad = (value: number) => String(value).padStart(2, '0');
const today = (() => { const now = new Date(); return [now.getFullYear(), pad(now.getMonth() + 1), pad(now.getDate())].join('-'); })();
const readableToday = (() => {
  const [year, month, day] = today.split('-').map(Number);
  return new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'short', day: 'numeric' }).format(new Date(year, month - 1, day));
})();
const session = {
  date: today, title: 'Feedback dialog session',
  nodes: [{ kind: 'prescription', occurrenceId: 'occurrence:feedback-dialog', name: 'Feedback fixture exercise', uniform: true, perRound: [{ reps: '8', load: '', rpe: '' }], notes: '' }],
};

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const counted = window as unknown as { feedbackCloses: number };
    counted.feedbackCloses = 0;
    document.addEventListener('close', event => { if (event.target instanceof HTMLDialogElement) counted.feedbackCloses += 1; }, true);
  });
  await page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => {
    const style = document.createElement('style');
    style.textContent = 'astro-dev-toolbar { display: none !important; }';
    document.head.appendChild(style);
  }));
});

const island = (page: Page) => page.waitForFunction(() => { const node = document.querySelector('astro-island[component-url*="WeeklyManager"]'); return node && !node.hasAttribute('ssr'); });
/** Whether focus is inside the open dialog, outside the page altogether (browser chrome), or on the page behind it. */
const focusPlace = (page: Page) => page.evaluate(() => {
  const active = document.activeElement;
  if (!active || active === document.body) return 'outside the page';
  return active.closest('dialog[open]') ? 'dialog' : `page: ${active.outerHTML.slice(0, 80)}`;
});

test('the feedback dialog takes focus, keeps Tab inside, closes on Escape, announces a failed send, and returns focus however it closes', async ({ page, request }) => {
  const current = await request.get(`http://127.0.0.1:4324/api/admin/client-plan?email=${encodeURIComponent(email)}`, { headers: admin });
  expect(current.status(), await current.text()).toBe(200);
  const { data: original } = await current.json() as { data: string | null };
  const base = { joined: '2026-01-01', ...(original ? JSON.parse(original) : { name: 'E2E Coach', trainingPlan: [] }) };
  const seeded = { ...base, trainingPlan: [...(base.trainingPlan ?? []).filter((day: { date: string }) => day.date !== today), session] };
  const saved = await savePlanFixture(request, planUrl, { headers: admin, data: { email, data: JSON.stringify(seeded) } });
  expect(saved.status(), await saved.text()).toBe(200);

  // Nothing reaches the real endpoint (it stores the message and emails Coach); each step says what the send returns.
  let reply = { status: 500, body: '{"error":"Server error"}' };
  const posts: string[] = [];
  await page.route('**/api/communication*', route => {
    if (route.request().method() !== 'POST') return route.continue();
    posts.push(route.request().postData() ?? '');
    return route.fulfill({ status: reply.status, contentType: 'application/json', body: reply.body });
  });

  try {
    await page.goto('http://127.0.0.1:4323/dashboard');
    await island(page);
    await expect(page.getByRole('heading', { name: 'Feedback dialog session' })).toBeVisible();
    const opener = page.getByRole('button', { name: 'Log feedback on this session' });
    const dialog = page.getByRole('dialog', { name: 'Workout Feedback' });
    const field = dialog.getByRole('textbox', { name: 'Your feedback' });
    const submit = dialog.getByRole('button', { name: 'Submit Feedback' });
    const cancel = dialog.getByRole('button', { name: 'Cancel', exact: true });
    // close() hides the dialog and returns focus at once, but its close event, which tells the
    // dashboard it closed, is the next task; a reopen inside that gap would be undone by it.
    let opens = 0;
    const openByKeyboard = async () => {
      await expect.poll(() => page.evaluate(() => (window as unknown as { feedbackCloses: number }).feedbackCloses)).toBe(opens);
      opens += 1;
      await opener.focus();
      await page.keyboard.press('Enter');
      await expect(dialog).toBeVisible();
      await expect(field).toBeFocused();
    };

    // 1. Keyboard open moves focus to the named textarea; Tab cycles inside and never reaches the page behind.
    await expect(dialog).toBeHidden();
    await openByKeyboard();
    expect(await dialog.evaluate(element => element.matches(':modal'))).toBe(true);
    // SheetDialog's translucent backdrop (45% tint, so the page shows through).
    expect(await dialog.evaluate(element => getComputedStyle(element, '::backdrop').backgroundColor)).toMatch(/(\/|,) ?0\.45\)$/);
    // Human-readable date, visible label, 16px textarea, >=44px action buttons, centered on desktop.
    await expect(dialog.getByText(`For ${readableToday}`)).toBeVisible();
    await expect(dialog.getByText(today)).toHaveCount(0);
    await expect(dialog.locator('label', { hasText: 'Your feedback' })).toBeVisible();
    expect(await field.evaluate(element => parseFloat(getComputedStyle(element).fontSize))).toBeGreaterThanOrEqual(16);
    expect((await submit.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect((await cancel.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    const desktopBox = (await dialog.boundingBox())!;
    expect(desktopBox.y).toBeGreaterThan(20);
    expect(desktopBox.y + desktopBox.height).toBeLessThan(page.viewportSize()!.height - 20);
    await page.keyboard.type('Felt strong today.');
    await expect(field).toHaveAccessibleDescription('18 / 2,000 characters');
    await page.keyboard.press('Tab');
    await expect(submit).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(cancel).toBeFocused();
    const places: string[] = [];
    let wrapped = false;
    for (let press = 0; press < 4 && !wrapped; press += 1) {
      await page.keyboard.press('Tab');
      places.push(await focusPlace(page));
      wrapped = await field.evaluate(element => element === document.activeElement);
    }
    expect(places.filter(place => place.startsWith('page'))).toEqual([]);
    expect(wrapped, `Tab after Cancel went: ${places.join(' → ')}`).toBe(true);
    await page.keyboard.press('Shift+Tab');
    expect(await focusPlace(page)).not.toMatch(/^page/);

    // 2. Escape closes it and focus returns to the button that opened it; the draft is kept.
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(opener).toBeFocused();
    await openByKeyboard();
    await expect(field).toHaveValue('Felt strong today.');

    // 3. A failed send is an alert, read out by screen readers, and the dialog stays open on the draft.
    await submit.focus();
    await page.keyboard.press('Enter');
    await expect(dialog.getByRole('alert')).toHaveText('Something went wrong. Please try again.');
    await expect(dialog).toBeVisible();
    await expect(field).toHaveValue('Felt strong today.');

    // 4. Dragging out of the panel onto the backdrop does not close it; Cancel and a backdrop tap both close and return focus.
    const fieldBox = (await field.boundingBox())!;
    await page.mouse.move(fieldBox.x + 20, fieldBox.y + 20);
    await page.mouse.down();
    await page.mouse.move(5, 5);
    await page.mouse.up();
    await expect(dialog).toBeVisible();
    await cancel.click();
    await expect(dialog).toBeHidden();
    await expect(opener).toBeFocused();
    await openByKeyboard();
    await expect(dialog.getByRole('alert')).toHaveCount(0);
    await page.mouse.click(5, 5);
    await expect(dialog).toBeHidden();
    await expect(opener).toBeFocused();

    // 4b. On a phone (< sm), the dialog anchors flush to the bottom edge as a bottom sheet.
    await page.setViewportSize({ width: 390, height: 844 });
    await openByKeyboard();
    const mobileBox = (await dialog.boundingBox())!;
    expect(Math.abs(mobileBox.y + mobileBox.height - 844)).toBeLessThanOrEqual(1);
    expect(mobileBox.width).toBe(390);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(opener).toBeFocused();
    await page.setViewportSize({ width: 1280, height: 720 });

    // 5. A 200 missing conversation_id is treated as an error (keeps draft & retry idempotency key); a valid send shows
    //    "Sent to Coach" with "View in Messages →" and "Done", focused; Done closes and returns focus.
    const sentConversationId = 'message:e2e-feedback-conv';
    reply = { status: 200, body: '{}' };
    await openByKeyboard();
    await submit.click();
    await expect(dialog.getByRole('alert')).toHaveText('Something went wrong. Please try again.');
    await expect(field).toHaveValue('Felt strong today.');

    reply = {
      status: 200,
      body: JSON.stringify({ message: { id: 'msg-1', conversation_id: sentConversationId, sender: 'client', body: 'Felt strong today.', created_at: Date.now() } }),
    };
    await submit.click();
    const confirmation = page.getByRole('status').filter({ hasText: 'Sent to Coach' });
    const sentDialog = page.getByRole('dialog', { name: 'Sent to Coach' });
    await expect(confirmation).toBeVisible();
    await expect(confirmation).toBeFocused();
    await expect(confirmation.getByText('Your note is saved in Messages for this workout. Replies show up there.')).toBeVisible();
    const viewInMessages = sentDialog.getByRole('link', { name: 'View in Messages →', exact: true });
    await expect(viewInMessages).toBeVisible();
    await expect(viewInMessages).toHaveAttribute('href', `/dashboard/messages?conversationId=${encodeURIComponent(sentConversationId)}`);
    expect((await viewInMessages.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    const doneButton = sentDialog.getByRole('button', { name: 'Done', exact: true });
    await expect(doneButton).toBeVisible();
    expect((await doneButton.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await doneButton.click();
    await expect(page.getByRole('dialog')).toBeHidden();
    await expect(opener).toBeFocused();
    const parsedPosts = posts.map(body => JSON.parse(body) as { action: string; messageId: string; workoutDate: string; body: string });
    expect(parsedPosts).toHaveLength(3);
    expect(parsedPosts[0]).toMatchObject({ action: 'send', workoutDate: today, body: 'Felt strong today.' });
    expect(parsedPosts[1]).toEqual(parsedPosts[0]); // Retrying after 500 reuses the same idempotency messageId.
    expect(parsedPosts[2]).toEqual(parsedPosts[0]); // Retrying after malformed 200 reuses the same idempotency messageId.

    // Reopened after a send, it is the empty form again, not the confirmation.
    await openByKeyboard();
    await expect(field).toHaveValue('');

    // 6. Closed while a send is still going: the send lands, and the next open is the empty form, not a stuck confirmation.
    let release = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    await page.unroute('**/api/communication*');
    await page.route('**/api/communication*', async route => {
      if (route.request().method() !== 'POST') return route.continue();
      posts.push(route.request().postData() ?? '');
      await held;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ message: { id: 'msg-2', conversation_id: sentConversationId, sender: 'client', body: 'Sent then closed.', created_at: Date.now() } }),
      });
    });
    await page.keyboard.type('Sent then closed.');
    await submit.click();
    await expect(dialog.getByRole('button', { name: 'Sending...' })).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(opener).toBeFocused();
    expect(posts).toHaveLength(4);
    const landed = page.waitForResponse(response => response.url().includes('/api/communication') && response.request().method() === 'POST');
    release();
    expect((await landed).status()).toBe(200);
    await expect(opener).toBeFocused();
    await openByKeyboard();
    await expect(field).toHaveValue('');
    await expect(page.getByRole('status').filter({ hasText: 'Sent to Coach' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(opener).toBeFocused();

    // 7. Marking the whole workout done elevates the bottom CTA copy and applies cobalt emphasis (#489).
    await page.getByRole('button', { name: 'Mark whole workout done', exact: true }).click();
    const elevatedOpener = page.getByRole('button', { name: 'How did this workout go? Tell Coach', exact: true });
    await expect(elevatedOpener).toBeVisible();
    await expect(page.getByRole('button', { name: 'Log feedback on this session', exact: true })).toHaveCount(0);
    await expect(elevatedOpener).toHaveCSS('background-color', 'rgb(40, 80, 200)');
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect(opener).toBeVisible();
  } finally {
    const restored = await savePlanFixture(request, planUrl, { headers: admin, data: { email, data: JSON.stringify(base) } });
    expect(restored.status(), await restored.text()).toBe(200);
  }
});

// Issue #520: a send's answer belongs to the workout, draft and open sheet that sent it.
test('a delayed feedback answer touches only its own workout and the text it sent', async ({ page, request }) => {
  // Another day in the same Sunday-first week as today, so the day strip shows both.
  const other = (() => {
    const now = new Date();
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + (now.getDay() === 0 ? 1 : -1));
    return [day.getFullYear(), pad(day.getMonth() + 1), pad(day.getDate())].join('-');
  })();
  const readable = (key: string) => {
    const [year, month, day] = key.split('-').map(Number);
    return new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'short', day: 'numeric' }).format(new Date(year, month - 1, day));
  };
  const otherSession = { ...session, date: other, title: 'Other feedback session', nodes: [{ ...session.nodes[0], occurrenceId: 'occurrence:feedback-other' }] };

  const current = await request.get(`http://127.0.0.1:4324/api/admin/client-plan?email=${encodeURIComponent(email)}`, { headers: admin });
  expect(current.status(), await current.text()).toBe(200);
  const { data: original } = await current.json() as { data: string | null };
  const base = { joined: '2026-01-01', ...(original ? JSON.parse(original) : { name: 'E2E Coach', trainingPlan: [] }) };
  const seeded = { ...base, trainingPlan: [...(base.trainingPlan ?? []).filter((day: { date: string }) => day.date !== today && day.date !== other), session, otherSession] };
  const saved = await savePlanFixture(request, planUrl, { headers: admin, data: { email, data: JSON.stringify(seeded) } });
  expect(saved.status(), await saved.text()).toBe(200);

  // Every send waits until the test lets it answer; nothing reaches the real endpoint.
  const held: Array<(status: number) => void> = [];
  const posts: Array<{ workoutDate: string; body: string; messageId: string }> = [];
  await page.route('**/api/communication*', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    const sent = JSON.parse(route.request().postData() ?? '{}') as { workoutDate: string; body: string; messageId: string };
    posts.push(sent);
    const status = await new Promise<number>(resolve => held.push(resolve));
    await route.fulfill({
      status,
      contentType: 'application/json',
      body: status === 200
        ? JSON.stringify({ message: { id: `msg-${posts.length}`, conversation_id: `message:conv-${sent.workoutDate}`, sender: 'client', body: sent.body, created_at: Date.now() } })
        : '{"error":"Server error"}',
    });
  });
  /** Lets the oldest held send answer with this status, once `waiting` sends are held. */
  const answer = async (status = 200, waiting = 1) => {
    await expect.poll(() => held.length).toBe(waiting);
    const landed = page.waitForResponse(response => response.url().includes('/api/communication') && response.request().method() === 'POST');
    held.shift()!(status);
    const response = await landed;
    expect(response.status()).toBe(status);
    // Let the page read the answer and render whatever it does with it before the test looks.
    await response.finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  };

  try {
    await page.goto(`http://127.0.0.1:4323/dashboard?date=${today}`);
    await island(page);
    await expect(page.getByRole('heading', { name: 'Feedback dialog session' })).toBeVisible();
    const opener = page.getByRole('button', { name: 'Log feedback on this session' });
    const dialog = page.getByRole('dialog', { name: 'Workout Feedback' });
    const field = dialog.getByRole('textbox', { name: 'Your feedback' });
    const submit = dialog.getByRole('button', { name: 'Submit Feedback' });
    const confirmation = page.getByRole('status').filter({ hasText: 'Sent to Coach' });
    // A reopen before the last close event lands would be undone by it (see the test above).
    let opens = 0;
    const open = async () => {
      await expect.poll(() => page.evaluate(() => (window as unknown as { feedbackCloses: number }).feedbackCloses)).toBe(opens);
      opens += 1;
      await opener.click();
      await expect(dialog).toBeVisible();
    };
    const close = async () => {
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toBeHidden();
    };
    const showDay = async (key: string, title: string) => {
      await page.getByRole('button', { name: new RegExp(`^${readable(key)},`) }).click();
      await expect(page.getByRole('heading', { name: title })).toBeVisible();
    };

    // 1. Send for workout A, dismiss while it is pending, open workout B and type.
    await open();
    await field.fill('Workout A note.');
    await submit.click();
    await expect(dialog.getByRole('button', { name: 'Sending...' })).toBeDisabled();
    await close();
    await showDay(other, 'Other feedback session');
    await open();
    await expect(field).toHaveValue('');
    await expect(dialog.getByText(`For ${readable(other)}`)).toBeVisible();
    await field.fill('Workout B note.');
    // A's send is not B's: B's sheet is free to send while A waits.
    await expect(submit).toBeEnabled();

    // A's answer lands: B keeps its text and its form; no confirmation for A shows in B's sheet.
    await answer();
    await expect(dialog.getByRole('button', { name: 'Submit Feedback' })).toBeEnabled();
    await expect(field).toHaveValue('Workout B note.');
    await expect(confirmation).toHaveCount(0);
    await expect(dialog.getByRole('alert')).toHaveCount(0);
    expect(posts).toEqual([expect.objectContaining({ workoutDate: today, body: 'Workout A note.' })]);
    await close();

    // A's sent text is gone from A; B's draft is still B's.
    await showDay(today, 'Feedback dialog session');
    await open();
    await expect(field).toHaveValue('');

    // 2. Sent, closed and reopened on the same workout before the answer: the new sheet gets no confirmation.
    await field.fill('Reopened before the answer.');
    await submit.click();
    await expect(dialog.getByRole('button', { name: 'Sending...' })).toBeDisabled();
    await close();
    await open();
    await expect(field).toHaveValue('Reopened before the answer.');
    await answer();
    await expect(field).toHaveValue('');
    await expect(confirmation).toHaveCount(0);
    await expect(dialog).toBeVisible();

    // 2b. Resent unchanged from a reopened sheet: the resend fails first, then the first send lands.
    //     Both carry one idempotency key; the note landed, so no "try again" stays over the cleared field.
    await field.fill('Sent twice.');
    await submit.click();
    await expect(dialog.getByRole('button', { name: 'Sending...' })).toBeDisabled();
    await close();
    await open();
    await submit.click();
    await expect.poll(() => held.length).toBe(2);
    const [first, resend] = held.splice(0, 2);
    held.push(resend, first);
    await answer(500, 2);
    await expect(dialog.getByRole('alert')).toHaveText('Something went wrong. Please try again.');
    await answer();
    await expect(field).toHaveValue('');
    await expect(dialog.getByRole('alert')).toHaveCount(0);
    expect(posts.at(-1)!.messageId).toBe(posts.at(-2)!.messageId);

    // 3. Text edited while the same send is pending survives the answer, unsent, and no confirmation covers it.
    await field.fill('First thought.');
    await submit.click();
    await expect(dialog.getByRole('button', { name: 'Sending...' })).toBeDisabled();
    await field.fill('First thought. And a second one.');
    await answer();
    await expect(dialog.getByRole('status')).toHaveText('Your earlier version reached Coach. The edits above are not sent yet.');
    await expect(confirmation).toHaveCount(0);
    await expect(field).toHaveValue('First thought. And a second one.');
    await expect(submit).toBeEnabled();
    expect(posts.at(-1)).toMatchObject({ workoutDate: today, body: 'First thought.' });

    // Sending the edited draft confirms as usual.
    await submit.click();
    await answer();
    await expect(confirmation).toBeVisible();
    const sentDialog = page.getByRole('dialog', { name: 'Sent to Coach' });
    await expect(sentDialog.getByRole('link', { name: 'View in Messages →' })).toHaveAttribute('href', `/dashboard/messages?conversationId=${encodeURIComponent(`message:conv-${today}`)}`);
    await sentDialog.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(page.getByRole('dialog')).toBeHidden();
    await open();
    await expect(field).toHaveValue('');
    await close();

    await showDay(other, 'Other feedback session');
    await open();
    await expect(field).toHaveValue('Workout B note.');
    await close();
  } finally {
    while (held.length) held.shift()!(200);
    const restored = await savePlanFixture(request, planUrl, { headers: admin, data: { email, data: JSON.stringify(base) } });
    expect(restored.status(), await restored.text()).toBe(200);
  }
});
