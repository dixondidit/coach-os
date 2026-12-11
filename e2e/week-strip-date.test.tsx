import assert from 'node:assert/strict';
import test from 'node:test';
import './support/css-modules';
import { formatWeekMonthRange, parseDateKey, withDateParam } from '../src/utils/date';

const { formatSessionSubtitle } = await import('../src/components/dashboard/WeeklyManager');

test('formatWeekMonthRange formats same-month, spanning-month, and spanning-year weeks', () => {
  assert.equal(
    formatWeekMonthRange(new Date(2026, 10, 1), new Date(2026, 10, 7)),
    'November 2026',
  );
  assert.equal(
    formatWeekMonthRange(new Date(2026, 10, 29), new Date(2026, 11, 5)),
    'Nov – Dec 2026',
  );
  assert.equal(
    formatWeekMonthRange(new Date(2026, 11, 27), new Date(2027, 0, 2)),
    'Dec 2026 – Jan 2027',
  );
});

test('parseDateKey accepts strict real YYYY-MM-DD dates and rejects invalid ones', () => {
  const valid = parseDateKey('2026-11-30');
  assert.ok(valid);
  assert.equal(valid.getFullYear(), 2026);
  assert.equal(valid.getMonth(), 10);
  assert.equal(valid.getDate(), 30);

  const leap = parseDateKey('2024-02-29');
  assert.ok(leap);
  assert.equal(leap.getFullYear(), 2024);
  assert.equal(leap.getMonth(), 1);
  assert.equal(leap.getDate(), 29);

  for (const invalid of [null, undefined, '', '2026-1-5', 'not-a-date', '2026-11-30T00:00:00Z', '2026-02-29', '2026-02-30', '2026-04-31', '2026-13-01', '2026-00-10']) {
    assert.equal(parseDateKey(invalid), null, `expected null for ${String(invalid)}`);
  }
});

test('withDateParam updates ?date= while preserving ?impersonate= and hash', () => {
  assert.equal(
    withDateParam('https://coaching.example/dashboard', '2026-12-01'),
    '/dashboard?date=2026-12-01',
  );
  assert.equal(
    withDateParam('http://127.0.0.1:4323/dashboard?impersonate=client%40example.com', '2026-12-01'),
    '/dashboard?impersonate=client%40example.com&date=2026-12-01',
  );
  assert.equal(
    withDateParam('http://127.0.0.1:4323/dashboard?impersonate=client%40example.com&date=2026-11-30#step', '2026-12-02'),
    '/dashboard?impersonate=client%40example.com&date=2026-12-02#step',
  );
});

test('formatSessionSubtitle shows quiet counts before start and section progress once started', () => {
  assert.equal(formatSessionSubtitle(3, 0, 9, false), '3 sections · 9 exercises');
  assert.equal(formatSessionSubtitle(1, 0, 2, false), '1 section · 2 exercises');
  assert.equal(formatSessionSubtitle(3, 0, 9, true), '0 of 3 sections done · 9 exercises');
  assert.equal(formatSessionSubtitle(3, 1, 9, true), '1 of 3 sections done · 9 exercises');
  assert.equal(formatSessionSubtitle(3, 2, 9, true), '2 of 3 sections done · 9 exercises');
  assert.equal(formatSessionSubtitle(3, 3, 9, true), 'All 3 sections done · 9 exercises');
  assert.equal(formatSessionSubtitle(1, 0, 2, true), '0 of 1 section done · 2 exercises');
  assert.equal(formatSessionSubtitle(1, 1, 2, true), '1 section done · 2 exercises');
  assert.equal(formatSessionSubtitle(0, 0, 0, false), '0 sections · 0 exercises');
});
