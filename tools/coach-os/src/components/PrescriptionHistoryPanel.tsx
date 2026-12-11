import { History, X } from 'lucide-react';
import InstructionMarkers from '../../../../src/components/InstructionMarkers';
import { renderableInstructionMarkers } from '../../../../src/lib/instructionMarkers';
import type { PrescribedHistoryRecord } from '../lib/prescriptionHistory';
import { parsePrescribedHistoryMarkers } from '../lib/prescribedHistory';
import { formatRecordedDate, historyCards, latestSummary, recordedRows, summarizeEntry, type RecordedDay } from '../lib/recordedHistory';
import { describeAsOf } from '../lib/todayDashboard';
import { todayKey } from './build/types';

type Props = {
    exerciseName: string;
    records: readonly PrescribedHistoryRecord[];
    /** Dates the client recorded this Exercise on, newest first (#532). */
    recorded?: readonly RecordedDay[];
    /** When the mirror last synced; shown beside the Last logged strip. */
    asOf?: string | null;
    /** False when the mirror's recorded sets could not be read: no strip, no Recorded bands. */
    recordedAvailable?: boolean;
    unavailable?: boolean;
    onClose: () => void;
    className?: string;
};

const SIDE_LABEL = { left: 'Left', right: 'Right', '': '' } as const;

/**
 * One Exercise's history in Build's Rail (or a sheet on narrow screens): a
 * Last logged strip, then a card per date with what was Prescribed and,
 * beneath it, what the client Recorded. A date with nothing recorded shows
 * only its prescription; nothing here says missed.
 */
export default function PrescriptionHistoryPanel({ exerciseName, records, recorded = [], asOf = null, recordedAvailable = false, unavailable = false, onClose, className = '' }: Props) {
    const today = todayKey();
    const cards = historyCards(unavailable ? [] : records, recorded);
    const latest = latestSummary(recorded);
    return (
        <section
            aria-label={`History for ${exerciseName}`}
            className={`border-t border-coach-border bg-coach-card p-6 flex flex-col animate-in slide-in-from-bottom-full duration-300 ${className}`}
        >
            <div className="flex justify-between items-center mb-4">
                <h3 className="min-w-0 font-black text-sm uppercase text-coach-ink flex items-center gap-2">
                    <History size={16} className="shrink-0 text-coach-accent" />
                    <span className="truncate">{exerciseName} History</span>
                </h3>
                <button type="button" onClick={onClose} className="rounded p-1 text-coach-faint hover:bg-coach-surface hover:text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus" aria-label={`Close history for ${exerciseName}`}>
                    <X size={16} />
                </button>
            </div>

            {recordedAvailable && (
                <div aria-label="Last logged" className="mb-3 rounded-lg border border-coach-accent/30 bg-coach-accent-soft px-3 py-2 text-xs">
                    <p className="flex flex-wrap items-baseline justify-between gap-x-2 text-[9px] font-black uppercase tracking-wide text-coach-accent">
                        <span>Last logged{latest ? ` · ${formatRecordedDate(latest.date, today)}` : ''}</span>
                        <span className="font-semibold normal-case tracking-normal text-coach-muted">Mirror {describeAsOf(asOf)}</span>
                    </p>
                    <p className="mt-0.5 font-mono text-[11px] text-coach-ink">
                        {latest ? `${latest.tickedOnly ? '✓ ' : ''}${latest.text}` : 'Nothing recorded yet.'}
                    </p>
                </div>
            )}

            <div className="flex-1 overflow-y-auto space-y-3 pr-2">
                {unavailable && (
                    <div className="flex flex-col items-center justify-center py-12 text-center">
                        <History size={32} className="text-coach-border mb-2" />
                        <p className="text-xs text-coach-muted font-semibold">Prescribed history unavailable.</p>
                        <p className="mt-1 text-xs text-coach-faint">This prescription does not match an Exercise in the library.</p>
                    </div>
                )}
                {!unavailable && cards.length === 0 && (
                    <div className="flex flex-col items-center justify-center py-12 text-center">
                        <History size={32} className="text-coach-border mb-2" />
                        <p className="text-xs text-coach-faint italic">No previous records.</p>
                    </div>
                )}
                {cards.map((card) => (
                    <div key={card.date} className="p-3 bg-coach-surface rounded-xl border border-coach-border text-xs">
                        {card.prescribed.length === 0 && (
                            <p className="mb-1 text-[9px] font-bold uppercase tracking-tighter text-coach-muted">{card.date}</p>
                        )}
                        {card.prescribed.map((record, index) => (
                            <PrescribedRecord key={record.id} record={record} labelled={card.recorded !== null} first={index === 0} />
                        ))}
                        {card.recorded && <RecordedBand day={card.recorded} />}
                    </div>
                ))}
            </div>
        </section>
    );
}

function PrescribedRecord({ record, labelled, first }: { record: PrescribedHistoryRecord; labelled: boolean; first: boolean }) {
    const markerSnapshots = parsePrescribedHistoryMarkers(record.instruction_markers_json);
    const hasGroupContext = renderableInstructionMarkers(markerSnapshots.groups).length > 0;
    const hasExerciseInstruction = renderableInstructionMarkers(markerSnapshots.prescription).length > 0;
    return (
        <div className={first ? '' : 'mt-3 border-t border-coach-border pt-3'}>
            <div className="flex justify-between font-bold text-coach-muted mb-1">
                <span className="text-[9px] uppercase tracking-tighter">{record.date}{labelled && ' · Prescribed'}</span>
                <span className="text-coach-accent font-black">{record.load}</span>
            </div>
            <p className="text-coach-ink font-bold">{record.reps} Reps</p>
            {hasGroupContext && (
                <div className="mt-2 space-y-1">
                    <p className="text-[9px] font-black uppercase tracking-wide text-coach-muted">Group context</p>
                    <InstructionMarkers markers={markerSnapshots.groups} density="full" ariaLabel="Group context instructions" />
                </div>
            )}
            {hasExerciseInstruction && (
                <div className="mt-2 space-y-1">
                    <p className="text-[9px] font-black uppercase tracking-wide text-coach-muted">Exercise instruction</p>
                    <InstructionMarkers markers={markerSnapshots.prescription} density="full" ariaLabel="Exercise instructions" />
                </div>
            )}
            {record.notes && <p className="mt-1 text-coach-muted italic leading-relaxed">&quot;{record.notes}&quot;</p>}
        </div>
    );
}

/** What the client recorded that date: per-round chips, Left and Right on their own rows, or a ticked count. */
function RecordedBand({ day }: { day: RecordedDay }) {
    return (
        <div aria-label={`Recorded ${day.date}`} className="mt-2 space-y-1.5 rounded-lg bg-coach-accent-soft px-2.5 py-2">
            <p className="text-[9px] font-black uppercase tracking-wide text-coach-accent">Recorded</p>
            {day.entries.map((entry) => {
                const rows = recordedRows(entry);
                if (!rows) return <p key={entry.occurrence} className="font-mono text-[11px] text-coach-ink">✓ {summarizeEntry(entry).text}</p>;
                return (
                    <div key={entry.occurrence} className="space-y-1">
                        {rows.map((row) => (
                            <div key={row.side} className="flex flex-wrap items-center gap-1">
                                {row.side && <span className="w-9 shrink-0 text-[9px] font-black uppercase tracking-wide text-coach-accent">{SIDE_LABEL[row.side]}</span>}
                                {row.chips.map((chip) => (
                                    <span key={chip} className="rounded border border-coach-accent/30 bg-coach-card px-1.5 py-0.5 font-mono text-[11px] text-coach-ink">{chip}</span>
                                ))}
                            </div>
                        ))}
                    </div>
                );
            })}
        </div>
    );
}
