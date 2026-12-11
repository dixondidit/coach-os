import assert from 'node:assert/strict';
import test from 'node:test';
import { canLeaveClientWorkspace } from '../tools/coach-os/src/lib/clientWorkspaceNavigation';

test('clean client switching proceeds without asking for confirmation', () => {
  let confirmations = 0;
  const allowed = canLeaveClientWorkspace(false, () => {
    confirmations += 1;
    return false;
  });
  assert.equal(allowed, true);
  assert.equal(confirmations, 0);
});

test('dirty client switching preserves work when cancelled and proceeds when confirmed', () => {
  let confirmations = 0;
  assert.equal(canLeaveClientWorkspace(true, () => {
    confirmations += 1;
    return false;
  }), false);
  assert.equal(canLeaveClientWorkspace(true, () => {
    confirmations += 1;
    return true;
  }), true);
  assert.equal(confirmations, 2);
});
