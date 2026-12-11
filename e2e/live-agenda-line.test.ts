import assert from 'node:assert/strict';
import test from 'node:test';
import {
  addAgendaLine,
  AGENDA_LINE_MAX_LENGTH,
  agendaShown,
  dropAgendaLine,
  lateSeedAgendaLine,
  seedAgendaLine,
  selectAgendaLine,
  stepAgendaLine,
  todaysNames,
  type AgendaLine,
} from '../src/lib/liveAgendaLine';
import { agendaLineMessage, callPayload, parseCallMessage, type CallMessage } from '../src/lib/realtimeProtocol';
import { exerciseNames, type LedgerNode } from '../tools/coach-os/src/lib/dayLedger';

/** The agenda line (#611): the pane's list rules and the now-and-next message. Exercise names are made up. */

const now = new Date('2026-12-08T12:00:00Z');
const overTheWire = (message: CallMessage) => JSON.parse(JSON.stringify({ type: message.type, payload: callPayload(message), timestamp: 1 }));
const list = (items: string[], index = 0, on = false): AgendaLine => ({ items, index, on });

test('a call starts from the day in plan order, off, on the first line; no workout starts empty', () => {
  const exercise = (name: string): LedgerNode => ({ kind: 'exercise', key: name, name, prescribed: '', cue: '', markers: [], rest: '', sets: [], did: '', recorded: 'none', direction: {}, demo: null });
  const nodes: LedgerNode[] = [
    exercise('Wall march'),
    { kind: 'group', key: 'g', title: 'A', label: 'Superset', rest: '', notes: '', markers: [], children: [exercise('Box step'), exercise('Band pull')] },
    exercise('Band pull'),
    exercise('Wall march'),
  ];
  assert.deepEqual(exerciseNames(nodes), ['Wall march', 'Box step', 'Band pull', 'Wall march']);
  assert.deepEqual(seedAgendaLine(['  Wall   march ', '', 'Box step']), list(['Wall march', 'Box step']));
  assert.deepEqual(seedAgendaLine([]), list([]));
  assert.deepEqual(agendaShown(seedAgendaLine([])), { on: false, now: '', next: '' });
});

test('stepping stops at the first and last line, and the last has no next', () => {
  const agenda = list(['Wall march', 'Box step', 'Band pull']);
  assert.equal(stepAgendaLine(agenda, -1), agenda);
  const second = stepAgendaLine(agenda, 1);
  assert.deepEqual(agendaShown(second), { on: false, now: 'Box step', next: 'Band pull' });
  const last = stepAgendaLine(second, 1);
  assert.equal(stepAgendaLine(last, 1), last);
  assert.deepEqual(agendaShown(last), { on: false, now: 'Band pull', next: '' });
  assert.equal(stepAgendaLine(list([]), 1).index, 0);
  assert.equal(selectAgendaLine(agenda, 2).index, 2);
  assert.equal(selectAgendaLine(agenda, 3), agenda);
});

test('a typed line goes in after the current one; into an empty list it is current', () => {
  assert.deepEqual(addAgendaLine(list(['Wall march', 'Box step'], 0), ' Water   break '), list(['Wall march', 'Water break', 'Box step'], 0));
  assert.deepEqual(addAgendaLine(list(['Wall march'], 0), 'Cool down'), list(['Wall march', 'Cool down'], 0));
  assert.deepEqual(addAgendaLine(list([], 0, true), 'Talk'), list(['Talk'], 0, true));
  const agenda = list(['Wall march']);
  assert.equal(addAgendaLine(agenda, '   '), agenda);
  assert.equal(addAgendaLine(list([]), 'x'.repeat(200)).items[0].length, AGENDA_LINE_MAX_LENGTH);
});

test('dropping a line keeps a sensible current line', () => {
  const agenda = list(['A', 'B', 'C', 'D'], 1);
  // Before the current one: the same line stays current.
  assert.deepEqual(dropAgendaLine(agenda, 0), list(['B', 'C', 'D'], 0));
  // After it: nothing moves.
  assert.deepEqual(dropAgendaLine(agenda, 3), list(['A', 'B', 'C'], 1));
  // The current one: the line that takes its place.
  assert.deepEqual(dropAgendaLine(agenda, 1), list(['A', 'C', 'D'], 1));
  // The current one at the end: the one before it.
  assert.deepEqual(dropAgendaLine(list(['A', 'B'], 1), 1), list(['A'], 0));
  assert.deepEqual(dropAgendaLine(list(['A'], 0), 0), list([], 0));
  assert.equal(dropAgendaLine(agenda, 9), agenda);
});

test('the message carries only the on flag and the now and next lines, flat', () => {
  const message = agendaLineMessage(agendaShown(list(['Wall march', 'Box step', 'Secret third'], 0, true)), now);
  const payload = callPayload(message);
  assert.deepEqual(payload, { on: true, now: 'Wall march', next: 'Box step', sentAt: now.toISOString() });
  assert.ok(!JSON.stringify(payload).includes('Secret third'), 'the rest of the list stays in Coach OS');
  assert.deepEqual(parseCallMessage(overTheWire(message)), message);
  assert.equal(agendaLineMessage({ on: true, now: 'y'.repeat(300), next: '' }).payload.now.length, AGENDA_LINE_MAX_LENGTH);
});

test('a received agenda line is clamped, and anything malformed reads as off', () => {
  const received = (payload: unknown) => {
    const message = parseCallMessage({ type: 'agenda-line', payload });
    return message?.type === 'agenda-line' ? message.payload : null;
  };
  const off = { on: false, now: '', next: '', sentAt: '' };
  assert.deepEqual(received({ on: true, now: `  Wall\n${'z'.repeat(5000)}`, next: 'Box step', sentAt: 'now' })?.now.length, AGENDA_LINE_MAX_LENGTH);
  for (const bad of [null, 'on', {}, { on: 'true', now: 'A', next: '', sentAt: 'now' }, { on: true, now: 3, next: '', sentAt: 'now' }, { on: true, now: 'A', next: null, sentAt: 'now' }, { on: true, now: 'A', next: '' }]) {
    assert.deepEqual(received(bad), off, JSON.stringify(bad));
  }
});

test('the seed is read by day, so a Cockpit left open overnight seeds the new day, and a day not loaded seeds nothing', () => {
  const seed = { '2026-12-08': ['Wall march'], '2026-12-09': ['Box step'] };
  assert.deepEqual(todaysNames(seed, '2026-12-08'), ['Wall march']);
  assert.deepEqual(todaysNames(seed, '2026-12-09'), ['Box step']);
  assert.deepEqual(todaysNames(seed, '2026-12-14'), []);
  assert.deepEqual(todaysNames({}, '2026-12-08'), []);
});

test('a workout that loads after the call joined fills only an empty list, keeping on', () => {
  assert.deepEqual(lateSeedAgendaLine(list([], 0, true), ['Wall march', 'Box step']), list(['Wall march', 'Box step'], 0, true));
  const started = list(['Talk'], 0, true);
  assert.equal(lateSeedAgendaLine(started, ['Wall march']), started);
  const empty = list([]);
  assert.equal(lateSeedAgendaLine(empty, []), empty);
});
