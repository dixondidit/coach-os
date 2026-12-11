import React from 'react';
import type { GovernedTerm } from './ExerciseLibraryCard';
import type { LibraryBrowseExercise } from '../lib/libraryBrowse';
import { unresolvedPrescriptionResolutionId, type PrescriptionResolutionDecision } from '../../../../src/lib/prescriptionResolution';
import AttentionSignal from './AttentionSignal';
import type { UnresolvedPrescription } from '../../../../src/lib/librarySnapshot';

export type { UnresolvedPrescription } from '../../../../src/lib/librarySnapshot';
export type PrescriptionResolutionChange = { stableId: string; field: 'prescriptionResolution'; baselineValue: string; proposedValue: string; baselineVersion: string };

export default function UnresolvedPrescriptionManager({ items, exercises, vocabulary, baselineVersion, onStaged }: { items: UnresolvedPrescription[]; exercises: LibraryBrowseExercise[]; vocabulary: GovernedTerm[]; baselineVersion?: string; onStaged: (change: PrescriptionResolutionChange) => void }) {
  const stage = async (item: UnresolvedPrescription, decision: PrescriptionResolutionDecision) => {
    if (!baselineVersion) return;
    const change: PrescriptionResolutionChange = { stableId: unresolvedPrescriptionResolutionId(item.name), field: 'prescriptionResolution', baselineValue: JSON.stringify(item.occurrences), proposedValue: JSON.stringify(decision), baselineVersion };
    const response = await fetch('/api/library-changes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operations: [change] }) });
    if (response.ok) onStaged(change);
  };
  return <section aria-label="Unresolved Prescriptions" className="mb-4 rounded-xl border border-amber-200 bg-amber-50 p-4"><h2 className="font-extrabold text-amber-950">Unresolved Prescriptions</h2><div className="mt-3 space-y-3">{items.map((item) => <ResolutionCard key={item.name} item={item} exercises={exercises} vocabulary={vocabulary} onDecision={(decision) => void stage(item, decision)} />)}</div></section>;
}

/**
 * Why a name the Coach already put away is being asked about again. Without it
 * the card is indistinguishable from an undecided one, and "Keep historical-only"
 * reads as a button that does nothing. It is a media gap like any other, so it
 * wears the governed signal's identity rather than coining one (ADR 0032).
 */
function MediaConsequence({ item }: { item: UnresolvedPrescription }) {
  if (!item.rawMediaAssetCount) return null;
  const naming = `${item.historicalOnly ? 'kept historical-only, still naming' : 'naming'} ${item.rawMediaAssetCount} by raw URL`;
  const consequence = item.blockedMediaAssetCount > 0
    ? `blocks ${item.blockedMediaAssetCount} adoption${item.blockedMediaAssetCount === 1 ? '' : 's'}`
    : 'already adopted, republish to recover';
  return <p className="mt-1"><AttentionSignal kind="media-gap" label={`${naming} · ${consequence}`} /></p>;
}

function ResolutionCard({ item, exercises, vocabulary, onDecision }:{ item: UnresolvedPrescription; exercises: LibraryBrowseExercise[]; vocabulary: GovernedTerm[]; onDecision: (decision: PrescriptionResolutionDecision) => void }) {
  const [targetStableId, setTargetStableId] = React.useState('');
  const [demo, setDemo] = React.useState('');
  const [tagId, setTagId] = React.useState('');
  const [modalityId, setModalityId] = React.useState('');
  return <article aria-label={`${item.name} unresolved Prescription`} className="rounded-lg border border-amber-200 bg-white p-4"><h3 className="font-extrabold">{item.name}</h3><p className="text-sm">{item.count} historical Prescription{item.count === 1 ? '' : 's'}</p><MediaConsequence item={item} /><ul className="mt-1 text-xs text-coach-muted">{item.occurrences.map((occurrence, index) => <li key={`${occurrence.clientEmail}:${occurrence.date}:${index}`}>{occurrence.clientEmail} · {occurrence.date || 'Unknown date'} · {occurrence.sectionTitle || 'Unknown section'}</li>)}</ul><div className="mt-3 grid gap-2 sm:grid-cols-2"><select aria-label="Resolve as Alias of" value={targetStableId} onChange={(event) => setTargetStableId(event.target.value)} className="rounded border border-coach-border px-2 py-1"><option value="">Choose Exercise</option>{exercises.filter((exercise) => exercise.isActive && !exercise.isDraft).map((exercise) => <option key={exercise.stableId} value={exercise.stableId}>{exercise.name}</option>)}</select><button type="button" disabled={!targetStableId} onClick={() => onDecision({ action: 'alias', unresolvedName: item.name, targetStableId })} className="rounded border border-coach-border px-3 py-2 font-bold disabled:opacity-40">Create Alias</button><input aria-label="New Exercise Primary Demo" value={demo} onChange={(event) => setDemo(event.target.value)} placeholder="Primary Demo URL" className="rounded border border-coach-border px-2 py-1" /><select aria-label="New Exercise Tag" value={tagId} onChange={(event) => setTagId(event.target.value)} className="rounded border border-coach-border px-2 py-1"><option value="">Choose Tag</option>{vocabulary.filter((term) => term.type === 'tag' && ['canonical', 'provisional'].includes(term.governanceStatus)).map((term) => <option key={term.stableId} value={term.stableId}>{term.name}</option>)}</select><select aria-label="New Exercise Modality" value={modalityId} onChange={(event) => setModalityId(event.target.value)} className="rounded border border-coach-border px-2 py-1"><option value="">Choose Modality</option>{vocabulary.filter((term) => term.type === 'modality' && ['canonical', 'provisional'].includes(term.governanceStatus)).map((term) => <option key={term.stableId} value={term.stableId}>{term.name}</option>)}</select><button type="button" disabled={!demo || !tagId || !modalityId} onClick={() => onDecision({ action: 'create-exercise', unresolvedName: item.name, exerciseStableId: `exercise:${crypto.randomUUID()}`, primaryDemo: demo, tagStableIds: [tagId], modalityStableIds: [modalityId] })} className="rounded bg-coach-accent px-3 py-2 font-bold text-white transition-colors hover:bg-coach-accent-hover disabled:opacity-40">Create governed Exercise</button><button type="button" onClick={() => onDecision({ action: 'historical-only', unresolvedName: item.name })} className="rounded border border-coach-border px-3 py-2 font-bold text-amber-900">Keep historical-only</button></div></article>;
}
