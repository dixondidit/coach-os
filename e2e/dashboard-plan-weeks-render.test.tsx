import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToString } from 'react-dom/server';
import './support/css-modules';
import type { ProgramDay } from '../src/lib/programGroups';

const { default: WeeklyManager } = await import('../src/components/dashboard/WeeklyManager');

// `/dashboard` server-renders the island with only part of the plan (issue #503).
test('the workout view server-renders with a partial plan before it knows the date', () => {
  const plan: ProgramDay[] = [{ date: '2026-12-02', title: 'Lower A', nodes: [] }];
  const html = renderToString(<WeeklyManager clientName="Client" plan={plan} loaded={[{ from: '2026-11-22', to: '2026-12-12' }]} checks={{}} loggedSets={[]} />);
  assert.match(html, /Loading your workout/);
});
