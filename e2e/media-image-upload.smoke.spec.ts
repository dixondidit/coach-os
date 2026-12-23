import { expect, test } from '@playwright/test';
import { serviceIdentity } from './support/service-identity';

const serviceHeaders = {
  'CF-Access-Client-Id': serviceIdentity.id,
  'CF-Access-Client-Secret': serviceIdentity.secret,
};

test('production reserves one private image upload idempotently before exposing a one-time URL', async ({ request }) => {
  const endpoint = 'http://127.0.0.1:4321/api/admin/media/images/reservations';
  const input = {
    commandKey: 'command:e2e-reserve-private-image',
    filename: 'split-squat.png',
    contentType: 'image/png',
    sizeBytes: 1024,
    title: 'Split Squat setup',
    description: 'Front-view setup reference.',
    sourceNote: 'Recorded in the studio.',
  };

  expect((await request.post(endpoint, { data: input })).status()).toBe(401);
  expect((await request.post('http://127.0.0.1:4323/api/admin/media/images/reservations', { data: input })).status()).toBe(403);

  const before = Math.floor(Date.now() / 1000);
  const created = await request.post(endpoint, { headers: serviceHeaders, data: input });
  const createdText = await created.text();
  expect(created.status(), createdText).toBe(201);
  const createdBody = JSON.parse(createdText) as {
    reservation: { id: string; stableId: string; providerAssetId: string; status: string; uploadUrlExpiresAt: number };
    uploadUrl: string;
    recordedOutcome: boolean;
  };
  expect(createdBody).toMatchObject({
    reservation: {
      id: expect.stringMatching(/^media-upload-reservation:/),
      stableId: expect.stringMatching(/^media-asset:/),
      providerAssetId: expect.stringMatching(/^image-/),
      status: 'uploading',
    },
    uploadUrl: expect.stringContaining('/test/cloudflare/upload/'),
    recordedOutcome: false,
  });
  expect(createdBody.reservation.uploadUrlExpiresAt).toBeGreaterThanOrEqual(before + 29 * 60);
  expect(createdBody.reservation.uploadUrlExpiresAt).toBeLessThanOrEqual(before + 30 * 60 + 5);

  const replay = await request.post(endpoint, { headers: serviceHeaders, data: input });
  expect(replay.status()).toBe(200);
  const replayBody = await replay.json();
  expect(replayBody).toMatchObject({
    reservation: {
      id: createdBody.reservation.id,
      stableId: createdBody.reservation.stableId,
      providerAssetId: createdBody.reservation.providerAssetId,
      status: 'uploading',
    },
    recordedOutcome: true,
    resumeRequired: true,
  });
  expect(Object.hasOwn(replayBody, 'uploadUrl')).toBe(false);

  const reservation = await request.get(`http://127.0.0.1:4321/api/admin/media/images/reservations/${encodeURIComponent(createdBody.reservation.id)}`, { headers: serviceHeaders });
  expect(reservation.status()).toBe(200);
  const reservationBody = await reservation.json();
  expect(reservationBody).toMatchObject({
    reservation: {
      id: createdBody.reservation.id,
      title: input.title,
      description: input.description,
      sourceNote: input.sourceNote,
    },
    actions: [{ commandKey: input.commandKey, actionType: 'reserve-image-upload', status: 'succeeded' }],
  });
  expect(JSON.stringify(reservationBody)).not.toContain(createdBody.uploadUrl);

  const oversized = await request.post(endpoint, {
    headers: serviceHeaders,
    data: { ...input, commandKey: 'command:e2e-oversized-image', sizeBytes: 10 * 1024 * 1024 + 1 },
  });
  expect(oversized.status()).toBe(413);
  await expect(oversized.json()).resolves.toMatchObject({ error: 'Images must be 10 MB or smaller', recordedOutcome: true });
});

test('production verifies an upload from image details into one private Managed Media Asset and edits its information idempotently', async ({ request }) => {
  const reservationInput = {
    commandKey: 'command:e2e-verify-private-image-reservation',
    filename: 'coach-lunge.png',
    contentType: 'image/png',
    sizeBytes: 2048,
    title: 'Coach lunge setup',
    description: 'Original description.',
    sourceNote: 'Original source note.',
  };
  const reservationResponse = await request.post('http://127.0.0.1:4321/api/admin/media/images/reservations', { headers: serviceHeaders, data: reservationInput });
  expect(reservationResponse.status()).toBe(201);
  const reserved = await reservationResponse.json() as { reservation: { id: string; stableId: string }; uploadUrl: string };

  const uploaded = await request.post(reserved.uploadUrl, {
    multipart: { file: { name: reservationInput.filename, mimeType: reservationInput.contentType, buffer: Buffer.from(fakePng(800, 600, reservationInput.sizeBytes)) } },
  });
  expect(uploaded.status()).toBe(200);

  const beforeVerify = Math.floor(Date.now() / 1000);
  const verifyEndpoint = `http://127.0.0.1:4321/api/admin/media/images/reservations/${encodeURIComponent(reserved.reservation.id)}/verify`;
  const verifiedResponse = await request.post(verifyEndpoint, { headers: serviceHeaders, data: { commandKey: 'command:e2e-verify-private-image' } });
  expect(verifiedResponse.status()).toBe(200);
  const verified = await verifiedResponse.json() as {
    asset: { stableId: string; providerAssetId: string; managementStatus: string; accessPolicy: string; lifecycleStatus: string; title: string; description: string; sourceNote: string; contentType: string | null; width: number | null; height: number | null; sizeBytes: number | null; providerStatus: string };
    catalogueAsset: { stableId: string; processingState: string; accessState: string; associationUrl: string };
    preview: { url: string; expiresAt: number };
    recordedOutcome: boolean;
  };
  expect(verified).toMatchObject({
    asset: {
      stableId: reserved.reservation.stableId,
      managementStatus: 'managed',
      accessPolicy: 'private',
      lifecycleStatus: 'active',
      title: reservationInput.title,
      description: reservationInput.description,
      sourceNote: reservationInput.sourceNote,
      // Verification reads image details only — the account refuses the bytes
      // (#332) — and there is no hosted Images binding here, so these are
      // unobserved. The reservation's declared type and size are not copied in.
      contentType: null,
      width: null,
      height: null,
      sizeBytes: null,
      providerStatus: 'ready',
    },
    catalogueAsset: {
      stableId: reserved.reservation.stableId,
      processingState: 'ready',
      accessState: 'signed',
      associationUrl: expect.stringMatching(/^https:\/\/imagedelivery\.net\//),
    },
    recordedOutcome: false,
  });
  const previewUrl = new URL(verified.preview.url);
  expect(previewUrl.origin).toBe('https://imagedelivery.net');
  expect(previewUrl.searchParams.get('sig')).toMatch(/^[a-f0-9]{64}$/);
  expect(Number(previewUrl.searchParams.get('exp'))).toBe(verified.preview.expiresAt);
  expect(verified.preview.expiresAt).toBeGreaterThanOrEqual(beforeVerify + 4 * 60 * 60 - 2);
  expect(verified.preview.expiresAt).toBeLessThanOrEqual(beforeVerify + 4 * 60 * 60 + 5);

  const replayResponse = await request.post(verifyEndpoint, { headers: serviceHeaders, data: { commandKey: 'command:e2e-verify-private-image' } });
  expect(replayResponse.status()).toBe(200);
  await expect(replayResponse.json()).resolves.toMatchObject({ asset: { stableId: reserved.reservation.stableId }, recordedOutcome: true });

  const editEndpoint = `http://127.0.0.1:4321/api/admin/media/assets/${encodeURIComponent(reserved.reservation.stableId)}`;
  const editInput = {
    commandKey: 'command:e2e-edit-private-image',
    expectedCatalogueVersion: 1,
    title: 'Coach reverse lunge setup',
    description: null,
    sourceNote: 'Updated studio source.',
    accessPolicy: 'private' as const,
    lifecycleStatus: 'active' as const,
  };
  const editedResponse = await request.patch(editEndpoint, { headers: serviceHeaders, data: editInput });
  expect(editedResponse.status()).toBe(200);
  await expect(editedResponse.json()).resolves.toMatchObject({
    asset: { stableId: reserved.reservation.stableId, title: editInput.title, description: null, sourceNote: editInput.sourceNote },
    recordedOutcome: false,
  });
  const editReplay = await request.patch(editEndpoint, { headers: serviceHeaders, data: editInput });
  expect(editReplay.status()).toBe(200);
  await expect(editReplay.json()).resolves.toMatchObject({ asset: { stableId: reserved.reservation.stableId, title: editInput.title }, recordedOutcome: true });

  const reservationRead = await request.get(`http://127.0.0.1:4321/api/admin/media/images/reservations/${encodeURIComponent(reserved.reservation.id)}`, { headers: serviceHeaders });
  const reservationState = await reservationRead.json() as { reservation: { status: string }; actions: Array<{ actionType: string; status: string }> };
  expect(reservationState.reservation.status).toBe('verified');
  expect(reservationState.actions).toEqual(expect.arrayContaining([
    expect.objectContaining({ actionType: 'reserve-image-upload', status: 'succeeded' }),
    expect.objectContaining({ actionType: 'verify-image-upload', status: 'succeeded' }),
    expect.objectContaining({ actionType: 'edit-media-information', status: 'succeeded' }),
  ]));
  expect(JSON.stringify(reservationState)).not.toContain(verified.preview.url);

  const catalogue = await request.get(`http://127.0.0.1:4321/api/admin/media/catalogue?q=${encodeURIComponent(editInput.title)}`, { headers: serviceHeaders });
  await expect(catalogue.json()).resolves.toMatchObject({
    assets: [{ stableId: reserved.reservation.stableId, title: editInput.title, managementStatus: 'managed', processingState: 'ready', accessState: 'signed' }],
  });
});

test('production records mismatched and indeterminate verification outcomes and resumes the same reservation identity', async ({ request }) => {
  const reserve = async (suffix: string) => {
    const response = await request.post('http://127.0.0.1:4321/api/admin/media/images/reservations', {
      headers: serviceHeaders,
      data: {
        commandKey: `command:e2e-${suffix}-reservation`,
        filename: `${suffix}.png`,
        contentType: 'image/png',
        sizeBytes: 1024,
        title: `${suffix} image`,
      },
    });
    expect(response.status()).toBe(201);
    return response.json() as Promise<{ reservation: { id: string; stableId: string; providerAssetId: string }; uploadUrl: string }>;
  };

  const mismatched = await reserve('mismatched');
  expect((await request.post(mismatched.uploadUrl, {
    multipart: { file: { name: 'mismatched.png', mimeType: 'image/png', buffer: Buffer.from(fakePng(20, 10, 1024)) } },
  })).status()).toBe(200);
  // Details are all verification can check, so the definite failure is one they
  // show: the hosted image carries another Media Asset's ownership metadata.
  expect((await request.post('http://127.0.0.1:4321/test/image-details', {
    data: { providerAssetId: mismatched.reservation.providerAssetId, metadata: { coachOsStableId: 'media-asset:someone-else', managed: true } },
  })).status()).toBe(200);
  const mismatchVerification = await request.post(`http://127.0.0.1:4321/api/admin/media/images/reservations/${encodeURIComponent(mismatched.reservation.id)}/verify`, {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-mismatched-verification' },
  });
  expect(mismatchVerification.status()).toBe(422);
  await expect(mismatchVerification.json()).resolves.toMatchObject({ error: 'Uploaded image identity does not match its reservation', recordedOutcome: true });

  const resumedResponse = await request.post(`http://127.0.0.1:4321/api/admin/media/images/reservations/${encodeURIComponent(mismatched.reservation.id)}/upload-attempts`, {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-resume-mismatched-upload' },
  });
  expect(resumedResponse.status()).toBe(201);
  const resumed = await resumedResponse.json() as { reservation: { id: string; stableId: string; providerAssetId: string; status: string }; uploadUrl: string; recordedOutcome: boolean };
  expect(resumed).toMatchObject({
    reservation: { id: mismatched.reservation.id, stableId: mismatched.reservation.stableId, status: 'uploading' },
    uploadUrl: expect.stringContaining('/test/cloudflare/upload/'),
    recordedOutcome: false,
  });
  expect(resumed.reservation.providerAssetId).not.toBe(mismatched.reservation.providerAssetId);
  const resumeReplayResponse = await request.post(`http://127.0.0.1:4321/api/admin/media/images/reservations/${encodeURIComponent(mismatched.reservation.id)}/upload-attempts`, {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-resume-mismatched-upload' },
  });
  expect(resumeReplayResponse.status()).toBe(200);
  const resumeReplay = await resumeReplayResponse.json();
  expect(resumeReplay).toMatchObject({ reservation: { id: mismatched.reservation.id, stableId: mismatched.reservation.stableId, providerAssetId: resumed.reservation.providerAssetId }, recordedOutcome: true, resumeRequired: true });
  expect(Object.hasOwn(resumeReplay, 'uploadUrl')).toBe(false);

  const uncertain = await reserve('indeterminate');
  expect((await request.post(uncertain.uploadUrl, {
    multipart: { file: { name: 'indeterminate.png', mimeType: 'image/png', buffer: Buffer.from(fakePng(40, 30, 1024)) } },
  })).status()).toBe(200);
  expect((await request.post('http://127.0.0.1:4321/test/fail-next-image-inspection')).status()).toBe(200);
  const uncertainVerification = await request.post(`http://127.0.0.1:4321/api/admin/media/images/reservations/${encodeURIComponent(uncertain.reservation.id)}/verify`, {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-indeterminate-verification' },
  });
  expect(uncertainVerification.status()).toBe(503);
  await expect(uncertainVerification.json()).resolves.toMatchObject({ error: 'E2E image inspection unavailable', recordedOutcome: true });

  const uncertainState = await request.get(`http://127.0.0.1:4321/api/admin/media/images/reservations/${encodeURIComponent(uncertain.reservation.id)}`, { headers: serviceHeaders });
  await expect(uncertainState.json()).resolves.toMatchObject({
    reservation: { id: uncertain.reservation.id, stableId: uncertain.reservation.stableId, status: 'indeterminate' },
    actions: expect.arrayContaining([
      expect.objectContaining({ actionType: 'reserve-image-upload', status: 'succeeded' }),
      expect.objectContaining({ actionType: 'verify-image-upload', status: 'indeterminate' }),
    ]),
  });
});

test('Coach OS uploads, resumes, previews, and manages a private image without retaining provider URLs', async ({ page, request }) => {
  let reservationRequests = 0;
  await page.route('**/api/media-upload-reservations', async (route) => {
    if (route.request().method() === 'POST' && reservationRequests++ === 0) {
      const completed = await route.fetch();
      expect(completed.status()).toBe(201);
      await route.abort('failed');
      return;
    }
    await route.continue();
  });
  await page.goto('/media');
  await expect(page.getByRole('heading', { name: 'Media Catalogue' })).toBeVisible();
  await page.getByRole('button', { name: 'Upload image', exact: true }).click();

  await page.getByLabel('Image file').setInputFiles({
    name: 'browser-upload.png',
    mimeType: 'image/png',
    buffer: Buffer.from(fakePng(320, 240, 4096)),
  });
  await page.getByLabel('Internal title').fill('Browser upload image');
  await page.getByLabel('Description').fill('Uploaded through the Coach OS browser seam.');
  await page.getByLabel('Source note').fill('E2E studio capture.');

  expect((await request.post('http://127.0.0.1:4321/test/fail-next-image-upload')).status()).toBe(200);
  await page.getByRole('button', { name: 'Start upload' }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await page.getByRole('button', { name: 'Start upload' }).click();
  await expect(page.getByRole('alert')).toContainText('Upload interrupted');
  const reservationLabel = page.getByText(/Reservation media-upload-reservation:/);
  await expect(reservationLabel).toBeVisible();
  const reservationText = await reservationLabel.textContent();
  const recoveryStorage = await page.evaluate(() => Object.values(sessionStorage).join('\n'));
  expect(recoveryStorage).not.toContain('upload.imagedelivery.net');
  expect(recoveryStorage).not.toContain('imagedelivery.net');

  await page.getByRole('button', { name: 'Resume upload' }).click();
  await expect(page.getByRole('status')).toContainText('Private image ready');
  await expect(page.getByText('Upload complete · 100%')).toBeVisible();
  await expect(page.getByText(reservationText!)).toBeVisible();
  const immediatePreview = page.getByRole('img', { name: 'Private preview for Browser upload image' });
  await expect(immediatePreview).toHaveAttribute('src', /imagedelivery\.net.*exp=.*sig=/);
  await expect(page.getByText(/Preview expires in about 4 hours/)).toBeVisible();

  const card = page.getByRole('article', { name: 'Browser upload image Media Asset' });
  await expect(card).toBeVisible();
  await card.getByRole('button', { name: 'Manage information' }).click();
  const editor = page.getByRole('dialog', { name: 'Manage Browser upload image' });
  await editor.getByLabel('Internal title').fill('Browser upload image updated');
  await editor.getByLabel('Description').fill('Updated from the Media Catalogue.');
  await editor.getByRole('button', { name: 'Save information' }).click();
  const updatedCard = page.getByRole('article', { name: 'Browser upload image updated Media Asset' });
  await expect(updatedCard).toBeVisible();

  await updatedCard.getByRole('button', { name: 'Preview image' }).click();
  const previewDialog = page.getByRole('dialog', { name: 'Preview Browser upload image updated' });
  await expect(previewDialog.getByRole('img', { name: 'Browser upload image updated full demo' })).toHaveAttribute('src', /imagedelivery\.net.*exp=.*sig=/);
  await previewDialog.getByRole('button', { name: 'Close media preview' }).click();

  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  await expect(page.getByRole('button', { name: 'Upload image', exact: true })).toBeDisabled();
  await expect(updatedCard.getByRole('button', { name: 'Manage information' })).toBeDisabled();
  await expect(updatedCard.getByRole('button', { name: 'Preview image' })).toBeDisabled();
});

test('Coach OS completes an image retry that reconciliation verifies concurrently', async ({ page, request }) => {
  const image = Buffer.from(fakePng(640, 480, 4096));
  const reservedResponse = await request.post('http://127.0.0.1:4321/api/admin/media/images/reservations', {
    headers: serviceHeaders,
    data: {
      commandKey: 'command:e2e-coach-concurrent-image-reservation',
      filename: 'concurrent-image.png',
      contentType: 'image/png',
      sizeBytes: image.byteLength,
      title: 'Concurrent image recovery',
      description: null,
      sourceNote: null,
    },
  });
  expect(reservedResponse.status()).toBe(201);
  const reserved = await reservedResponse.json() as {
    reservation: ReservationFixture;
    uploadUrl: string;
  };
  expect((await request.post(reserved.uploadUrl, {
    multipart: { file: { name: 'concurrent-image.png', mimeType: 'image/png', buffer: image } },
  })).status()).toBe(200);

  await page.goto('/media');
  await page.evaluate((reservation) => {
    sessionStorage.setItem('coach-os-pending-image-upload', JSON.stringify({
      reservation,
      filename: 'concurrent-image.png',
      contentType: 'image/png',
      sizeBytes: 4096,
    }));
  }, reserved.reservation);
  await page.reload();
  await page.getByLabel('Image file').setInputFiles({
    name: 'concurrent-image.png',
    mimeType: 'image/png',
    buffer: image,
  });

  expect((await request.post('http://127.0.0.1:4321/test/block-next-image-creation')).status()).toBe(200);
  await page.getByRole('button', { name: 'Resume upload' }).click();
  await expect.poll(async () => {
    const response = await request.get('http://127.0.0.1:4321/test/image-creation-blocked');
    return (await response.json() as { blocked: boolean }).blocked;
  }).toBe(true);
  const verified = await request.post(
    `http://127.0.0.1:4321/api/admin/media/images/reservations/${encodeURIComponent(reserved.reservation.id)}/verify`,
    { headers: serviceHeaders, data: { commandKey: 'command:e2e-coach-concurrent-image-verification' } },
  );
  expect(verified.status()).toBe(200);
  expect((await request.post('http://127.0.0.1:4321/test/release-image-creation')).status()).toBe(200);

  await expect(page.getByRole('status')).toContainText('Private image ready');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByRole('article', { name: 'Concurrent image recovery Media Asset' })).toBeVisible();
});

interface ReservationFixture {
  id: string;
  stableId: string;
  providerAssetId: string;
  status: string;
}

function fakePng(width: number, height: number, size: number) {
  const bytes = new Uint8Array(size);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}
