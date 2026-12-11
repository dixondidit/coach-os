import assert from 'node:assert/strict';
import test from 'node:test';
import { judge } from '../scripts/audit-production.mjs';

const advisory = (name, id, severity) => ({ name, severity, title: `${name} bug`, url: `https://github.com/advisories/${id}` });

// picomatch carries the advisory; astro is only "high" because it depends on picomatch.
const report = {
  vulnerabilities: {
    picomatch: { via: [advisory('picomatch', 'GHSA-pico', 'high')] },
    astro: { via: ['picomatch', advisory('astro', 'GHSA-astro', 'moderate')] },
  },
};
const exception = { id: 'GHSA-pico', reason: 'needs attacker globs', recheckBy: '2026-12-18' };

test('a dependency chain collapses into its one high advisory, and moderate ones are not gated', () => {
  const { failing } = judge(report, [], '2026-11-18');
  assert.deepEqual(failing.map((entry) => entry.id), ['GHSA-pico']);
});

test('a current exception excuses its advisory', () => {
  const { failing, excused } = judge(report, [exception], '2026-11-18');
  assert.deepEqual(failing, []);
  assert.deepEqual(excused.map((entry) => entry.id), ['GHSA-pico']);
});

test('an exception past its recheck date fails the gate again', () => {
  const { failing } = judge(report, [exception], '2026-12-19');
  assert.equal(failing[0].expired, '2026-12-18');
});

test('an exception nothing matches is reported as unused', () => {
  const { unused } = judge({ vulnerabilities: {} }, [exception], '2026-11-18');
  assert.deepEqual(unused.map((entry) => entry.id), ['GHSA-pico']);
});
