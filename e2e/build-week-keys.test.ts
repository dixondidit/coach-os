// #351: Build's week is a YYYY-MM-DD Monday key with UTC day arithmetic, so the
// evening hours and the daylight-saving changes in Central time cannot shift it.
// The clock's zone is Chicago here whatever zone runs the test (CI runs in UTC).
process.env.TZ = 'America/Chicago';

import assert from 'node:assert/strict';
import test from 'node:test';
import { addDaysToKey, isWeekStartKey, localDateKey, savedWeekStart, weekIndexOf, weekStartOf, weekdayOf } from '../tools/coach-os/src/lib/dateKeys';

/** Build's default week for a client with no draft, at the instant `iso`. */
const defaultWeek = (iso: string) => weekStartOf(localDateKey(new Date(iso)));
const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

test('the test clock is Central time', () => {
  assert.equal(new Date('2026-11-11T02:00:00Z').getHours(), 20);
  assert.equal(new Date('2026-07-14T01:00:00Z').getHours(), 20);
});

test('at 20:00 Central the default week starts on the Monday of the local day', () => {
  // The audit's case: Tuesday 10 November 2026, 8 pm CST, already Wednesday in UTC.
  assert.equal(localDateKey(new Date('2026-11-11T02:00:00Z')), '2026-11-10');
  assert.equal(defaultWeek('2026-11-11T02:00:00Z'), '2026-11-09');
  // Monday evening, CST and CDT: the week is the Monday itself, not Tuesday.
  assert.equal(defaultWeek('2026-11-10T02:00:00Z'), '2026-11-09');
  assert.equal(defaultWeek('2026-07-14T01:00:00Z'), '2026-07-13');
  // Sunday late evening still belongs to the week that began six days earlier.
  assert.equal(defaultWeek('2026-11-16T05:59:00Z'), '2026-11-09');
  assert.equal(defaultWeek('2026-11-16T06:00:00Z'), '2026-11-16');
});

test('every hour of 2026 and 2027 gives a Monday default week holding the local day', () => {
  for (let ms = Date.UTC(2026, 0, 1); ms < Date.UTC(2028, 0, 1); ms += 3_600_000) {
    const now = new Date(ms);
    const week = weekStartOf(localDateKey(now));
    assert.ok(isWeekStartKey(week), `${now.toISOString()} gave ${week}`);
    assert.equal(addDaysToKey(week, (now.getDay() + 6) % 7), localDateKey(now), now.toISOString());
  }
});

test('stepping weeks across the March and November changes keeps Monday starts', () => {
  // US DST: 2026-03-08, 2026-11-01, 2027-03-14, 2027-11-07.
  let week = defaultWeek('2026-02-03T02:00:00Z'); // Monday 2 Feb 2026, 20:00 CST
  assert.equal(week, '2026-02-02');
  const seen: string[] = [];
  for (let i = 0; i < 100; i += 1) {
    week = addDaysToKey(week, 7);
    seen.push(week);
    assert.ok(isWeekStartKey(week), `step ${i} reached ${week}`);
  }
  for (const monday of ['2026-03-09', '2026-11-02', '2027-03-15', '2027-11-08']) assert.ok(seen.includes(monday), monday);
  for (let i = 0; i < 100; i += 1) week = addDaysToKey(week, -7);
  assert.equal(week, '2026-02-02');
});

test('the week of each day is consecutive dates, Monday to Sunday', () => {
  const days = Array.from({ length: 7 }, (_, i) => addDaysToKey('2027-03-08', i));
  assert.deepEqual(days, ['2027-03-08', '2027-03-09', '2027-03-10', '2027-03-11', '2027-03-12', '2027-03-13', '2027-03-14']);
  assert.deepEqual(days.map(weekIndexOf), [0, 1, 2, 3, 4, 5, 6]);
  assert.ok(days.every((day) => weekStartOf(day) === '2027-03-08'));
});

test('isWeekStartKey accepts only real Mondays', () => {
  assert.equal(isWeekStartKey('2026-11-09'), true);
  for (const value of ['2026-11-10', '2026-11-08', '2026-11-14', '2026-02-30', '2026-11-9', '', null, 20261109]) {
    assert.equal(isWeekStartKey(value), false, String(value));
  }
});

// What Build did before #351, verbatim in behavior: local wall-clock Mondays and
// local week steps, formatted in UTC, and a saved key parsed as UTC midnight.
const old = {
  getMonday(d: Date) {
    const date = new Date(d);
    const day = date.getDay();
    return new Date(date.setDate(date.getDate() - day + (day === 0 ? -6 : 1)));
  },
  addWeeks(date: Date, n: number) {
    const d = new Date(date);
    d.setDate(d.getDate() + n * 7);
    return d;
  },
  format: (d: Date) => d.toISOString().split('T')[0],
};

/** Every week start the old Build could save from these keys, after one more reopen and week steps. */
function oldSaves(keys: Iterable<string>) {
  const out = new Set<string>();
  for (const key of keys) for (let n = -8; n <= 8; n += 1) out.add(old.format(old.addWeeks(new Date(key), n)));
  return out;
}
const weekdaysOf = (keys: Iterable<string>) => [...new Set([...keys].map((key) => WEEKDAY[weekdayOf(key)]))].sort();

test('the old Build saved a week one day off: Tuesday in the evening, Sunday across March', () => {
  const defaults = new Set<string>();
  for (let ms = Date.UTC(2026, 0, 1); ms < Date.UTC(2028, 0, 1); ms += 3_600_000) {
    defaults.add(old.format(old.getMonday(new Date(ms))));
  }
  assert.deepEqual(weekdaysOf(defaults), ['Mon', 'Tue']);
  assert.ok(defaults.has('2026-11-10'), 'Tuesday 10 Nov from Monday 9 Nov after 18:00 CST');
  // A Monday draft reopened (parsed as UTC midnight) and stepped across March.
  const mondays = Array.from({ length: 104 }, (_, i) => addDaysToKey('2026-01-05', i * 7));
  assert.deepEqual(weekdaysOf(oldSaves(mondays)), ['Mon', 'Sun']);
  assert.equal(old.format(old.addWeeks(new Date('2027-03-08'), 1)), '2027-03-14');
});

test('reopening a shifted draft could drift it further, so any weekday is possible', () => {
  const saved = new Set<string>();
  for (let ms = Date.UTC(2026, 0, 1); ms < Date.UTC(2028, 0, 1); ms += 3_600_000) {
    saved.add(old.format(old.getMonday(new Date(ms))));
  }
  // A saved draft reopens as new Date(key) and is stepped again before the next
  // save; follow that, within these two years, until no new week start appears.
  const inRange = (key: string) => key >= '2026-01-01' && key < '2028-01-01';
  let frontier = [...saved];
  while (frontier.length) {
    const next: string[] = [];
    for (const key of frontier) {
      for (let n = -8; n <= 8; n += 1) {
        const stepped = old.format(old.addWeeks(new Date(key), n));
        if (inRange(stepped) && !saved.has(stepped)) { saved.add(stepped); next.push(stepped); }
      }
    }
    frontier = next;
  }
  assert.equal(weekdaysOf(saved).length, 7);
});

test('a shifted saved week opens on the Monday it stands for', () => {
  assert.equal(savedWeekStart('2026-11-09'), '2026-11-09'); // Monday
  assert.equal(savedWeekStart('2026-11-10'), '2026-11-09'); // Tuesday, from the evening bug
  assert.equal(savedWeekStart('2027-03-14'), '2027-03-15'); // Sunday, from DST
  assert.equal(savedWeekStart('2027-03-13'), '2027-03-15'); // Saturday, DST twice
});

test('a saved week starting on any weekday opens on the Monday week holding most of its days', () => {
  for (let i = 0; i < 7; i += 1) {
    const key = addDaysToKey('2026-11-09', i);
    const opened = Array.from({ length: 7 }, (_, d) => addDaysToKey(savedWeekStart(key), d));
    const legacy = Array.from({ length: 7 }, (_, d) => addDaysToKey(key, d));
    assert.ok(isWeekStartKey(savedWeekStart(key)), key);
    assert.ok(legacy.filter((day) => opened.includes(day)).length >= 4, key);
  }
});
