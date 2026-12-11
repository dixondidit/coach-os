import type { ReconciledMediaCommand } from './mediaCommandState';

export type CaptionBatchOutcome = {
  stableId: string;
  title: string;
  status: 'succeeded' | 'failed' | 'indeterminate';
  error?: string;
};

export type CaptionBatchWorkflowState = {
  reviewedStableIds: ReadonlySet<string>;
  confirmation: 'closed' | 'pending' | 'confirmed';
  busy: boolean;
  outcomes: CaptionBatchOutcome[] | null;
  error: string | null;
};

export type CaptionBatchWorkflowAction =
  | { type: 'toggle-review'; stableId: string; reviewed: boolean }
  | { type: 'open-confirmation' }
  | { type: 'set-confirmed'; confirmed: boolean }
  | { type: 'close-confirmation' }
  | { type: 'submission-started' }
  | { type: 'submission-failed'; error: string }
  | { type: 'submission-completed'; outcomes: CaptionBatchOutcome[] }
  | { type: 'command-reconciled'; stableId: string; reconciliation: ReconciledMediaCommand }
  | { type: 'reset-review' }
  | { type: 'prune-review'; eligibleStableIds: ReadonlySet<string> };

export function createCaptionBatchWorkflowState(): CaptionBatchWorkflowState {
  return {
    reviewedStableIds: new Set(),
    confirmation: 'closed',
    busy: false,
    outcomes: null,
    error: null,
  };
}

export function reduceCaptionBatchWorkflow(
  state: CaptionBatchWorkflowState,
  action: CaptionBatchWorkflowAction,
): CaptionBatchWorkflowState {
  switch (action.type) {
    case 'toggle-review': {
      const reviewedStableIds = new Set(state.reviewedStableIds);
      action.reviewed ? reviewedStableIds.add(action.stableId) : reviewedStableIds.delete(action.stableId);
      return { ...state, reviewedStableIds };
    }
    case 'open-confirmation':
      return { ...state, confirmation: 'pending', error: null };
    case 'set-confirmed':
      return state.confirmation === 'closed'
        ? state
        : { ...state, confirmation: action.confirmed ? 'confirmed' : 'pending' };
    case 'close-confirmation':
      return { ...state, confirmation: 'closed', error: null };
    case 'submission-started':
      return { ...state, busy: true, outcomes: null, error: null };
    case 'submission-failed':
      return { ...state, busy: false, error: action.error };
    case 'submission-completed':
      return {
        ...state,
        reviewedStableIds: new Set(action.outcomes.filter((outcome) => outcome.status === 'failed').map((outcome) => outcome.stableId)),
        confirmation: 'closed',
        busy: false,
        outcomes: action.outcomes,
        error: null,
      };
    case 'command-reconciled': {
      if (!state.outcomes?.some((outcome) => outcome.stableId === action.stableId && outcome.status === 'indeterminate')) return state;
      const reviewedStableIds = new Set(state.reviewedStableIds);
      action.reconciliation.outcome === 'failed'
        ? reviewedStableIds.add(action.stableId)
        : reviewedStableIds.delete(action.stableId);
      return {
        ...state,
        reviewedStableIds,
        outcomes: state.outcomes.map((outcome) => outcome.stableId === action.stableId && outcome.status === 'indeterminate'
          ? { ...outcome, status: action.reconciliation.outcome, error: undefined }
          : outcome),
      };
    }
    case 'reset-review':
      return { ...state, reviewedStableIds: new Set(), confirmation: 'closed', error: null };
    case 'prune-review': {
      const reviewedStableIds = new Set([...state.reviewedStableIds].filter((stableId) => action.eligibleStableIds.has(stableId)));
      if (sameValues(reviewedStableIds, state.reviewedStableIds)) return state;
      return {
        ...state,
        reviewedStableIds,
        confirmation: reviewedStableIds.size ? state.confirmation : 'closed',
        error: reviewedStableIds.size ? state.error : null,
      };
    }
  }
}

function sameValues(left: ReadonlySet<string>, right: ReadonlySet<string>) {
  return left.size === right.size && [...left].every((value) => right.has(value));
}
