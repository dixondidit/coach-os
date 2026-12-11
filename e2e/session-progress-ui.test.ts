import assert from 'node:assert/strict';
import test from 'node:test';
import { formatDuration, nextSessionPollDelay, queuedJobMessage, sessionJobDetails, sessionPhaseLabels, workerMessage, type SessionProgressJob } from '../tools/coach-os/src/lib/sessionProgressUi';

const fixture: SessionProgressJob = {
  state: 'transcribing', progress: { completedChunks: 2, totalChunks: 5 },
  queuedAt: 1_000, startedAt: 2_000, finishedAt: null, processingMs: 92_000, attempts: 1,
};

test('describes every processing phase with coach-facing language', () => {
  assert.deepEqual(Object.keys(sessionPhaseLabels), ['queued', 'preparing', 'transcribing', 'drafting', 'completed', 'failed', 'conflict']);
  assert.equal(sessionPhaseLabels.drafting, 'Preparing recap');
  assert.equal(sessionPhaseLabels.completed, 'Ready for review');
});

test('shows chunk progress only while transcribing and reports server processing time snapshots', () => {
  assert.deepEqual(sessionJobDetails(fixture, 10_000), ['2 of 5 transcription chunks complete', 'Processing time 1m 32s']);
  assert.deepEqual(sessionJobDetails({ ...fixture, state: 'drafting' }, 10_000), ['Processing time 1m 32s']);
  assert.deepEqual(sessionJobDetails({ ...fixture, state: 'queued', queuedAt: 1_000, processingMs: 0, attempts: 2 }, 66_000), ['Queued for 1m 5s', 'Attempt 2']);
  assert.equal(formatDuration(3_660_000), '1h 1m');
});

test('worker messages are actionable without claiming the browser can start a process', () => {
  assert.equal(workerMessage({ status: 'healthy', lastSeenAt: 1 }), null);
  for (const status of ['missing', 'stale', 'stopping', 'stopped'] as const) {
    const message = workerMessage({ status, lastSeenAt: null });
    assert.ok(message);
    assert.doesNotMatch(message, /click|launching|we('ll| will) start/i);
    assert.match(message, /npm --prefix tools\/coach-os run sessions:dev/);
  }
  assert.match(workerMessage({ status: 'stale', lastSeenAt: 1 })!, /Progress may be paused; check the service before restarting/);
  assert.doesNotMatch(workerMessage({ status: 'stale', lastSeenAt: 1 })!, /wait safely/i);
});

test('queued guidance reflects known worker health and stays silent when status is unknown', () => {
  assert.equal(queuedJobMessage({ status: 'healthy', lastSeenAt: 1 }), 'Processor is online. This recording is queued for its turn.');
  assert.equal(queuedJobMessage({ status: 'stale', lastSeenAt: 1 }), 'Waiting for a running processor. See processor status above.');
  assert.equal(queuedJobMessage(null), null);
  assert.equal(queuedJobMessage({ status: 'healthy', lastSeenAt: 1 }, true), null);
});

test('poll cadence is fast for active work and backs off for settled or unavailable workers', () => {
  assert.equal(nextSessionPollDelay([{ state: 'transcribing' }], { status: 'healthy', lastSeenAt: 1 }), 3_000);
  assert.equal(nextSessionPollDelay([{ state: 'completed' }], { status: 'healthy', lastSeenAt: 1 }), 30_000);
  assert.equal(nextSessionPollDelay([], { status: 'stopped', lastSeenAt: 1 }), 10_000);
});
