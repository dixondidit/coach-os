import type { TriageItem, TriageState } from './followUpTriage';

/** `open` and `snoozed` count against the cap; `byHand` is how many open or snoozed ones do not. */
export type TriageSummary = { open: number; snoozed: number; weekly: number; byHand: number; cap: number; room: number };

export function summarizeItems(items: Pick<TriageItem, 'state' | 'byHand'>[], cap: number): TriageSummary {
  const count = (state: TriageState, byHand = false) => items.filter((item) => item.state === state && Boolean(item.byHand) === byHand).length;
  const open = count('open');
  const snoozed = count('snoozed');
  return { open, snoozed, weekly: count('weekly') + count('weekly', true), byHand: count('open', true) + count('snoozed', true), cap, room: Math.max(0, cap - open - snoozed) };
}
