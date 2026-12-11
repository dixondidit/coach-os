import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import MessageVideo, { type MessageVideoView } from '../src/components/dashboard/MessageVideo';

// Issue #288: Coach OS offers Download on a ready video, and on an expired one
// it still holds in its archive; the client never sees it.

const ready: MessageVideoView = { status: 'ready', duration_seconds: 34, aspect: 9 / 16, expires_at: 1, abandoned: false, archived_at: null };
const download = { name: 'bob-2026-10-28-goblet-squat', ensure: async () => '/api/client-communication/videos/m/archive' };
const render = (video: MessageVideoView, coach: boolean, withDownload = true) => renderToStaticMarkup(createElement(MessageVideo, {
  video, coach, sender: 'client', loadPlayback: async () => '', archiveUrl: coach ? '/api/client-communication/videos/m/archive?email=bob%40example.test' : null, download: withDownload ? download : null,
}));

test('Coach OS shows Download beside Play on a ready video', () => {
  const markup = render(ready, true);
  assert.match(markup, /▶ Play video · 0:34/);
  assert.match(markup, /<button type="button" class="comm-video-download">Download video<\/button>/);
});

test('an expired video Coach OS archived still plays and downloads from the archive copy', () => {
  const markup = render({ ...ready, status: 'expired', archived_at: 1 }, true);
  assert.match(markup, /<video controls[^>]*src="\/api\/client-communication\/videos\/m\/archive\?email=bob%40example\.test"/);
  assert.match(markup, /Download video/);
  assert.doesNotMatch(render({ ...ready, status: 'expired', archived_at: null }, true), /Download video/);
});

test('the client side and a Coach OS view without a download never offer it', () => {
  assert.doesNotMatch(render(ready, false), /Download video/);
  assert.doesNotMatch(render(ready, true, false), /Download video/);
  assert.doesNotMatch(render({ ...ready, status: 'processing' }, true), /Download video/);
});
