import { expect, test, type Page } from '@playwright/test';

const email = 'browser.fixture@example.com';
const sessionId = 'session-browser-fixture';
const publicationId = '11111111-1111-4111-8111-111111111111';

function recap(overview = 'A saved overview about balance and control.') {
  return { overview, topics: ['Balance', 'Control'], takeaways: '**Stay tall**\n\n- Move slowly', feedback: 'You reported feeling steadier.', nextSteps: 'Practice twice before the next session.' };
}

async function installFixture(page: Page, options: { seedPublished?: boolean; failFirstRecap?: boolean; missingMetadataApproved?: boolean; metadataDelay?: number; failFirstMetadata?: boolean; recordingEnabled?: boolean; failSettingsLoad?: boolean; failSettingsSave?: boolean; holdSettings?: boolean } = {}) {
  let session = {
    id: sessionId, clientEmail: email, date: '2026-09-15', title: 'Private narrative title', revision: 1,
    notes: { subjective: '', objective: '', assessment: '', plan: '' }, recap: options.missingMetadataApproved ? { ...recap(), overview: '', topics: [] } : recap(), segments: [], checklist: {},
    dictation: { status: 'not_captured', note: '', reason: 'Synthetic browser fixture.' }, audio: { session: false, dictation: false },
    approvals: { recap: options.missingMetadataApproved ? 1 : null as number | null, transcript: null as number | null }, createdAt: 1, updatedAt: 1,
  };
  let publication = { state: 'unpublished', revision: 1, publicationId: null as string | null, lastPublishedRevision: null as number | null, publishedAt: null as number | null, error: null as string | null, pendingRevision: null as number | null };
  const attempts = new Map<number, string>();
  let failNextPublication = false;
  let failRecapLoads = options.failFirstRecap ? 2 : 0;
  let failMetadataLoads = options.failFirstMetadata ? 1 : 0;
  let recording = { enabled: options.recordingEnabled ?? true, revision: 1, updatedAt: null as number | null };
  let failSettingsLoad = options.failSettingsLoad ?? false;
  let failSettingsSave = options.failSettingsSave ? 1 : 0;
  // A gate the test opens, not a timer: a timer can close before a slow CI page finishes hydrating and asserting.
  let releaseSettings = () => {};
  const settingsHold = options.holdSettings ? new Promise<void>((resolve) => { releaseSettings = resolve; }) : null;
  let publishedSessions = options.seedPublished ? [{ publicationId, sessionId, revision: 1, date: session.date, overview: session.recap.overview, topics: [...session.recap.topics], recap: { takeaways: session.recap.takeaways, feedback: session.recap.feedback, nextSteps: session.recap.nextSteps }, publishedAt: Date.now() }] : [];

  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    // These fixtures hold no Session Agenda; Session Review asks for one beside every session (#463).
    if (url.pathname === '/api/session-agenda') return route.fulfill({ json: url.searchParams.has('sessionId') ? { agenda: null } : { agendas: [] } });
    if (url.pathname === '/__fixture/status') {
      const state = url.searchParams.get('state');
      if (state === 'unknown') publication = { ...publication, state: 'unknown', publicationId, pendingRevision: 1, lastPublishedRevision: 1, publishedAt: Date.now() };
      if (state === 'fail-next') failNextPublication = true;
      if (state === 'settings-recovered') failSettingsLoad = false;
      return route.fulfill({ json: { ok: true } });
    }
    if (url.pathname === '/api/session-recording-settings' && request.method() === 'GET') {
      if (settingsHold) await settingsHold;
      if (failSettingsLoad) return route.fulfill({ status: 503, json: { error: 'Synthetic settings outage.' } });
      return route.fulfill({ json: { recording } });
    }
    if (url.pathname === '/api/session-recording-settings' && request.method() === 'PUT') {
      if (failSettingsSave-- > 0) return route.fulfill({ status: 409, json: { error: 'Setting changed elsewhere. Refresh before retrying.' } });
      const body = request.postDataJSON();
      recording = { enabled: body.enabled, revision: recording.revision + 1, updatedAt: Date.now() };
      return route.fulfill({ json: { recording } });
    }
    if (url.pathname === '/api/session-jobs') return route.fulfill({ json: { jobs: [], worker: { status: 'healthy', lastSeenAt: Date.now() } } });
    if (url.pathname === '/api/sessions' && request.method() === 'GET') {
      if (!url.searchParams.get('id')) return route.fulfill({ json: { sessions: [{ id: session.id, clientEmail: email, date: session.date, title: session.title, revision: session.revision, audio: session.audio, approvals: session.approvals, dictation: { status: session.dictation.status }, updatedAt: session.updatedAt }] } });
      return route.fulfill({ json: { session, preview: { ...session, transcript: null } } });
    }
    if (url.pathname === '/api/sessions' && request.method() === 'PUT') {
      const body = request.postDataJSON();
      session = { ...session, ...body.draft, revision: session.revision + 1, approvals: { recap: null, transcript: null }, updatedAt: Date.now() };
      publication = { ...publication, state: 'unpublished', revision: session.revision, pendingRevision: null };
      return route.fulfill({ json: { session, preview: { ...session, transcript: null } } });
    }
    if (url.pathname === '/api/sessions' && request.method() === 'POST') {
      const nextRevision = session.revision + 1;
      session = { ...session, revision: nextRevision, approvals: { ...session.approvals, recap: nextRevision } };
      publication = { ...publication, state: 'unpublished', revision: nextRevision, pendingRevision: null };
      return route.fulfill({ json: { session, preview: { ...session, transcript: null } } });
    }
    if (url.pathname === '/api/session-publication' && request.method() === 'GET') return route.fulfill({ json: { publication } });
    if (url.pathname === `/api/clients/${encodeURIComponent(email)}/sessions/${sessionId}/recap-metadata` && request.method() === 'POST') {
      if (options.metadataDelay) await new Promise((resolve) => setTimeout(resolve, options.metadataDelay));
      if (failMetadataLoads-- > 0) return route.fulfill({ status: 502, json: { error: 'The metadata provider could not be reached. Check connectivity, then retry.' } });
      const body = request.postDataJSON();
      return route.fulfill({ json: { sessionId, revision: body.expectedRevision, metadata: { overview: 'Generated overview from the saved recap.' } } });
    }
    if (url.pathname === '/api/session-publication' && request.method() === 'POST') {
      await new Promise((resolve) => setTimeout(resolve, 250));
      const body = request.postDataJSON();
      const target = body.action === 'reconcile' ? body.revision : session.revision;
      const attemptId = attempts.get(target) || `11111111-1111-4111-8111-${String(target).padStart(12, '0')}`;
      attempts.set(target, attemptId);
      if (failNextPublication) {
        failNextPublication = false;
        publication = { state: 'failed', revision: session.revision, publicationId: attemptId, lastPublishedRevision: publication.lastPublishedRevision, publishedAt: publication.publishedAt, error: 'Synthetic delivery failure.', pendingRevision: null };
        return route.fulfill({ json: { publication } });
      }
      publication = { state: 'published', revision: session.revision, publicationId: attemptId, lastPublishedRevision: target, publishedAt: Date.now(), error: null, pendingRevision: null };
      if (body.action === 'publish') publishedSessions = [{ publicationId: attemptId, sessionId, revision: session.revision, date: session.date, overview: session.recap.overview, topics: [...session.recap.topics], recap: { takeaways: session.recap.takeaways, feedback: session.recap.feedback, nextSteps: session.recap.nextSteps }, publishedAt: Date.now() }];
      return route.fulfill({ json: { publication } });
    }
    if (url.pathname === '/api/session-recaps') {
      if (failRecapLoads-- > 0) return route.fulfill({ status: 503, json: { error: 'Synthetic outage' } });
      return route.fulfill({ json: { sessions: [...publishedSessions, ...(options.seedPublished ? [{ ...publishedSessions[0], publicationId: '22222222-2222-4222-8222-222222222222', sessionId: 'older-session', date: '2026-08-20', overview: 'An older recap.', topics: ['Mobility'] }] : [])] } });
    }
    return route.continue();
  });
  return { releaseSettings: () => releaseSettings() };
}

test('recording defaults closed on settings failure and preserves typed notes and existing recap history', async ({ page }) => {
  await installFixture(page, { recordingEnabled: false, failSettingsLoad: true, seedPublished: true });
  await page.goto('/?view=coach');
  await expect(page.getByRole('alert')).toContainText('Synthetic settings outage.');
  await expect(page.getByRole('button', { name: 'Upload recording' })).toHaveCount(0);
  await expect(page.getByLabel('Attach audio without transcription')).toHaveCount(0);
  await page.getByRole('button', { name: 'Coaching notes' }).click();
  await page.getByLabel('Private typed note').fill('Typed notes remain available while recording is off.');
  await expect(page.getByLabel('Private typed note')).toHaveValue('Typed notes remain available while recording is off.');
  await page.evaluate(async () => {
    const response = await fetch('/__fixture/status?state=settings-recovered');
    if (!response.ok) throw new Error('Could not recover the settings fixture.');
  });
  await page.getByRole('button', { name: 'Refresh and retry' }).click();
  await expect(page.getByLabel('Enable session recording & recaps')).not.toBeChecked();
  await page.getByRole('button', { name: 'Client recap' }).click();
  await expect(page.getByRole('button', { name: 'Generate overview' })).toHaveCount(0);
  await expect(page.getByText('A saved overview about balance and control.', { exact: true }).last()).toBeVisible();
  await page.goto('/?view=client');
  await expect(page.getByText('A saved overview about balance and control.').first()).toBeVisible();
});

test('setting toggle saves with revision and conflicts leave the prior value intact', async ({ page }) => {
  await installFixture(page, { recordingEnabled: false, failSettingsSave: true });
  await page.goto('/?view=coach');
  const toggle = page.getByLabel('Enable session recording & recaps');
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(page.getByRole('alert')).toContainText('Setting changed elsewhere. Refresh before retrying.');
  await expect(toggle).not.toBeChecked();
  await page.getByRole('button', { name: 'Refresh and retry' }).click();
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();
  await expect(page.getByRole('button', { name: 'Upload recording' })).toBeVisible();
});

test('disabling recording persists across reload and preserves historical content', async ({ page }) => {
  await installFixture(page, { seedPublished: true });
  await page.goto('/?view=coach');
  const toggle = page.getByLabel('Enable session recording & recaps');
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await expect(toggle).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Upload recording' })).toHaveCount(0);
  await page.reload();
  await expect(toggle).toBeEnabled();
  await expect(toggle).not.toBeChecked();
  await expect(page.getByLabel('Private typed note')).toBeVisible();
  await expect(page.getByText('To transcribe a voice note', { exact: false })).toHaveCount(0);
  await page.getByRole('button', { name: 'Client recap' }).click();
  await expect(page.getByLabel('Overview')).toHaveValue('A saved overview about balance and control.');
  await expect(page.getByRole('button', { name: /generate overview/i })).toHaveCount(0);
  await page.screenshot({ path: 'test-results/playwright/session-recording-off.png', fullPage: true });
  await page.goto('/dashboard/sessions?session=session-browser-fixture');
  await expect(page.getByRole('heading', { name: 'What we worked on' })).toBeVisible();
});

test('failed disable remains closed until refresh confirms the saved setting and keeps dirty notes', async ({ page }) => {
  await installFixture(page, { recordingEnabled: true, failSettingsSave: true });
  await page.goto('/?view=coach');
  const toggle = page.getByLabel('Enable session recording & recaps');
  await expect(toggle).toBeChecked();
  await expect(page.getByRole('button', { name: 'Upload recording' })).toBeVisible();
  await page.getByLabel('Private typed note').fill('Keep this unsaved note through the failed setting save.');
  await toggle.click();
  await expect(page.getByRole('alert')).toContainText('Setting changed elsewhere. Refresh before retrying.');
  await expect(toggle).toBeChecked();
  await expect(toggle).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Upload recording' })).toHaveCount(0);
  await expect(page.getByLabel('Private typed note')).toHaveValue('Keep this unsaved note through the failed setting save.');
  await page.getByRole('button', { name: 'Refresh and retry' }).click();
  await expect(toggle).toBeChecked();
  await expect(toggle).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Upload recording' })).toBeVisible();
  await expect(page.getByLabel('Private typed note')).toHaveValue('Keep this unsaved note through the failed setting save.');
});

test('delayed setting load stays fail-closed until the server confirms enabled', async ({ page }) => {
  const { releaseSettings } = await installFixture(page, { recordingEnabled: true, holdSettings: true });
  await page.goto('/?view=coach');
  await expect(page.getByRole('button', { name: 'Upload recording' })).toHaveCount(0);
  await expect(page.getByRole('status')).toContainText('Loading setting…');
  releaseSettings();
  await expect(page.getByRole('button', { name: 'Upload recording' })).toBeVisible();
});

test('coach saves, approves, publishes, reconciles while dirty, and republishes a later revision', async ({ page }) => {
  await installFixture(page);
  await page.goto('/?view=coach');
  await page.getByRole('button', { name: 'Client recap' }).click();
  await expect(page.getByText('A saved overview about balance and control.', { exact: true }).last()).toBeVisible();
  const preview = page.getByText('Client preview').locator('..').locator('..');
  await expect(preview.getByText('Private narrative title')).not.toBeVisible();

  const overview = page.getByLabel('Overview');
  await overview.fill('A revised overview for the first publication.');
  await expect(page.getByRole('button', { name: 'Publish to client' })).toBeDisabled();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByRole('button', { name: 'Approve saved recap' }).click();
  await page.getByRole('button', { name: 'Publish to client' }).click();
  await expect(page.getByText('Publishing…', { exact: true })).toBeVisible();
  await expect(page.getByText('Recap published to the client dashboard.')).toBeVisible();

  await page.goto('/dashboard/sessions?session=session-browser-fixture');
  await expect(page.getByRole('article').getByText('A revised overview for the first publication.', { exact: true })).toBeVisible();
  await page.goto('/?view=coach');
  await page.getByRole('button', { name: 'Client recap' }).click();

  const laterOverview = page.getByLabel('Overview');
  await laterOverview.fill('Unsaved later wording must survive status refresh.');
  await page.evaluate(() => fetch('/__fixture/status?state=unknown'));
  await page.getByRole('button', { name: 'Refresh publication status' }).click();
  await expect(page.getByText('Publication unconfirmed', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Check and retry publication' })).toBeVisible();
  await expect(laterOverview).toHaveValue('Unsaved later wording must survive status refresh.');
  await page.getByRole('button', { name: 'Check and retry publication' }).click();
  await expect(laterOverview).toHaveValue('Unsaved later wording must survive status refresh.');

  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText(/remains published.*not yet published/)).toBeVisible();
  await page.goto('/dashboard/sessions?session=session-browser-fixture');
  await expect(page.getByRole('article').getByText('A revised overview for the first publication.', { exact: true })).toBeVisible();
  await expect(page.getByRole('article').getByText('Unsaved later wording must survive status refresh.', { exact: true })).not.toBeVisible();
  await page.goto('/?view=coach');
  await page.getByRole('button', { name: 'Client recap' }).click();
  await page.getByRole('button', { name: 'Approve saved recap' }).click();
  await page.evaluate(() => fetch('/__fixture/status?state=fail-next'));
  await page.getByRole('button', { name: 'Publish to client' }).click();
  await expect(page.getByText('Synthetic delivery failure.')).toBeVisible();
  await expect(page.getByText('Recap published to the client dashboard.')).not.toBeVisible();
  await page.getByRole('button', { name: 'Retry publication' }).click();
  await expect(page.getByText('Published', { exact: true })).toBeVisible();
  await expect(page.getByText('Recap published to the client dashboard.')).toBeVisible();
  await page.screenshot({ path: 'test-results/playwright/session-publication-coach.png', fullPage: true });
  await page.goto('/dashboard/sessions?session=session-browser-fixture');
  await expect(page.getByRole('article').getByText('Unsaved later wording must survive status refresh.', { exact: true })).toBeVisible();
});

test('client list, stable detail deep link, and workout latest entry render published content', async ({ page }) => {
  await installFixture(page, { seedPublished: true });
  await page.goto('/?view=client');
  await expect(page.getByRole('heading', { name: 'Sessions' })).toBeVisible();
  await expect(page.getByText('A saved overview about balance and control.').first()).toBeVisible();
  // Progress updates left the client Sessions page (#342): only published recaps are listed.
  await expect(page.getByText('Latest', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Earlier', exact: true })).toBeVisible();
  await expect(page.getByRole('article')).toHaveCount(2); // the two seeded recaps, nothing else
  await expect(page.getByRole('link', { name: /Latest session recap/ })).toHaveAttribute('href', `/dashboard/sessions?session=${sessionId}`);
  await page.getByRole('article').first().getByRole('link').click();
  await expect(page.getByRole('heading', { name: 'What we worked on' })).toBeVisible();
  await expect(page.getByText('Stay tall')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Go to workout', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Message Coach', exact: true })).toHaveAttribute('href', '/dashboard/messages?compose=1&recapDate=2026-09-15');
  await expect(page.getByText('Private narrative title')).not.toBeVisible();
  await page.screenshot({ path: 'test-results/playwright/session-publication-client.png', fullPage: true });

  // Older historical recaps omit "Go to workout" while carrying their recap date into Messages (#489).
  await page.goto('/dashboard/sessions?session=older-session');
  await expect(page.getByText('An older recap.', { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Go to workout', exact: true })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Message Coach', exact: true })).toHaveAttribute('href', '/dashboard/messages?compose=1&recapDate=2026-08-20');
});

for (const response of ['empty', 'failure', 'network'] as const) {
  test(`optional client recaps stay hidden on ${response} with no published content`, async ({ page }) => {
    await page.route('**/api/session-recaps', async (route) => {
      if (response === 'network') return route.abort();
      return route.fulfill({ status: response === 'failure' ? 500 : 200, json: response === 'failure' ? { error: 'Synthetic outage' } : { sessions: [] } });
    });
    await page.goto('/?view=client');
    await page.waitForLoadState('networkidle');
    await expect(page.getByRole('heading', { name: 'Sessions', exact: true })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Workout recap entry' })).toBeEmpty();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page.getByRole('status')).toHaveCount(0);
    await expect(page.getByRole('article')).toHaveCount(0);
    await expect(page.getByText('No session updates yet.')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Earlier', exact: true })).toHaveCount(0);
    if (response === 'empty') {
      await expect(page.getByText('No session recaps yet', { exact: true })).toBeVisible();
    } else {
      await expect(page.getByText('No session recaps yet', { exact: true })).toHaveCount(0);
    }
  });
}

test('client detail keeps API failures actionable before declaring a recap unavailable', async ({ page }) => {
  await installFixture(page, { seedPublished: true, failFirstRecap: true });
  await page.goto('/dashboard/sessions?session=session-browser-fixture');
  await expect(page.getByRole('alert')).toContainText('Session recaps could not load (503).');
  await expect(page.getByText('This session recap is unavailable.')).not.toBeVisible();
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByRole('heading', { name: 'What we worked on' })).toBeVisible();
});

test('approved saved recap generates editable metadata before save, reapproval, and publication', async ({ page }) => {
  await installFixture(page, { missingMetadataApproved: true });
  await page.goto('/?view=coach');
  await page.getByRole('button', { name: 'Client recap' }).click();
  await expect(page.getByText('Save an overview before publishing this recap.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Publish to client' })).toBeDisabled();
  await page.getByRole('button', { name: 'Generate overview' }).click();
  await expect(page.getByText('Overview suggested. Review and edit it, then save the session.')).toBeVisible();
  await expect(page.getByLabel('Overview')).toHaveValue('Generated overview from the saved recap.');
  await expect(page.getByText('No overview written yet.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Publish to client' })).toBeDisabled();
  await page.getByLabel('Overview').fill('Coach-edited generated overview.');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Publish to client' })).toBeDisabled();
  await page.getByRole('button', { name: 'Approve saved recap' }).click();
  await page.getByRole('button', { name: 'Publish to client' }).click();
  await expect(page.getByText('Recap published to the client dashboard.')).toBeVisible();
  await page.goto('/dashboard/sessions?session=session-browser-fixture');
  await expect(page.getByRole('article').getByText('Coach-edited generated overview.', { exact: true })).toBeVisible();
});

test('delayed metadata suggestions do not overwrite edits made after the request starts', async ({ page }) => {
  await installFixture(page, { missingMetadataApproved: true, metadataDelay: 300 });
  await page.goto('/?view=coach');
  await page.getByRole('button', { name: 'Client recap' }).click();
  await page.getByRole('button', { name: 'Generate overview' }).click();
  await page.getByLabel('What you told me').fill('A coach edit made while suggestions are pending.');
  await expect(page.getByText('Suggestions were not applied because the draft changed while they were being prepared.')).toBeVisible();
  await expect(page.getByLabel('Overview')).toHaveValue('');
  await expect(page.getByLabel('What you told me')).toHaveValue('A coach edit made while suggestions are pending.');
});

test('metadata provider error preserves the saved fields and allows an explicit retry', async ({ page }) => {
  await installFixture(page, { failFirstMetadata: true });
  await page.goto('/?view=coach');
  await page.getByRole('button', { name: 'Client recap' }).click();
  await page.getByRole('button', { name: 'Regenerate overview' }).click();
  await expect(page.getByRole('alert')).toContainText('Your draft was not changed.');
  await expect(page.getByLabel('Overview')).toHaveValue('A saved overview about balance and control.');
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Regenerate overview' }).click();
  await expect(page.getByLabel('Overview')).toHaveValue('Generated overview from the saved recap.');
  await expect(page.getByRole('alert')).not.toBeVisible();
});

type DeleteFixtureSession = { id: string; date: string; title: string; revision: number; deletable: boolean };

/** Session list fixture for the Delete draft flow; records each DELETE body it receives. */
async function installDeleteFixture(page: Page, seeded: DeleteFixtureSession[]) {
  let sessions = [...seeded];
  const deletes: Array<{ email: string; id: string; revision: number }> = [];
  const full = (item: DeleteFixtureSession) => ({
    id: item.id, clientEmail: email, date: item.date, title: item.title, revision: item.revision,
    notes: { subjective: '', objective: '', assessment: '', plan: '' }, recap: { overview: '', topics: [], takeaways: '', feedback: '', nextSteps: '' }, segments: [], checklist: {},
    dictation: { status: 'needed', note: '', reason: '' }, audio: { session: false, dictation: false },
    approvals: { recap: null, transcript: null }, createdAt: 1, updatedAt: 1,
  });
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    // These fixtures hold no Session Agenda; Session Review asks for one beside every session (#463).
    if (url.pathname === '/api/session-agenda') return route.fulfill({ json: url.searchParams.has('sessionId') ? { agenda: null } : { agendas: [] } });
    if (url.pathname === '/api/session-recording-settings') return route.fulfill({ json: { recording: { enabled: false, revision: 1, updatedAt: null } } });
    if (url.pathname === '/api/session-jobs') return route.fulfill({ json: { jobs: [], worker: { status: 'healthy', lastSeenAt: Date.now() } } });
    if (url.pathname === '/api/session-publication') {
      const item = sessions.find((candidate) => candidate.id === url.searchParams.get('id'));
      return route.fulfill({ json: { publication: { state: item?.deletable ? 'unpublished' : 'published', revision: item?.revision ?? 1, publicationId: null, lastPublishedRevision: item?.deletable ? null : item?.revision ?? 1, publishedAt: item?.deletable ? null : Date.now(), error: null, pendingRevision: null } } });
    }
    if (url.pathname === '/api/sessions' && request.method() === 'GET') {
      const id = url.searchParams.get('id');
      if (!id) return route.fulfill({ json: { sessions: sessions.map((item) => ({ ...full(item), deletable: item.deletable })) } });
      const item = sessions.find((candidate) => candidate.id === id);
      if (!item) return route.fulfill({ status: 404, json: { error: 'Session not found' } });
      return route.fulfill({ json: { session: full(item), preview: { ...full(item), recap: null, transcript: null }, deletable: item.deletable } });
    }
    if (url.pathname === '/api/sessions' && request.method() === 'DELETE') {
      const body = request.postDataJSON();
      deletes.push(body);
      sessions = sessions.filter((item) => item.id !== body.id);
      return route.fulfill({ json: { deleted: { id: body.id } } });
    }
    return route.continue();
  });
  return { deletes };
}

test('coach confirms and deletes an unpublished draft, then moves to the next session', async ({ page }) => {
  const fixture = await installDeleteFixture(page, [
    { id: 'empty-draft', date: '2026-10-20', title: 'Empty Monday draft', revision: 3, deletable: true },
    { id: 'published-session', date: '2026-10-13', title: 'Published session', revision: 2, deletable: false },
  ]);
  await page.goto('/?view=coach');
  await expect(page.getByLabel('Session title')).toHaveValue('Empty Monday draft');
  const deleteButton = page.getByRole('button', { name: 'Delete draft' });

  let confirmText = '';
  page.once('dialog', (dialog) => { confirmText = dialog.message(); void dialog.dismiss(); });
  await deleteButton.click();
  await expect.poll(() => confirmText).toContain('"Empty Monday draft"');
  expect(confirmText).toContain('Oct 20, 2026');
  await expect(page.getByLabel('Session title')).toHaveValue('Empty Monday draft');
  expect(fixture.deletes).toEqual([]);

  page.once('dialog', (dialog) => void dialog.accept());
  await deleteButton.click();
  await expect(page.getByRole('status').filter({ hasText: 'Deleted the draft "Empty Monday draft".' })).toBeVisible();
  expect(fixture.deletes).toEqual([{ email, id: 'empty-draft', revision: 3 }]);
  await expect(page.getByLabel('Session title')).toHaveValue('Published session');
  await expect(page.getByRole('button', { name: 'Empty Monday draft' })).toHaveCount(0);
  await expect(page.getByText('1 session', { exact: true })).toBeVisible();
  // A published session has no Delete draft action.
  await expect(page.getByRole('button', { name: 'Delete draft' })).toHaveCount(0);
});

test('deleting the only draft leaves the empty state', async ({ page }) => {
  const fixture = await installDeleteFixture(page, [{ id: 'only-draft', date: '2026-10-21', title: 'Abandoned draft', revision: 1, deletable: true }]);
  await page.goto('/?view=coach');
  await expect(page.getByLabel('Session title')).toHaveValue('Abandoned draft');
  page.once('dialog', (dialog) => void dialog.accept());
  await page.getByRole('button', { name: 'Delete draft' }).click();
  await expect(page.getByRole('heading', { name: 'Create the first session' })).toBeVisible();
  await expect(page.getByText('No sessions yet.')).toBeVisible();
  expect(fixture.deletes).toEqual([{ email, id: 'only-draft', revision: 1 }]);
});

// Meeting Notes links to `/builder/<email>?view=sessions&session=<id>`; the workspace receives the id.
async function installDeepLinkFixture(page: Page) {
  const sessions = [
    { id: 'session-newest', date: '2026-10-20', title: 'Newest session' },
    { id: 'session-older', date: '2026-10-01', title: 'Older linked session' },
  ].map((item) => ({
    ...item, clientEmail: email, revision: 1, notes: { subjective: '', objective: '', assessment: '', plan: '' }, recap: recap(), segments: [], checklist: {},
    dictation: { status: 'not_captured', note: '', reason: 'Synthetic browser fixture.' }, audio: { session: false, dictation: false },
    approvals: { recap: null, transcript: null }, createdAt: 1, updatedAt: 1,
  }));
  const detailRequests: string[] = [];
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    // These fixtures hold no Session Agenda; Session Review asks for one beside every session (#463).
    if (url.pathname === '/api/session-agenda') return route.fulfill({ json: url.searchParams.has('sessionId') ? { agenda: null } : { agendas: [] } });
    if (url.pathname === '/api/session-recording-settings') return route.fulfill({ json: { recording: { enabled: true, revision: 1, updatedAt: null } } });
    if (url.pathname === '/api/session-jobs') return route.fulfill({ json: { jobs: [], worker: { status: 'healthy', lastSeenAt: Date.now() } } });
    if (url.pathname === '/api/session-publication') return route.fulfill({ json: { publication: { state: 'unpublished', revision: 1, publicationId: null, lastPublishedRevision: null, publishedAt: null, error: null, pendingRevision: null } } });
    if (url.pathname === '/api/sessions' && request.method() === 'GET') {
      expect(url.searchParams.get('email')).toBe(email);
      const id = url.searchParams.get('id');
      if (!id) return route.fulfill({ json: { sessions: sessions.map(({ notes, recap: _recap, segments, checklist, createdAt, ...summary }) => ({ ...summary, dictation: { status: summary.dictation.status } })) } });
      detailRequests.push(id);
      const session = sessions.find((item) => item.id === id);
      if (!session) return route.fulfill({ status: 404, json: { error: 'Session not found.' } });
      return route.fulfill({ json: { session, preview: { ...session, transcript: null } } });
    }
    return route.continue();
  });
  return detailRequests;
}

test('a session deep link opens that session instead of the newest one', async ({ page }) => {
  const detailRequests = await installDeepLinkFixture(page);
  await page.goto('/?view=coach&session=session-older');
  await expect(page.getByLabel('Session title')).toHaveValue('Older linked session');
  await expect(page.getByText(/That session link doesn't match/)).toHaveCount(0);
  expect(detailRequests.every((id) => id === 'session-older')).toBe(true);
});

test('an unknown or other client\'s session id falls back to the sessions list with a notice', async ({ page }) => {
  const detailRequests = await installDeepLinkFixture(page);
  await page.goto('/?view=coach&session=another-clients-session');
  await expect(page.getByLabel('Session title')).toHaveValue('Newest session');
  await expect(page.getByRole('status').filter({ hasText: "That session link doesn't match any of Browser Fixture's sessions" })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(detailRequests).not.toContain('another-clients-session');
  await page.getByRole('button', { name: 'Dismiss notice' }).click();
  await expect(page.getByText(/That session link doesn't match/)).toHaveCount(0);
});

test('without a session link the newest session opens as before', async ({ page }) => {
  await installDeepLinkFixture(page);
  await page.goto('/?view=coach');
  await expect(page.getByLabel('Session title')).toHaveValue('Newest session');
  await expect(page.getByText(/That session link doesn't match/)).toHaveCount(0);
});

test('coach deletes the recording and transcript of a published session and keeps the recap', async ({ page }) => {
  let session = {
    id: 'published-recorded', clientEmail: email, date: '2026-10-13', title: 'Published recorded session', revision: 4,
    notes: { subjective: 'Kept note.', objective: '', assessment: '', plan: '' }, recap: recap(), checklist: {},
    segments: [{ id: 'seg-1', start: 0, end: 3, speaker: 'chunk-0:A', text: 'A private transcript line.', reviewed: true }],
    dictation: { status: 'attached', note: '', reason: '' }, audio: { session: true, dictation: true },
    approvals: { recap: 4 as number | null, transcript: 4 as number | null }, createdAt: 1, updatedAt: 1,
  };
  const deletes: unknown[] = [];
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    // These fixtures hold no Session Agenda; Session Review asks for one beside every session (#463).
    if (url.pathname === '/api/session-agenda') return route.fulfill({ json: url.searchParams.has('sessionId') ? { agenda: null } : { agendas: [] } });
    if (url.pathname === '/api/session-recording-settings') return route.fulfill({ json: { recording: { enabled: false, revision: 2, updatedAt: null } } });
    if (url.pathname === '/api/session-jobs') return route.fulfill({ json: { jobs: [], worker: { status: 'healthy', lastSeenAt: Date.now() } } });
    if (url.pathname === '/api/session-audio') return route.fulfill({ status: 404, body: '' });
    if (url.pathname === '/api/session-publication') return route.fulfill({ json: { publication: { state: 'published', revision: session.revision, publicationId, lastPublishedRevision: 4, publishedAt: Date.now(), error: null, pendingRevision: null } } });
    if (url.pathname === '/api/sessions' && request.method() === 'GET') {
      if (!url.searchParams.get('id')) return route.fulfill({ json: { sessions: [{ id: session.id, clientEmail: email, date: session.date, title: session.title, revision: session.revision, audio: session.audio, approvals: session.approvals, dictation: { status: session.dictation.status }, updatedAt: 1, deletable: false }] } });
      return route.fulfill({ json: { session, preview: { ...session, transcript: null }, deletable: false } });
    }
    if (url.pathname === '/api/sessions' && request.method() === 'POST') {
      const body = request.postDataJSON();
      deletes.push(body);
      session = { ...session, revision: session.revision + 1, segments: [], audio: { session: false, dictation: false }, approvals: { recap: 4, transcript: null } };
      return route.fulfill({ json: { session, preview: { ...session, transcript: null }, deletable: false } });
    }
    return route.continue();
  });
  await page.goto('/?view=coach');
  await expect(page.getByLabel('Session title')).toHaveValue('Published recorded session');
  await page.getByRole('button', { name: 'Transcript lookup' }).click();
  await page.getByRole('searchbox', { name: 'Search transcript' }).fill('private');
  await expect(page.getByText('A private transcript line.')).toBeVisible();
  const deleteButton = page.getByRole('button', { name: 'Delete recording and transcript' });
  await page.screenshot({ path: 'test-results/playwright/delete-recording-before.png', fullPage: true });

  page.once('dialog', (dialog) => void dialog.dismiss());
  await deleteButton.click();
  expect(deletes).toEqual([]);

  let confirmText = '';
  page.once('dialog', (dialog) => { confirmText = dialog.message(); void dialog.accept(); });
  await deleteButton.click();
  await expect(page.getByRole('status').filter({ hasText: 'Deleted the recording and transcript. Notes and the client recap are kept.' })).toBeVisible();
  expect(confirmText).toContain('"Published recorded session"');
  expect(deletes).toEqual([{ email, id: 'published-recorded', revision: 4, action: 'delete-recording' }]);
  await expect(page.getByText('A private transcript line.')).toHaveCount(0);
  await page.getByRole('searchbox', { name: 'Search transcript' }).fill('private');
  await expect(page.getByText('0 matching passages')).toBeVisible();
  await expect(page.getByText('No session recording attached.')).toBeVisible();
  await expect(deleteButton).toHaveCount(0);
  await page.screenshot({ path: 'test-results/playwright/delete-recording-after.png', fullPage: true });
});
