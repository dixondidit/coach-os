import { expect, test } from '@playwright/test';
import { serviceIdentity } from './support/service-identity';

const serviceHeaders = {
  'CF-Access-Client-Id': serviceIdentity.id,
  'CF-Access-Client-Secret': serviceIdentity.secret,
};
const coachOs = 'http://127.0.0.1:4322';
const coachOsOrigin = { Origin: coachOs };

// Exercise 9137 ("E2E Z Generated 38") is unused by every other spec; it is
// renamed for this scenario only and restored afterwards.
const hingeExerciseId = 9137;
const hingeExerciseOriginalName = 'E2E Z Generated 38';
const unattachedId = 'media-asset:e2e-walkthrough-unattached';
const attachedId = 'media-asset:e2e-walkthrough-attached';

test('Coach OS walks a batch of Media Assets through dictated metadata and a review list', async ({ request, page }) => {
  let hingeStableId: string | null = null;
  expect((await request.post('http://127.0.0.1:4321/test/rename-exercise', { data: { id: hingeExerciseId, name: 'Hip Hinge' } })).status()).toBe(200);
  try {
    for (const fixture of [
      {
        stableId: unattachedId,
        provider: 'cloudflare-stream',
        providerAssetId: 'e2e-walkthrough-unattached',
        mediaType: 'video',
        title: 'Dictation Unattached Clip',
        description: 'Seeded unattached description',
        durationSeconds: 8,
        containsSpokenInstruction: true,
        providerDiscoverable: true,
      },
      {
        stableId: attachedId,
        provider: 'cloudflare-stream',
        providerAssetId: 'e2e-walkthrough-attached',
        mediaType: 'video',
        title: 'Dictation Attached Clip',
        description: 'Seeded attached description',
        sourceNote: 'Seeded attribution',
        durationSeconds: 8,
        containsSpokenInstruction: false,
        providerDiscoverable: true,
        attachExerciseName: 'E2E Z Generated 47',
      },
    ]) {
      expect((await request.post('http://127.0.0.1:4321/test/media-asset', { data: fixture })).status()).toBe(200);
    }
    // Earlier generated notes on the attached clip, for the review list's Mark reviewed.
    const seeded = await request.patch(`http://127.0.0.1:4321/api/admin/media/assets/${encodeURIComponent(attachedId)}`, {
      headers: serviceHeaders,
      data: {
        commandKey: 'command:e2e-walkthrough-seed-notes',
        expectedCatalogueVersion: 1,
        title: 'Dictation Attached Clip',
        description: 'Seeded attached description',
        sourceNote: 'Seeded attribution',
        accessPolicy: 'private',
        lifecycleStatus: 'active',
        agentNotes: 'Side view only.',
        agentNotesOrigin: 'generated',
      },
    });
    expect(seeded.status()).toBe(200);

    // The walkthrough matches dictation against the working Library, read from the latest baseline.
    expect((await request.post(`${coachOs}/api/library-baseline`, { headers: coachOsOrigin })).status()).toBe(200);
    const index = await (await request.get(`${coachOs}/api/library-exercise-index`)).json() as { version: string | null; exercises: Array<{ stableId: string; canonicalName: string; media: Array<{ mediaAssetStableId: string }> }> };
    expect(index.version).not.toBeNull();
    hingeStableId = index.exercises.find((exercise) => exercise.canonicalName === 'Hip Hinge')?.stableId ?? null;
    expect(hingeStableId).not.toBeNull();
    expect(index.exercises.find((exercise) => exercise.canonicalName === 'E2E Z Generated 47')?.media.map((item) => item.mediaAssetStableId)).toContain(attachedId);

    // Tall enough that the review images show the whole dialog, Exercise link panel included.
    await page.setViewportSize({ width: 1280, height: 1500 });
    await page.goto(`/media?q=${encodeURIComponent('Dictation')}&pageSize=48`);
    await expect(page.getByText('Live catalogue')).toBeVisible();
    const unattachedCard = page.getByRole('article', { name: 'Dictation Unattached Clip Media Asset' });
    const attachedCard = page.getByRole('article', { name: 'Dictation Attached Clip Media Asset' });
    await expect(unattachedCard).toBeVisible();
    await expect(attachedCard).toBeVisible();

    // Neither seeded clip has a media role, and the attached one's notes are generated,
    // so both are listed by the Metadata review chip, which "Select page" then ticks.
    const metadataChip = page.getByRole('button', { name: 'Metadata review', exact: true });
    await metadataChip.click();
    await expect(metadataChip).toHaveAttribute('aria-pressed', 'true');
    // A chip click browses the cached catalogue, which leaves every mutation control
    // (the walkthrough's included) disabled until the next live refresh.
    await page.getByRole('button', { name: 'Refresh catalogue' }).click();
    await expect(page.getByText('Live catalogue')).toBeVisible();
    await expect(metadataChip).toHaveAttribute('aria-pressed', 'true');
    await expect(unattachedCard).toBeVisible();
    await expect(attachedCard).toBeVisible();

    const trigger = page.getByRole('button', { name: /^Walk through \(\d+\)$/ });
    await expect(trigger).toHaveText('Walk through (0)');
    await expect(trigger).toBeDisabled();
    await page.getByRole('button', { name: 'Select page (2)' }).click();
    await expect(trigger).toHaveText('Walk through (2)');
    await page.getByRole('button', { name: 'Clear page' }).click();
    await expect(trigger).toHaveText('Walk through (0)');
    // One tick by hand, then the page button takes the rest: the first tick steps first.
    await unattachedCard.getByRole('checkbox', { name: 'Select Dictation Unattached Clip for the walkthrough' }).check();
    await page.getByRole('button', { name: 'Select page (1)' }).click();
    await expect(trigger).toHaveText('Walk through (2)');
    await expect(attachedCard.getByRole('checkbox', { name: 'Select Dictation Attached Clip for the walkthrough' })).toBeChecked();
    await trigger.click();
    // Mid-walkthrough the selection is frozen.
    await expect(page.getByRole('button', { name: 'Clear page' })).toBeDisabled();

    const dialog = page.getByRole('dialog', { name: 'Media walkthrough' });
    await expect(dialog.getByRole('heading', { name: 'Asset 1 of 2 · Dictation Unattached Clip' })).toBeVisible();
    // A short spoken video reads as instruction until the coach says otherwise.
    await expect(dialog.getByLabel('Media role')).toHaveValue('instruction');
    await dialog.getByLabel('Dictation', { exact: true }).fill('this is a short demo loop of the hip hinge');
    await expect(dialog.getByLabel('Media role')).toHaveValue('demonstration');
    await expect(dialog.getByLabel('Recorded with')).toHaveValue('coach');
    await expect(dialog.getByLabel('Agent notes (Markdown)')).toHaveValue(/\*\*Coach says:\*\* this is a short demo loop of the hip hinge/);
    await expect(dialog.getByText('generated', { exact: true })).toBeVisible();
    const link = dialog.getByRole('region', { name: 'Exercise link' });
    await expect(link).toContainText('matched');
    await expect(link).toContainText('Hip Hinge');
    await page.screenshot({ path: 'test-results/playwright/media-walkthrough-step.png' });

    // The Exercise link is never written by Apply; it is staged only on an explicit click.
    await link.getByRole('button', { name: 'Stage association' }).click();
    await expect(link.getByRole('status')).toContainText('Staged for Hip Hinge in the Library Change Set');
    const staged = await (await request.get(`${coachOs}/api/library-exercise?stableId=${encodeURIComponent(hingeStableId!)}`)).json() as { exercise: { media: Array<{ mediaAssetStableId: string | null; isPrimary: boolean }> } };
    expect(staged.exercise.media.map((item) => item.mediaAssetStableId)).toContain(unattachedId);

    await dialog.getByRole('button', { name: 'Apply & next' }).click();
    await expect(dialog.getByRole('heading', { name: 'Asset 2 of 2 · Dictation Attached Clip' })).toBeVisible();
    await expect(dialog.getByRole('region', { name: 'Exercise link' })).toContainText('linked');
    await expect(dialog.getByRole('region', { name: 'Exercise link' })).toContainText('E2E Z Generated 47');
    await dialog.getByRole('button', { name: 'Skip' }).click();

    const review = dialog.getByRole('region', { name: 'Walkthrough review list' });
    await expect(dialog.getByRole('heading', { name: 'Walkthrough review' })).toBeVisible();
    const skippedGroup = review.getByRole('region', { name: 'Skipped review group' });
    await expect(skippedGroup).toContainText('Dictation Attached Clip');
    await expect(review).toContainText('Dictation Unattached Clip');
    await page.screenshot({ path: 'test-results/playwright/media-walkthrough-review.png' });

    // Mark reviewed changes only the notes origin; every other field is echoed.
    await review.getByRole('button', { name: 'Mark notes reviewed for Dictation Attached Clip' }).click();
    await expect(review).not.toContainText('Dictation Attached Clip');
    await dialog.getByRole('button', { name: 'Done' }).click();
    await expect(dialog).not.toBeVisible();
    await expect(page.getByRole('button', { name: 'Select page (2)' })).toBeFocused();

    const catalogue = await (await request.get(`http://127.0.0.1:4321/api/admin/media/catalogue?q=${encodeURIComponent('Dictation')}`, { headers: serviceHeaders })).json() as { assets: Array<Record<string, unknown>> };
    expect(catalogue.assets.find((asset) => asset.stableId === attachedId)).toMatchObject({
      title: 'Dictation Attached Clip',
      description: 'Seeded attached description',
      sourceNote: 'Seeded attribution',
      agentNotes: 'Side view only.',
      agentNotesOrigin: 'reviewed',
    });
    const applied = catalogue.assets.find((asset) => asset.stableId === unattachedId);
    expect(applied).toMatchObject({
      title: 'Dictation Unattached Clip',
      description: 'Seeded unattached description',
      containsSpokenInstruction: true,
      mediaRole: 'demonstration',
      recordedWith: 'coach',
      agentNotesOrigin: 'generated',
    });
    expect(String(applied?.agentNotes)).toContain('**Coach says:** this is a short demo loop of the hip hinge');

    await unattachedCard.getByRole('button', { name: 'Manage information' }).click();
    const manage = page.getByRole('dialog', { name: 'Manage Dictation Unattached Clip' });
    await expect(manage.getByLabel('Media role')).toHaveValue('demonstration');
    await expect(manage).toContainText('Generated by an agent, not yet reviewed');
    await manage.getByRole('button', { name: 'Cancel' }).click();
  } finally {
    if (hingeStableId) await request.delete(`${coachOs}/api/library-changes`, { headers: coachOsOrigin, data: { stableId: hingeStableId, field: 'exerciseMedia' } });
    await request.post('http://127.0.0.1:4321/test/rename-exercise', { data: { id: hingeExerciseId, name: hingeExerciseOriginalName } });
    await request.post(`${coachOs}/api/library-baseline`, { headers: coachOsOrigin });
  }
});
