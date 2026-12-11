import React from 'react';
import { X } from 'lucide-react';
import CoachDialog from './CoachDialog';
import type { GovernedTerm } from './ExerciseLibraryCard';
import type { LibraryBrowseExercise } from '../lib/libraryBrowse';
export type { VocabularyDecision } from '../../../../src/lib/libraryVocabularyModel';
import type { VocabularyDecision } from '../../../../src/lib/libraryVocabularyModel';

export default function VocabularyManager({ vocabulary, exercises, returnFocusTo, onClose, onDecision }: { vocabulary: GovernedTerm[]; exercises: LibraryBrowseExercise[]; returnFocusTo?: HTMLElement | null; onClose: () => void; onDecision: (decision: VocabularyDecision) => void }) {
  return <CoachDialog variant="drawer" returnFocusTo={returnFocusTo} onClose={onClose} aria-label="Manage Vocabulary" className="w-full max-w-2xl bg-coach-card text-coach-ink backdrop:bg-black/40">
    <section className="flex-1 overflow-y-auto p-6">
      <div className="flex items-center justify-between"><h2 className="text-2xl font-extrabold text-coach-ink">Manage Vocabulary</h2><button type="button" aria-label="Close vocabulary manager" onClick={onClose} className="rounded p-1 text-coach-muted hover:bg-coach-accent-soft hover:text-coach-accent"><X /></button></div>
      <p className="mt-2 text-sm text-coach-muted">Resolve each Provisional Term while preserving its stable identity.</p>
      <div className="mt-6 space-y-4">{vocabulary.filter((term) => term.governanceStatus === 'provisional').map((term) => <TermDecision key={term.stableId} term={term} vocabulary={vocabulary} affectedCount={affectedExercises(exercises, term)} onDecision={onDecision} />)}</div>
    </section>
  </CoachDialog>;
}

function TermDecision({ term, vocabulary, affectedCount, onDecision }: { term: GovernedTerm; vocabulary: GovernedTerm[]; affectedCount: number; onDecision: (decision: VocabularyDecision) => void }) {
  const [name, setName] = React.useState(term.name);
  const [targetStableId, setTargetStableId] = React.useState('');
  const mergeTargets = vocabulary.filter((candidate) => candidate.type === term.type && candidate.stableId !== term.stableId && candidate.governanceStatus !== 'archived' && candidate.governanceStatus !== 'merged');
  return <article aria-label={`${term.name} provisional ${term.type}`} className="rounded-xl border border-amber-200 bg-amber-50/40 p-4">
    <div className="flex items-start justify-between"><div><p className="font-extrabold text-coach-ink">{term.name}</p><p className="text-xs font-semibold uppercase text-coach-muted">Provisional {term.type}</p></div><p className="text-sm font-semibold text-coach-ink">Affects {affectedCount} Exercise{affectedCount === 1 ? '' : 's'}</p></div>
    <div className="mt-4 flex flex-wrap gap-2"><button type="button" onClick={() => onDecision({ action: 'keep', term })} className="rounded border border-coach-border bg-coach-card px-3 py-2 text-xs font-bold text-coach-ink transition-colors hover:bg-coach-accent-soft hover:text-coach-accent">Keep</button><button type="button" onClick={() => onDecision({ action: 'archive', term })} className="rounded border border-red-200 bg-coach-card px-3 py-2 text-xs font-bold text-red-700 hover:bg-red-50">Archive</button><button type="button" onClick={() => onDecision({ action: 'reclassify', term, targetType: term.type === 'tag' ? 'modality' : 'tag' })} className="rounded border border-coach-border bg-coach-card px-3 py-2 text-xs font-bold text-coach-ink transition-colors hover:bg-coach-accent-soft hover:text-coach-accent">Reclassify as {term.type === 'tag' ? 'Modality' : 'Tag'}</button></div>
    <div className="mt-3 flex gap-2"><label className="sr-only" htmlFor={`rename-${term.stableId}`}>Rename {term.name}</label><input id={`rename-${term.stableId}`} value={name} onChange={(event) => setName(event.target.value)} className="min-w-0 flex-1 rounded border border-coach-border bg-coach-card px-3 py-2 text-sm text-coach-ink"/><button type="button" disabled={!name.trim() || name.trim() === term.name} onClick={() => onDecision({ action: 'rename', term, name: name.trim() })} className="rounded border border-coach-border bg-coach-card px-3 text-xs font-bold text-coach-ink transition-colors hover:bg-coach-accent-soft hover:text-coach-accent disabled:opacity-40">Rename</button></div>
    <div className="mt-3 flex gap-2"><label className="sr-only" htmlFor={`merge-${term.stableId}`}>Merge {term.name} into</label><select id={`merge-${term.stableId}`} value={targetStableId} onChange={(event) => setTargetStableId(event.target.value)} className="min-w-0 flex-1 rounded border border-coach-border bg-coach-card px-3 py-2 text-sm text-coach-ink"><option value="">Choose merge target</option>{mergeTargets.map((target) => <option key={target.stableId} value={target.stableId}>{target.name}</option>)}</select><button type="button" disabled={!targetStableId} onClick={() => onDecision({ action: 'merge', term, targetStableId })} className="rounded border border-coach-border bg-coach-card px-3 text-xs font-bold text-coach-ink transition-colors hover:bg-coach-accent-soft hover:text-coach-accent disabled:opacity-40">Merge</button></div>
  </article>;
}

function affectedExercises(exercises: LibraryBrowseExercise[], term: GovernedTerm) {
  return exercises.filter((exercise) => [...exercise.tagTerms, ...exercise.modalityTerms].some((candidate) => candidate.stableId === term.stableId)).length;
}
