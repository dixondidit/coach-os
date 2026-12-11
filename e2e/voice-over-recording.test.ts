import assert from 'node:assert/strict';
import test from 'node:test';
import { COACH_VIDEO_LIMITS, videoProblem } from '../src/lib/clientVideoLimits';
import { RECORDING_MAX_SECONDS, pickRecordingType, recordingBitrate, recordingClock, recordingFileName, recordingSize } from '../src/lib/voiceOverRecording';

// Issue #291: the rules behind a voice-over markup video that need no browser.

test('the recording type is the first the browser can write: MP4 where H.264 exists, WebM otherwise, none when neither', () => {
  const safari = new Set(['video/mp4', 'video/mp4;codecs=avc1,mp4a.40.2']);
  assert.deepEqual(pickRecordingType(type => safari.has(type)), { mimeType: 'video/mp4;codecs=avc1,mp4a.40.2', extension: 'mp4' });
  const linuxChromium = new Set(['video/webm', 'video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9,opus']);
  assert.deepEqual(pickRecordingType(type => linuxChromium.has(type)), { mimeType: 'video/webm;codecs=vp9,opus', extension: 'webm' });
  assert.deepEqual(pickRecordingType(type => type === 'video/webm'), { mimeType: 'video/webm', extension: 'webm' });
  assert.equal(pickRecordingType(() => false), null);
});

test('a recording at its longest is still a coach reply video the Worker accepts', () => {
  assert.ok(RECORDING_MAX_SECONDS < COACH_VIDEO_LIMITS.maxDurationSeconds);
  assert.ok(RECORDING_MAX_SECONDS > COACH_VIDEO_LIMITS.maxDurationSeconds - 1);
  const largest = recordingBitrate({ width: 1920, height: 1080 }) / 8 * RECORDING_MAX_SECONDS + 128_000 / 8 * RECORDING_MAX_SECONDS;
  assert.equal(videoProblem({ sizeBytes: Math.ceil(largest), durationSeconds: RECORDING_MAX_SECONDS }, COACH_VIDEO_LIMITS), null);
});

test('the canvas keeps the video size up to 1080p, scales larger footage down, and stays in even pixels', () => {
  assert.deepEqual(recordingSize({ width: 320, height: 240 }), { width: 320, height: 240 });
  assert.deepEqual(recordingSize({ width: 1080, height: 1920 }), { width: 1080, height: 1920 });
  assert.deepEqual(recordingSize({ width: 2160, height: 3840 }), { width: 1080, height: 1920 });
  assert.deepEqual(recordingSize({ width: 3840, height: 2160 }), { width: 1920, height: 1080 });
  assert.deepEqual(recordingSize({ width: 641, height: 359 }), { width: 642, height: 360 });
  assert.deepEqual(recordingSize({ width: 0, height: 0 }), { width: 2, height: 2 });
});

test('the bitrate follows the picture size between 2.5 and 8 Mbps', () => {
  assert.equal(recordingBitrate({ width: 320, height: 240 }), 2_500_000);
  assert.equal(recordingBitrate({ width: 1280, height: 720 }), 2_764_800);
  assert.equal(recordingBitrate({ width: 1080, height: 1920 }), 6_220_800);
  assert.equal(recordingBitrate({ width: 4000, height: 4000 }), 8_000_000);
});

test('the file name carries the local date and time and the container', () => {
  assert.equal(recordingFileName(new Date(2026, 10, 9, 7, 5, 3), 'webm'), 'voice-over-2026-11-09-070503.webm');
  assert.equal(recordingFileName(new Date(2026, 0, 31, 23, 59, 59), 'mp4'), 'voice-over-2026-01-31-235959.mp4');
});

test('the clock shows whole minutes and seconds', () => {
  assert.equal(recordingClock(0), '0:00');
  assert.equal(recordingClock(9.99), '0:09');
  assert.equal(recordingClock(65.2), '1:05');
  assert.equal(recordingClock(RECORDING_MAX_SECONDS), '4:59');
  assert.equal(recordingClock(Number.NaN), '0:00');
  assert.equal(recordingClock(-3), '0:00');
});
