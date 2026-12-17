import { useState } from 'react';
import { AlertTriangle, ArrowLeftRight, ArrowRight, ClipboardPaste, Copy, Trash2, X } from 'lucide-react';
import { type ProgramDay } from '../lib/programGroups';
import { copyDayOnto, clearDay, moveDayOnto, swapDays, summariseDay, type DaySummary, type WeekRow } from '../lib/programWeek';
import InstructionMarkers from '../../../../src/components/InstructionMarkers';

/**
 * WeekCanvas — the zoomed-out half of the density axis (#67 §6).
 *
 * Read-and-arrange: seven compact day-columns showing block titles, exercise
 * names and round-pills, so the week's shape and balance read at a glance.
 * Deliberately has **no detail editing** — no inputs, nothing that reaches
 * inside a prescription. Composing happens in the Day view; clicking a column
 * zooms there.
 *
 * Arranging is cross-day choreography: pick up a day, then stamp it onto
 * another date (paste / move / swap), or clear a date. All of it runs through
 * the pure ops in `programWeek`, so the whole week commits as one edit.
 */

const DAY_LABELS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function RowLine({ row }: { row: WeekRow }) {
    const indent = { paddingLeft: `${row.depth * 8}px` };
    if (row.kind === 'bracket') {
        return (
            <div style={indent} className="space-y-0.5 pt-0.5">
                <div className="flex items-center gap-1">
                    <span
                        className={`h-2.5 w-2.5 shrink-0 ${row.nested ? 'rotate-45 rounded-[2px] bg-violet-600' : 'rounded-full bg-coach-accent'}`}
                        title={row.nested ? 'nested group' : 'round bracket'}
                    />
                    <span className="text-[10px] font-bold tabular-nums text-coach-muted">×{row.rounds}</span>
                </div>
                <InstructionMarkers markers={row.markers} density="compact" maxVisible={2} ariaLabel="Group instructions" />
            </div>
        );
    }
    return (
        <div style={indent} className="space-y-0.5">
            <div className="flex items-baseline gap-1">
                <span className="min-w-0 flex-1 truncate text-[11px] leading-tight text-coach-ink" title={row.name}>
                    {row.name}
                </span>
                {row.draft && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400" title="draft exercise" />}
                {row.ramp && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-violet-400" title="ramps by round" />}
                {row.hasAnatomy && <span className="shrink-0 rounded bg-coach-accent-soft px-1 text-[8px] font-extrabold uppercase text-coach-accent" title="3D anatomy">3D</span>}
                {!row.hasDemo && <AlertTriangle size={9} className="shrink-0 text-amber-400" aria-label="no demo" />}
                <span className="shrink-0 text-xs tabular-nums text-coach-muted">{row.target ? `${row.rounds} × ${row.target}` : `×${row.rounds}`}</span>
            </div>
            <InstructionMarkers markers={row.groupMarkers} density="compact" maxVisible={2} ariaLabel="Group instructions" />
            <InstructionMarkers markers={row.markers} density="compact" maxVisible={2} ariaLabel="Exercise instructions" />
        </div>
    );
}

function ActionButton({ onClick, title, tone = 'neutral', children }: {
    onClick: () => void; title: string; tone?: 'neutral' | 'accent' | 'red'; children: React.ReactNode;
}) {
    const hover = tone === 'accent' ? 'hover:bg-coach-accent-soft hover:text-coach-accent'
        : tone === 'red' ? 'hover:bg-red-50 hover:text-red-500'
        : 'hover:bg-coach-surface hover:text-coach-ink';
    return (
        <button onClick={onClick} title={title} className={`rounded p-1 text-coach-faint transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus ${hover}`}>
            {children}
        </button>
    );
}

function DayColumn({ summary, label, isToday, isActive, isCarried, carriedLabel, onOpen, onCopy, onClear, onPaste, onMove, onSwap }: {
    summary: DaySummary;
    label: string;
    isToday: boolean;
    isActive: boolean;
    isCarried: boolean;
    carriedLabel: string | null;
    onOpen: () => void;
    onCopy: () => void;
    onClear: () => void;
    onPaste: () => void;
    onMove: () => void;
    onSwap: () => void;
}) {
    const carrying = carriedLabel !== null;
    return (
        <div
            className={`flex min-w-0 flex-col rounded-xl border bg-coach-card ${
                isCarried ? 'border-coach-accent ring-2 ring-coach-accent/20'
                    : isActive ? 'border-coach-accent/50'
                    : 'border-coach-border'
            }`}
        >
            {/* Header — the calendar spine. Click zooms into the Day view. */}
            <button
                onClick={onOpen}
                className={`rounded-t-xl px-2 py-1.5 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus ${isToday ? 'bg-coach-accent text-white' : 'bg-coach-surface text-coach-muted hover:bg-coach-accent-soft/60'}`}
                title="Open this day"
            >
                <div className="flex items-baseline justify-between gap-1">
                    <span className="text-xs font-semibold">{label}</span>
                    <span className={`text-xs font-medium tabular-nums ${isToday ? 'text-coach-accent-soft' : 'text-coach-faint'}`}>
                        {summary.date.slice(5).replace('-', '/')}
                    </span>
                </div>
                <p className={`truncate text-xs font-bold ${isToday ? 'text-white' : 'text-coach-ink'}`} title={summary.title}>
                    {summary.title}
                </p>
            </button>

            {/* Body — block titles, exercise names, round-pills. Read-only. */}
            <div className="min-h-[7rem] flex-1 space-y-2 px-2 py-2">
                {summary.isEmpty ? (
                    <p className="pt-6 text-center text-[10px] font-bold uppercase tracking-widest text-coach-faint">Rest</p>
                ) : (
                    summary.blocks.map((block, i) => (
                        <div key={i} className="space-y-0.5">
                            <p className="truncate text-[9px] font-black uppercase tracking-widest text-coach-faint" title={block.title}>
                                {block.title}
                            </p>
                            <InstructionMarkers markers={block.markers} density="compact" maxVisible={2} ariaLabel="Group instructions" />
                            {block.rows.map((row, j) => <RowLine key={j} row={row} />)}
                        </div>
                    ))
                )}
            </div>

            {/* Footer — balance signal + cross-day arrange. */}
            <div className="flex items-center gap-0.5 border-t border-coach-border/60 px-1 py-1">
                <span className="mr-auto pl-1 text-xs font-medium tabular-nums text-coach-faint">
                    {summary.isEmpty ? '—' : `${summary.exerciseCount}ex${summary.groupCount ? ` · ${summary.groupCount}gr` : ''}`}
                </span>
                {carrying && !isCarried && (
                    <>
                        <ActionButton onClick={onPaste} title={`Paste “${carriedLabel}” here`} tone="accent"><ClipboardPaste size={12} /></ActionButton>
                        <ActionButton onClick={onMove} title={`Move “${carriedLabel}” here`} tone="accent"><ArrowRight size={12} /></ActionButton>
                        <ActionButton onClick={onSwap} title={`Swap with “${carriedLabel}”`} tone="accent"><ArrowLeftRight size={12} /></ActionButton>
                    </>
                )}
                {!carrying && !summary.isEmpty && (
                    <ActionButton onClick={onCopy} title="Pick up this day" tone="accent"><Copy size={12} /></ActionButton>
                )}
                {!summary.isEmpty && (
                    <ActionButton onClick={onClear} title="Clear this day" tone="red"><Trash2 size={12} /></ActionButton>
                )}
            </div>
        </div>
    );
}

export default function WeekCanvas({ days, todayDate, activeDate, onOpenDay, onArrange, defaultTitleFor }: {
    days: ProgramDay[];
    todayDate: string;
    activeDate: string;
    onOpenDay: (date: string) => void;
    onArrange: (days: ProgramDay[]) => void;
    /** The header a cleared date falls back to (e.g. "Monday Workout"). */
    defaultTitleFor: (date: string) => string;
}) {
    /**
     * The carried day. Local to the week view because arranging is a gesture
     * inside this Mon–Sun window; stamping onto *other* weeks stays with the Day
     * toolbar's paste-calendar, which is what handles staging future dates.
     */
    const [carried, setCarried] = useState<string | null>(null);
    const [showRest, setShowRest] = useState(false);
    const summaries = days.map(summariseDay);
    const canCollapse = summaries.some(day => day.isEmpty) && summaries.some(day => !day.isEmpty);
    const carriedSummary = carried ? summaries.find((s) => s.date === carried) ?? null : null;

    const arrange = (next: ProgramDay[], keepCarried = false) => {
        onArrange(next);
        if (!keepCarried) setCarried(null);
    };

    return (
        <div className="space-y-3 pb-24">
            {carriedSummary && (
                <div className="sticky top-14 z-10 flex items-center gap-3 rounded-lg border border-coach-accent/30 bg-coach-accent-soft px-3 py-2 shadow-sm">
                    <Copy size={13} className="text-coach-accent" />
                    <span className="text-xs font-semibold text-coach-accent">
                        Carrying “{carriedSummary.title}” — paste, move, or swap it onto another day
                    </span>
                    <button onClick={() => setCarried(null)} className="ml-auto inline-flex items-center gap-1 text-xs text-coach-muted hover:text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus">
                        <X size={12} /> drop
                    </button>
                </div>
            )}

            {!carried && canCollapse &&
                <button className="ledger-button" type="button" aria-expanded={showRest} onClick={() => setShowRest(!showRest)}>
                    {showRest ? 'Hide rest days' : 'Show rest days'}
                </button>}
            <div>
                <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,15rem),1fr))]">
                    {summaries.map((summary, i) => (summary.isEmpty && !showRest && !carried && canCollapse) ? null : (
                        <DayColumn
                            key={summary.date}
                            summary={summary}
                            label={DAY_LABELS[i] ?? ''}
                            isToday={summary.date === todayDate}
                            isActive={summary.date === activeDate}
                            isCarried={summary.date === carried}
                            carriedLabel={carriedSummary?.title ?? null}
                            onOpen={() => onOpenDay(summary.date)}
                            onCopy={() => setCarried(summary.date)}
                            onClear={() => arrange(clearDay(days, summary.date, defaultTitleFor(summary.date)), summary.date !== carried)}
                            // Paste keeps the day in hand — stamping one shape onto
                            // several dates is the common move (a repeated session).
                            onPaste={() => carried && arrange(copyDayOnto(days, carried, summary.date), true)}
                            onMove={() => carried && arrange(moveDayOnto(days, carried, summary.date, defaultTitleFor(carried)))}
                            onSwap={() => carried && arrange(swapDays(days, carried, summary.date))}
                        />
                    ))}
                </div>
            </div>

            {/* Legend — same marks as the Day canvas (#67 §4). */}
            <div className="flex flex-wrap items-center gap-4 border-t border-coach-border pt-3 text-[10px] text-coach-muted">
                <span className="inline-flex items-center gap-1.5"><span className="h-3 w-3 rounded-full bg-coach-accent" /> round bracket</span>
                <span className="inline-flex items-center gap-1.5"><span className="h-3 w-3 rotate-45 rounded-[2px] bg-violet-600" /> nested group</span>
                <span className="inline-flex items-center gap-1.5"><span className="h-1.5 w-1.5 rounded-full bg-violet-400" /> ramps by round</span>
                <span className="inline-flex items-center gap-1.5"><span className="h-1.5 w-1.5 rounded-full bg-amber-400" /> draft exercise</span>
                <span className="inline-flex items-center gap-1.5"><AlertTriangle size={11} className="text-amber-400" /> no demo</span>
                <span className="ml-auto italic">Click a day to open it and edit detail.</span>
            </div>
        </div>
    );
}
