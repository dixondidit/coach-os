import test from 'node:test';
import assert from 'node:assert/strict';
import { ACTIVE_WINDOW_MS, dashboardPageName, describeLastVisit, groupVisitsByDate, latestVisitSeconds, relativeTime } from '../tools/coach-os/src/lib/dashboardVisits.ts';

const now = Date.parse('2026-11-09T18:00:00Z');
const secondsAgo = (ms: number) => (now - ms) / 1000;
const MIN = 60_000;

test('a live visit inside the last 10 minutes reads Active now, and lapses at the 10-minute mark', () => {
  assert.equal(ACTIVE_WINDOW_MS, 10 * MIN);
  assert.equal(describeLastVisit(secondsAgo(0), now, 'live').label, 'Active now');
  assert.equal(describeLastVisit(secondsAgo(9 * MIN + 59_000), now, 'live').label, 'Active now');
  assert.deepEqual(describeLastVisit(secondsAgo(10 * MIN), now, 'live'), { kind: 'visited', label: 'Visited 10m ago', at: now - 10 * MIN });
});

test('the mirror never claims the client is here, however recent its last visit', () => {
  const recent = describeLastVisit(secondsAgo(2 * MIN), now, 'last-sync');
  assert.equal(recent.kind, 'visited');
  assert.equal(recent.label, 'Visited 2m ago');
});

test('no recorded visit reads No visits yet', () => {
  assert.deepEqual(describeLastVisit(null, now, 'live'), { kind: 'none', label: 'No visits yet' });
  assert.deepEqual(describeLastVisit(null, now, 'last-sync'), { kind: 'none', label: 'No visits yet' });
});

test('relative time steps from minutes to hours, days, weeks, then the date', () => {
  const at = (ms: number) => relativeTime(now - ms, now, 'UTC');
  assert.equal(at(30_000), 'just now');
  assert.equal(at(-5 * MIN), 'just now', 'a visit stamped ahead of this clock is not in the future');
  assert.equal(at(59 * MIN), '59m ago');
  assert.equal(at(2 * 60 * MIN), '2h ago');
  assert.equal(at(23 * 60 * MIN + 59 * MIN), '23h ago');
  assert.equal(at(24 * 60 * MIN), '1d ago');
  assert.equal(at(6 * 24 * 60 * MIN), '6d ago');
  assert.equal(at(7 * 24 * 60 * MIN), '1w ago');
  assert.equal(at(34 * 24 * 60 * MIN), '4w ago');
  assert.equal(at(35 * 24 * 60 * MIN), 'on Oct 5');
  assert.equal(relativeTime(Date.parse('2025-12-20T12:00:00Z'), now, 'UTC'), 'on Dec 20, 2025');
});

test('visits group by calendar day, newest first, with each page named', () => {
  const visits = [
    { id: 1, path: '/dashboard', createdAt: Date.parse('2026-11-08T09:00:00Z') / 1000 },
    { id: 3, path: '/dashboard/library', createdAt: Date.parse('2026-11-09T17:55:00Z') / 1000 },
    { id: 2, path: '/dashboard/plan', createdAt: Date.parse('2026-11-09T08:00:00Z') / 1000 },
  ];
  const days = groupVisitsByDate(visits, 'UTC');
  assert.deepEqual(days.map(day => [day.label, day.visits.map(visit => [visit.page, visit.time])]), [
    ['Mon, Nov 9, 2026', [['Library', '5:55 PM'], ['Training Plan', '8:00 AM']]],
    ['Sun, Nov 8, 2026', [['Dashboard', '9:00 AM']]],
  ]);
  assert.equal(latestVisitSeconds(visits), visits[1].createdAt);
  assert.equal(latestVisitSeconds([]), null);
});

test('unknown dashboard paths read as sentence-case page names', () => {
  assert.equal(dashboardPageName('/dashboard/guides/pails-rails'), 'Guides/pails rails');
  assert.equal(dashboardPageName('/dashboard/messages'), 'Messages');
  assert.equal(dashboardPageName('/dashboard/'), 'Dashboard');
});
