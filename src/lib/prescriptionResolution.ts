export type PrescriptionResolutionDecision =
  | { action: 'alias'; unresolvedName: string; targetStableId: string }
  | { action: 'historical-only'; unresolvedName: string }
  | { action: 'create-exercise'; unresolvedName: string; exerciseStableId: string; primaryDemo: string; tagStableIds: string[]; modalityStableIds: string[] };

export function normalizePrescriptionName(value: string) { return value.trim().toLocaleLowerCase(); }
export function unresolvedPrescriptionResolutionId(name: string) { return `prescription:${encodeURIComponent(normalizePrescriptionName(name))}`; }
