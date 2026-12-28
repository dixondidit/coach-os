import assert from 'node:assert/strict';
import test from 'node:test';
import {
  joinErrorMessage,
  mirrorsSelf,
  nextVideoDevice,
  pipAspect,
} from '../src/components/dashboard/LiveSessionCall';
import {
  formatCountdown,
  LIVE_SHORTCUT_GROUPS,
  localTimer,
  receivedTimer,
  parseDuration,
  signalHotkey,
  signalTimer,
  stepCount,
  toggleTimer,
  type SignalHotkey,
} from '../src/lib/liveSignals';
import { liveSessionClientOptions } from '../src/lib/realtimeProtocol';

test('the self preview is tall in portrait and wide in landscape', () => {
  assert.equal(pipAspect(true), '3 / 4');
  assert.equal(pipAspect(false), '4 / 3');
});

test('typed times read as seconds or minutes and seconds, up to an hour', () => {
  assert.equal(parseDuration('45'), 45_000);
  assert.equal(parseDuration(' 1:30 '), 90_000);
  assert.equal(parseDuration('2:00'), 120_000);
  assert.equal(parseDuration('60:00'), 3_600_000);
  for (const junk of ['', '0', '0:00', 'abc', '1:5', '1:60', '-5', '1.5', '60:01', '3601']) assert.equal(parseDuration(junk), null, junk);
});

test('the countdown rounds up to the whole second and stops at 0:00', () => {
  assert.equal(formatCountdown(30_000), '0:30');
  assert.equal(formatCountdown(29_001), '0:30');
  assert.equal(formatCountdown(1), '0:01');
  assert.equal(formatCountdown(0), '0:00');
  assert.equal(formatCountdown(-500), '0:00');
  assert.equal(formatCountdown(3_599_000), '59:59');
});

test('the count stays between 0 and 999', () => {
  assert.equal(stepCount(0, -1), 0);
  assert.equal(stepCount(4, 1), 5);
  assert.equal(stepCount(999, 1), 999);
});

test('a timer travels as time left and runs on each device clock', () => {
  // Received at 10 000 on the client's clock with 30 s left.
  const running = localTimer({ state: 'running', remainingMs: 30_000, id: 7 }, 10_000);
  assert.deepEqual(running, { state: 'running', endsAt: 40_000, id: 7 });
  assert.deepEqual(signalTimer(running, null, 25_000), { state: 'running', remainingMs: 15_000, id: 7 });
  // Already ended, or ran out earlier: sent as ended with its id, so the client finishes its own copy once. Cleared: no timer.
  assert.deepEqual(signalTimer(running, null, 40_000), { state: 'ended', id: 7 });
  assert.deepEqual(signalTimer(null, 7, 40_000), { state: 'ended', id: 7 });
  assert.equal(signalTimer(null, null, 40_000), null);
  // Pause and resume are the same timer, so they keep its id.
  const paused = toggleTimer(running!, 25_000);
  assert.deepEqual(paused, { state: 'paused', remainingMs: 15_000, id: 7 });
  assert.deepEqual(signalTimer(paused, null, 99_000), { state: 'paused', remainingMs: 15_000, id: 7 });
  assert.deepEqual(toggleTimer(paused!, 50_000), { state: 'running', endsAt: 65_000, id: 7 });
  assert.equal(localTimer(null, 0), null);
  // A board with no timer means the coach stopped it. One that says the coach's timer ended leaves the client's running copy to finish, however far behind it runs.
  assert.equal(receivedTimer({ state: 'running', endsAt: 10_400, id: 7 }, null, 10_000), null);
  assert.deepEqual(receivedTimer({ state: 'running', endsAt: 15_000, id: 7 }, { state: 'ended', id: 7 }, 10_000), { state: 'running', endsAt: 15_000, id: 7 });
  // A different id ended: the client missed the replacement, so its older timer goes rather than chime late.
  assert.equal(receivedTimer({ state: 'running', endsAt: 90_000, id: 7 }, { state: 'ended', id: 8 }, 10_000), null);
  assert.equal(receivedTimer({ state: 'paused', remainingMs: 400, id: 7 }, { state: 'ended', id: 7 }, 10_000), null);
  assert.equal(receivedTimer(null, { state: 'ended', id: 7 }, 10_000), null);
  assert.deepEqual(receivedTimer({ state: 'running', endsAt: 10_400, id: 7 }, { state: 'paused', remainingMs: 400, id: 7 }, 10_000), { state: 'paused', remainingMs: 400, id: 7 });
});

test('hotkeys map to live session actions, and never with a modifier held', () => {
  assert.deepEqual(signalHotkey(' ', false), { kind: 'count', delta: 1 });
  assert.deepEqual(signalHotkey('Backspace', false), { kind: 'count', delta: -1 });
  assert.deepEqual(signalHotkey('0', false), { kind: 'reset' });
  assert.deepEqual(['1', '2', '3'].map((key) => signalHotkey(key, false)), [0, 1, 2].map((index) => ({ kind: 'preset', index })));
  assert.deepEqual(signalHotkey('T', false), { kind: 'timer' });
  assert.deepEqual(signalHotkey('g', false), { kind: 'grab' });
  assert.deepEqual(signalHotkey('S', false), { kind: 'search' });
  assert.deepEqual(signalHotkey('x', false), { kind: 'hide' });
  assert.deepEqual(signalHotkey('O', false), { kind: 'agenda' });
  assert.deepEqual(signalHotkey('ArrowRight', false), { kind: 'agendaStep', delta: 1 });
  assert.deepEqual(signalHotkey('ArrowLeft', false), { kind: 'agendaStep', delta: -1 });
  assert.deepEqual(signalHotkey('[', false), { kind: 'exerciseStep', delta: -1 });
  assert.deepEqual(signalHotkey(']', false), { kind: 'exerciseStep', delta: 1 });
  assert.equal(signalHotkey('[', true), null);
  assert.equal(signalHotkey(']', true), null);
  assert.equal(signalHotkey('ArrowUp', false), null);
  assert.equal(signalHotkey('ArrowRight', true), null);
  assert.equal(signalHotkey('4', false), null);
  assert.deepEqual(signalHotkey('q', false), { kind: 'quiet' });
  assert.deepEqual(signalHotkey('Q', false), { kind: 'quiet' });
  assert.equal(signalHotkey('q', true), null);
  assert.deepEqual(signalHotkey('m', false), { kind: 'mic' });
  assert.deepEqual(signalHotkey('M', false), { kind: 'mic' });
  assert.deepEqual(signalHotkey('c', false), { kind: 'camera' });
  assert.deepEqual(signalHotkey('C', false), { kind: 'camera' });
  assert.deepEqual(signalHotkey('e', false), { kind: 'expand' });
  assert.deepEqual(signalHotkey('E', false), { kind: 'expand' });
  assert.deepEqual(signalHotkey('f', false), { kind: 'fit' });
  assert.deepEqual(signalHotkey('F', false), { kind: 'fit' });
  assert.deepEqual(signalHotkey('n', false), { kind: 'note' });
  assert.deepEqual(signalHotkey('N', false), { kind: 'note' });
  assert.deepEqual(signalHotkey('h', false), { kind: 'end' });
  assert.deepEqual(signalHotkey('H', false), { kind: 'end' });
  assert.deepEqual(signalHotkey('?', false), { kind: 'help' });
  for (const key of ['m', 'M', 'c', 'C', 'e', 'E', 'f', 'F', 'n', 'N', 'h', 'H', '?']) {
    assert.equal(signalHotkey(key, true), null, `modified ${key}`);
  }
  assert.equal(signalHotkey(' ', true), null);
  assert.equal(signalHotkey('t', true), null);
  assert.equal(signalHotkey('s', true), null);
});

test('cheat sheet documents every SignalHotkey kind and matches signalHotkey', () => {
  const keyMap: Record<string, string> = {
    Space: ' ',
    '←': 'ArrowLeft',
    '→': 'ArrowRight',
  };
  const allKinds: SignalHotkey['kind'][] = [
    'count',
    'reset',
    'preset',
    'timer',
    'quiet',
    'mic',
    'camera',
    'expand',
    'fit',
    'note',
    'end',
    'help',
    'grab',
    'moment',
    'recordSet',
    'setDone',
    'search',
    'hide',
    'presentation',
    'agenda',
    'exerciseStep',
    'agendaStep',
  ];
  const entries = LIVE_SHORTCUT_GROUPS.flatMap((group) => group.shortcuts);
  const documentedKinds = new Set(entries.map((entry) => entry.kind).filter((kind): kind is SignalHotkey['kind'] => Boolean(kind)));
  assert.deepEqual([...documentedKinds].sort(), [...allKinds].sort());
  for (const entry of entries) {
    if (!entry.kind) {
      assert.deepEqual(entry.keys, ['Esc']);
      continue;
    }
    for (const label of entry.keys) {
      const mapped = signalHotkey(keyMap[label] ?? label, false);
      assert.equal(mapped?.kind, entry.kind, `${label} should map to ${entry.kind}`);
    }
  }
});

test('flipping cycles cameras and does nothing with one', () => {
  const [a, b, c] = ['a', 'b', 'c'].map((deviceId) => ({ deviceId }));
  assert.equal(nextVideoDevice([a, b, c], 'a'), b);
  assert.equal(nextVideoDevice([a, b, c], 'c'), a);
  assert.equal(nextVideoDevice([a, b, c], undefined), a);
  assert.equal(nextVideoDevice([a], 'a'), null);
});

test('only a front camera is mirrored', () => {
  assert.equal(mirrorsSelf('Front Camera'), true);
  assert.equal(mirrorsSelf('Back Dual Wide Camera'), false);
  assert.equal(mirrorsSelf(undefined), false);
});

test('join failures say what happened', () => {
  assert.match(joinErrorMessage(404), /ended/);
  assert.match(joinErrorMessage(503), /not available/);
  assert.match(joinErrorMessage(500), /Try again/);
});

test('liveSessionClientOptions disables simulcast without overriding preset media config and returns fresh objects', () => {
  const first = liveSessionClientOptions('tok-1');
  assert.deepEqual(first, {
    authToken: 'tok-1',
    defaults: { audio: true, video: true },
    overrides: { simulcastConfig: { disable: true } },
  });

  first.defaults.video = false;
  first.overrides.simulcastConfig.disable = false;
  const second = liveSessionClientOptions('tok-2');
  assert.equal(second.authToken, 'tok-2');
  assert.equal(second.defaults.video, true);
  assert.equal(second.overrides.simulcastConfig.disable, true);
});
