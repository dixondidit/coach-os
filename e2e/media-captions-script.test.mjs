import assert from 'node:assert/strict';
import test from 'node:test';
import { captionCommandKey } from '../scripts/media-captions.mjs';

// A same-day retry of a track Cloudflare marked as error must reach Cloudflare,
// not replay the morning's succeeded request under the same key (#349, A45).
// A re-run of that retry with the same label must still replay.
test('an errored English track gets its own stable retry key, a missing one keeps the label key', () => {
  const errored = { stableId: 'media-asset:errored', captionTracks: [{ language: 'en', status: 'error' }] };
  const missing = { stableId: 'media-asset:missing', captionTracks: [] };

  assert.equal(captionCommandKey(missing, '2026-11-15'), 'media-captions:2026-11-15:media-asset:missing');
  assert.notEqual(captionCommandKey(errored, '2026-11-15'), captionCommandKey(missing, '2026-11-15').replace('missing', 'errored'));
  assert.equal(captionCommandKey(errored, '2026-11-15'), captionCommandKey(errored, '2026-11-15'));
  assert.notEqual(captionCommandKey(errored, '2026-11-15'), captionCommandKey(errored, '2026-11-15-b'));
});
