import { deserializeVocabularyDecision } from '../../../../src/lib/libraryVocabularyModel';
import type { LibraryChangeOperation } from './libraryChange';

export type PublicationBatchOperation = Pick<LibraryChangeOperation, 'stableId' | 'field' | 'baselineVersion'> & { baselineValue: string | null; proposedValue: string | null };

export const publicationOperationKey = (operation: Pick<PublicationBatchOperation, 'stableId' | 'field'>) => `${operation.stableId}:${operation.field}`;

export function publicationDependencyClosure<T extends PublicationBatchOperation>(all: T[], selected: T[]) {
  const byKey = new Map(all.map((operation) => [publicationOperationKey(operation), operation]));
  const included = new Map(selected.map((operation) => [publicationOperationKey(operation), operation]));
  const automaticallyIncluded = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const operation of included.values()) {
      for (const dependency of dependenciesFor(operation, all)) {
        const key = publicationOperationKey(dependency);
        if (included.has(key)) continue;
        included.set(key, byKey.get(key)!);
        automaticallyIncluded.add(key);
        changed = true;
      }
    }
  }
  return { operations: [...included.values()].sort((left, right) => dependencyPriority(left) - dependencyPriority(right)), automaticallyIncluded };
}

function dependencyPriority(operation: PublicationBatchOperation) {
  return operation.field === 'vocabulary' && createdTermId(operation) ? 0 : 1;
}

function dependenciesFor<T extends PublicationBatchOperation>(operation: T, all: T[]) {
  const requiredTermIds = referencedTermIds(operation);
  const dependencies = all.filter((candidate) => candidate.field === 'vocabulary' && requiredTermIds.has(createdTermId(candidate)));
  if (operation.field === 'exerciseMerge') {
    const decision = JSON.parse(operation.proposedValue!) as { survivorStableId: string; losingStableId: string };
    dependencies.push(...all.filter((candidate) => candidate.field !== 'exerciseMerge' && (candidate.stableId === decision.survivorStableId || candidate.stableId === decision.losingStableId)));
  }
  if (operation.field === 'lifecycle' && operation.proposedValue === 'true') {
    dependencies.push(...all.filter((candidate) => candidate.stableId === operation.stableId && candidate.field !== 'lifecycle'));
  }
  if (operation.field === 'prescriptionResolution') {
    const decision = JSON.parse(operation.proposedValue!) as { action: string; targetStableId?: string };
    if (decision.action === 'alias' && decision.targetStableId) dependencies.push(...all.filter((candidate) => candidate.field === 'newExercise' && candidate.stableId === decision.targetStableId));
  }
  return dependencies;
}

function referencedTermIds(operation: PublicationBatchOperation) {
  if (operation.field === 'tags' || operation.field === 'modalities') return new Set(JSON.parse(operation.proposedValue!) as string[]);
  if (operation.field === 'newExercise') {
    const exercise = JSON.parse(operation.proposedValue!) as { tagStableIds: string[]; modalityStableIds: string[] };
    return new Set([...exercise.tagStableIds, ...exercise.modalityStableIds]);
  }
  if (operation.field === 'prescriptionResolution') {
    const decision = JSON.parse(operation.proposedValue!) as { action: string; tagStableIds?: string[]; modalityStableIds?: string[] };
    return new Set(decision.action === 'create-exercise' ? [...(decision.tagStableIds || []), ...(decision.modalityStableIds || [])] : []);
  }
  return new Set<string>();
}

function createdTermId(operation: PublicationBatchOperation) {
  if (operation.field !== 'vocabulary') return '';
  const decision = deserializeVocabularyDecision(operation.proposedValue!);
  return decision.action === 'create' ? decision.term.stableId : '';
}
