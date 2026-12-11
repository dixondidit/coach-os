export type GovernedTerm = { stableId: string; type: 'tag' | 'modality'; name: string; governanceStatus: 'provisional' | 'canonical' | 'archived' | 'merged' };
export type VocabularyDecision =
  | { action: 'create'; term: GovernedTerm }
  | { action: 'keep'; term: GovernedTerm }
  | { action: 'rename'; term: GovernedTerm; name: string }
  | { action: 'merge'; term: GovernedTerm; targetStableId: string }
  | { action: 'reclassify'; term: GovernedTerm; targetType: GovernedTerm['type'] }
  | { action: 'archive'; term: GovernedTerm };
export type TermAssignments = { tagIds: string[]; modalityIds: string[] };

export function deserializeVocabularyDecision(value: string): VocabularyDecision { return JSON.parse(value) as VocabularyDecision; }

export function applyVocabularyDecisionToTerms(terms: GovernedTerm[], decision: VocabularyDecision): GovernedTerm[] {
  if (decision.action === 'create') return [...terms, decision.term];
  return terms.map((term) => {
    if (term.stableId !== decision.term.stableId) return term;
    switch (decision.action) {
      case 'keep': return { ...term, governanceStatus: 'canonical' };
      case 'rename': return { ...term, name: decision.name, governanceStatus: 'canonical' };
      case 'merge': return { ...term, governanceStatus: 'merged' };
      case 'reclassify': return { ...term, type: decision.targetType, governanceStatus: 'canonical' };
      case 'archive': return { ...term, governanceStatus: 'archived' };
    }
  });
}

export function applyVocabularyDecisionToAssignments(assignments: TermAssignments, decision: VocabularyDecision): TermAssignments {
  let { tagIds, modalityIds } = assignments;
  const remove = (ids: string[]) => ids.filter((id) => id !== decision.term.stableId);
  switch (decision.action) {
    case 'create': case 'keep': case 'rename': return assignments;
    case 'archive': return { tagIds: remove(tagIds), modalityIds: remove(modalityIds) };
    case 'merge': return { tagIds: unique(tagIds.map((id) => id === decision.term.stableId ? decision.targetStableId : id)), modalityIds: unique(modalityIds.map((id) => id === decision.term.stableId ? decision.targetStableId : id)) };
    case 'reclassify': {
      const assigned = [...tagIds, ...modalityIds].includes(decision.term.stableId);
      tagIds = remove(tagIds); modalityIds = remove(modalityIds);
      if (assigned && decision.targetType === 'tag') tagIds.push(decision.term.stableId);
      if (assigned && decision.targetType === 'modality') modalityIds.push(decision.term.stableId);
      return { tagIds: unique(tagIds), modalityIds: unique(modalityIds) };
    }
  }
}

function unique(values: string[]) { return [...new Set(values)]; }
