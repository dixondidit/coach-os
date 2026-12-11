export type RailGovernedTerm = {
  name: string;
  governanceStatus: string;
};

export type RailExercise = {
  id: number;
  name: string;
  aliases: readonly string[];
  tagTerms: readonly RailGovernedTerm[];
  modalityTerms: readonly RailGovernedTerm[];
  isActive?: boolean;
};

export type RailFilterState = {
  searchTerm: string;
  selectedTags: readonly string[];
  selectedModalities: readonly string[];
  showHistoryOnly: boolean;
  showAssignedOnly: boolean;
  showMissingMediaOnly: boolean;
};

export type RailFilterContext<T extends RailExercise> = {
  historyExerciseIds: ReadonlySet<number>;
  assignedExerciseIds: ReadonlySet<number>;
  hasMedia: (exercise: T) => boolean;
};

export function isActiveRailTerm(term: RailGovernedTerm): boolean {
  return term.governanceStatus !== 'archived' && term.governanceStatus !== 'merged';
}

export function activeRailTermNames(
  exercise: RailExercise,
  facet: 'tagTerms' | 'modalityTerms',
): string[] {
  return exercise[facet]
    .filter(isActiveRailTerm)
    .map((term) => term.name.trim())
    .filter(Boolean);
}

export function railFacetChoices(
  exercises: readonly RailExercise[],
  facet: 'tagTerms' | 'modalityTerms',
): string[] {
  const choices = new Set<string>();
  for (const exercise of exercises) {
    if (exercise.isActive === false) continue;
    for (const name of activeRailTermNames(exercise, facet)) choices.add(name);
  }
  return Array.from(choices).sort((a, b) => a.localeCompare(b));
}

export function filterRailExercises<T extends RailExercise>(
  exercises: readonly T[],
  filters: RailFilterState,
  context: RailFilterContext<T>,
): T[] {
  const searchTerm = filters.searchTerm.trim().toLocaleLowerCase();

  return exercises
    .filter((exercise) => exercise.isActive !== false)
    .filter((exercise) => !filters.showHistoryOnly || context.historyExerciseIds.has(exercise.id))
    .filter((exercise) => !filters.showAssignedOnly || context.assignedExerciseIds.has(exercise.id))
    .filter((exercise) => !filters.showMissingMediaOnly || !context.hasMedia(exercise))
    .filter((exercise) => {
      if (filters.selectedTags.length === 0) return true;
      const tags = activeRailTermNames(exercise, 'tagTerms');
      return filters.selectedTags.some((selected) => tags.includes(selected));
    })
    .filter((exercise) => {
      if (filters.selectedModalities.length === 0) return true;
      const modalities = activeRailTermNames(exercise, 'modalityTerms');
      return filters.selectedModalities.some((selected) => modalities.includes(selected));
    })
    .filter((exercise) => {
      if (!searchTerm) return true;
      return exercise.name.toLocaleLowerCase().includes(searchTerm)
        || exercise.aliases.some((alias) => alias.toLocaleLowerCase().includes(searchTerm));
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}
