import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createCaptionBatchWorkflowState,
  reduceCaptionBatchWorkflow,
  type CaptionBatchWorkflowAction,
} from '../tools/coach-os/src/lib/mediaCaptionBatchState';

function transition(actions: CaptionBatchWorkflowAction[]) {
  return actions.reduce(reduceCaptionBatchWorkflow, createCaptionBatchWorkflowState());
}

test('Caption Track batch confirmation is fresh for every attempt and stale selections are pruned', () => {
  const state = transition([
    { type: 'toggle-review', stableId: 'media-asset:one', reviewed: true },
    { type: 'toggle-review', stableId: 'media-asset:stale', reviewed: true },
    { type: 'open-confirmation' },
    { type: 'set-confirmed', confirmed: true },
    { type: 'close-confirmation' },
    { type: 'open-confirmation' },
    { type: 'prune-review', eligibleStableIds: new Set(['media-asset:one']) },
  ]);

  assert.deepEqual([...state.reviewedStableIds], ['media-asset:one']);
  assert.equal(state.confirmation, 'pending');
});

test('Caption Track batch completion retains only definitive failures for a fresh retry', () => {
  const state = transition([
    { type: 'toggle-review', stableId: 'media-asset:success', reviewed: true },
    { type: 'toggle-review', stableId: 'media-asset:failed', reviewed: true },
    { type: 'open-confirmation' },
    { type: 'set-confirmed', confirmed: true },
    { type: 'submission-started' },
    { type: 'submission-completed', outcomes: [
      { stableId: 'media-asset:success', title: 'Success', status: 'succeeded' },
      { stableId: 'media-asset:failed', title: 'Failed', status: 'failed', error: 'Provider rejected the request' },
      { stableId: 'media-asset:uncertain', title: 'Uncertain', status: 'indeterminate' },
    ] },
  ]);

  assert.deepEqual([...state.reviewedStableIds], ['media-asset:failed']);
  assert.equal(state.confirmation, 'closed');
  assert.equal(state.busy, false);
  assert.equal(state.outcomes?.length, 3);
});

test('Caption Track reconciliation resolves the visible outcome and selects a definitive failure for retry', () => {
  const state = transition([
    { type: 'submission-completed', outcomes: [
      { stableId: 'media-asset:uncertain', title: 'Uncertain', status: 'indeterminate', error: 'Provider outcome unknown' },
    ] },
    { type: 'command-reconciled', stableId: 'media-asset:uncertain', reconciliation: { commandKey: 'command:caption', outcome: 'failed' } },
  ]);

  assert.deepEqual(state.outcomes, [{ stableId: 'media-asset:uncertain', title: 'Uncertain', status: 'failed', error: undefined }]);
  assert.deepEqual([...state.reviewedStableIds], ['media-asset:uncertain']);
});
