import { useEffect, useState, type ReactNode } from 'react';
import { CheckCircle2, AlertTriangle, ArrowLeftRight, ChevronDown, ChevronRight, ChevronUp, Ungroup, Layers, X, Trash2, Copy, ClipboardPaste, CornerLeftUp, StickyNote, History } from 'lucide-react';
import CoachMediaPreview from './CoachMediaPreview';
import { DragGrip, DropLine, useBuildDrag, useDropList, type DropHover } from './BuildDrag';
import InstructionMarkers from '../../../../src/components/InstructionMarkers';
import {
    isAssignableInstructionMarker,
    type InstructionMarkerDefinition,
    type InstructionMarkerSnapshot,
    type InstructionMarkerTarget,
} from '../../../../src/lib/instructionMarkers';
import {
    type Group,
    type ProgramDay,
    type ProgramNode,
    type Prescription,
    type RoundDetail,
    isGroup,
    isPrescription,
    isGroupOfOne,
    isInsetSidedPass,
    isSidedPassAt,
    sidedPassWords,
    governedRoundDetails,
    groupChildren,
    groupChildrenBlocker,
    groupSequence,
    groupShape,
    ungroupAt,
    setRoundsAt,
    setGroupRest,
    setGroupSideOrder,
    setUniformDetail,
    varyByRound,
    setRoundDetail,
    fitRampToRounds,
    makeUniform,
    setPrescriptionNotes,
    removeAt,
    addSection,
    renameSection,
    setGroupNotes,
    removeSection,
    moveNode,
    appendNode,
    unnestAt,
    moveToSection,
    assignGroupInstructionMarker,
    removeGroupInstructionMarker,
    assignPrescriptionInstructionMarker,
    removePrescriptionInstructionMarker,
    dropSourceName,
} from '../lib/programGroups';

/**
 * GroupCanvas — renders the recursive Group model (#67).
 *
 * Read-only by default; pass `onEdit` to enable land-flat-then-group editing
 * (S4): select contiguous sibling rows and Group them into a circuit, ungroup
 * a bracket, edit a group's round count on its pill, and edit the per-round
 * grid. Inside a `BuildDragProvider` (BuildDrag.tsx) rows, circuits and blocks
 * also drag by their gutter grip, and Rail exercises drop in (#284); the
 * chevrons and "Move to" select still move things without a pointer.
 *
 * Visual language (#67 §4): a real group draws a bracket with a round-pill —
 * circle for a top-level round bracket, diamond for a nested group.
 */

type EditCtx = {
    editable: boolean;
    selected: Set<string>;
    toggle: (key: string) => void;
    onEdit?: (day: ProgramDay) => void;
    day: ProgramDay;
    clearSelection: () => void;
    onCopyNode?: (node: ProgramNode, label: string) => void;
    onViewHistory?: (prescription: Prescription, trigger: HTMLButtonElement) => void;
    /** The row's quiet "Last …" line from recorded sets (#532), or null for none. */
    recordedHint?: (prescription: Prescription) => string | null;
    instructionMarkerDefinitions: InstructionMarkerDefinition[];
    /** The row waiting for a Rail pick to replace its Exercise (#279). */
    swapTargetKey: string | null;
    onSwapRow?: (rowPath: number[], prescription: Prescription) => void;
};

const keyOf = (path: number[]) => path.join('.');

function hasDemo(p: Prescription): boolean {
    return Boolean(p.exerciseMedia?.length || p.demo?.video || p.demo?.images?.length || p.anatomyDemo?.motionId);
}

/** The legacy/external demo URL a prescription carries, if any. */
const demoFallbackUrl = (p: Prescription): string | null =>
    p.demo?.video || p.demo?.images?.[0] || null;

function MarkerAssignmentControl({
    target,
    path,
    markers,
    ctx,
}: {
    target: InstructionMarkerTarget;
    path: number[];
    markers?: InstructionMarkerSnapshot[];
    ctx: EditCtx;
}) {
    const owner = target === 'group' ? 'Group' : 'Exercise';
    const assigned = new Set((markers || []).map(({ stableId }) => stableId));
    const available = ctx.instructionMarkerDefinitions.filter((definition) =>
        isAssignableInstructionMarker(definition, target) && !assigned.has(definition.stableId));
    const remove = (stableId: string) => {
        if (!ctx.onEdit) return;
        ctx.onEdit(target === 'group'
            ? removeGroupInstructionMarker(ctx.day, path, stableId)
            : removePrescriptionInstructionMarker(ctx.day, path, stableId));
    };
    const assign = (stableId: string) => {
        if (!ctx.onEdit) return;
        const definition = available.find((candidate) => candidate.stableId === stableId);
        if (!definition) return;
        ctx.onEdit(target === 'group'
            ? assignGroupInstructionMarker(ctx.day, path, definition)
            : assignPrescriptionInstructionMarker(ctx.day, path, definition));
    };

    if (!ctx.editable) {
        return <InstructionMarkers markers={markers} density="full" ariaLabel={`${owner} instructions`} />;
    }
    if (!(markers?.length) && available.length === 0) return null;
    return (
        <div className="flex flex-wrap items-center gap-1" aria-label={`${owner} instruction marker controls`}>
            {(markers || []).map((marker) => (
                <span key={marker.stableId} className="inline-flex items-center gap-0.5">
                    <InstructionMarkers markers={[marker]} density="full" ariaLabel={`${owner} instruction`} />
                    <button
                        type="button"
                        onClick={() => remove(marker.stableId)}
                        aria-label={`Remove ${marker.label} from ${owner}`}
                        className="rounded p-0.5 text-coach-faint hover:bg-red-50 hover:text-red-600 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
                    >
                        <X size={11} />
                    </button>
                </span>
            ))}
            {available.length > 0 && (
                <select
                    value=""
                    aria-label={`Add ${owner} instruction marker`}
                    onChange={(event) => assign(event.target.value)}
                    className="rounded border border-dashed border-coach-border bg-coach-card px-1.5 py-1 text-[10px] font-semibold text-coach-muted outline-hidden focus:border-coach-focus"
                >
                    <option value="">+ {owner} instruction…</option>
                    {available.map((definition) => <option key={definition.stableId} value={definition.stableId}>{definition.label}</option>)}
                </select>
            )}
        </div>
    );
}

function PrescriptionSummary({ p, rounds, rest, paired }: { p: Prescription; rounds: number; rest?: string; paired?: boolean }) {
    const first = p.perRound[0] ?? { reps: '', load: '', rpe: '', duration: '' };
    if (!p.uniform && Math.max(rounds, p.perRound.length) > 1) {
        // Inside a superset or circuit the rows are the block's rounds, which is
        // what the client is shown; alone, they are sets. Counted by the
        // governing rounds, as the client and print are (P2-10).
        const ramp = governedRoundDetails(p, rounds).map((detail) => detail?.reps || '—').join(' → ');
        // A legacy ramp can be saved with more or fewer rows than its rounds;
        // the summary says so rather than reading as complete.
        const saved = p.perRound.length;
        const mismatch = saved !== rounds ? ` · ${saved} ${saved === 1 ? 'row' : 'rows'} saved` : '';
        return <span className="rounded bg-coach-surface px-2 py-1 text-[11px] font-semibold text-coach-ink">{paired ? `ramps over ${rounds} rounds · ${ramp}` : `${rounds} sets total · varies`}{mismatch}</span>;
    }
    return (
        <span className="flex flex-wrap items-center justify-end gap-1 text-[11px] text-coach-muted">
            <span className="rounded bg-coach-surface px-2 py-1 font-semibold text-coach-ink">{rounds}{first.reps ? ` × ${first.reps}` : ''}</span>
            {first.load && <span className="rounded border border-coach-border bg-coach-card px-2 py-0.5 font-semibold text-coach-ink">{first.load}</span>}
            {first.rpe && <span>RPE {first.rpe}</span>}
            {first.duration && <span>hold {first.duration}</span>}
            {rest && <span>rest {rest}</span>}
        </span>
    );
}

/** A missing ramp round reads empty: the builder shows what is saved, not a guess. */
function detailFor(p: Prescription, roundIndex: number): RoundDetail {
    if (p.uniform) return p.perRound[0] ?? { reps: '', load: '', rpe: '', duration: '' };
    return p.perRound[roundIndex] ?? { reps: '', load: '', rpe: '', duration: '' };
}

/**
 * A legacy ramp saved with a different number of rows than its group's rounds.
 * Publication refuses it, so say so where the coach can fix it in one click.
 */
function RampMismatchNotice({ p, rounds, path, ctx }: { p: Prescription; rounds: number; path: number[]; ctx: EditCtx }) {
    if (p.uniform || p.perRound.length === rounds) return null;
    const saved = p.perRound.length;
    const effect = saved > rounds
        ? `drops saved round${saved - rounds === 1 ? '' : 's'} ${rounds + 1}${saved - rounds > 1 ? `–${saved}` : ''}`
        : saved === 0 ? 'adds empty rounds' : `repeats round ${saved}`;
    return (
        <p role="status" className="mt-1.5 flex flex-wrap items-center gap-2 rounded border border-amber-200 bg-amber-50 px-2 py-1 text-[10px] font-semibold text-amber-800">
            {saved} rows saved for {rounds} rounds — publishing needs one row per round.
            {ctx.editable && ctx.onEdit && (
                <button type="button" onClick={() => ctx.onEdit!(fitRampToRounds(ctx.day, path, rounds))} className="rounded bg-white px-1.5 py-0.5 text-amber-900 underline">
                    Fit to {rounds} rounds ({effect})
                </button>
            )}
        </p>
    );
}

function GridHead() {
    return (
        <thead>
            <tr className="bg-coach-surface text-[9px] font-bold uppercase tracking-wide text-coach-muted">
                <th className="px-2 py-1">Set</th><th className="px-2 py-1">Reps</th><th className="px-2 py-1">Load</th><th className="px-2 py-1">RPE</th><th className="px-2 py-1">Hold</th>
            </tr>
        </thead>
    );
}

function RoundGrid({ p, rounds, path, ctx }: { p: Prescription; rounds: number; path: number[]; ctx: EditCtx }) {
    const editable = ctx.editable && !!ctx.onEdit;
    const fields: (keyof RoundDetail)[] = ['reps', 'load', 'rpe', 'duration'];
    const input = (field: keyof RoundDetail, value: string | undefined, onChange: (v: string) => void) => (
        <td key={field} className="px-1 py-0.5">
            <input value={value ?? ''} onChange={(e) => onChange(e.target.value)} className="w-16 rounded border border-coach-border bg-coach-card px-1 py-0.5 text-xs text-coach-ink outline-hidden focus:border-coach-focus" />
        </td>
    );
    const readCell = (v: string | undefined) => <td className="px-2 py-1 text-coach-ink">{v || '—'}</td>;

    // Editable + uniform: one shared "all rounds" row, plus expand-to-ramp.
    if (editable && p.uniform) {
        const d = p.perRound[0] ?? { reps: '', load: '', rpe: '', duration: '' };
        return (
            <div className="mt-1.5 space-y-1.5">
                <div className="overflow-x-auto rounded-md border border-coach-border">
                    <table className="w-full text-left text-xs"><GridHead />
                        <tbody><tr>
                            <td className="px-2 py-1 text-[10px] font-semibold uppercase text-coach-faint">all</td>
                            {fields.map((f) => input(f, d[f], (v) => ctx.onEdit!(setUniformDetail(ctx.day, path, f, v))))}
                        </tr></tbody>
                    </table>
                </div>
                <button onClick={() => ctx.onEdit!(varyByRound(ctx.day, path, rounds))} className="text-[10px] font-semibold text-coach-accent hover:text-coach-accent-hover hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus">Vary by round →</button>
            </div>
        );
    }

    // Editable + diverged: one editable row per round, plus collapse-to-uniform.
    if (editable && !p.uniform) {
        return (
            <div className="mt-1.5 space-y-1.5">
                <div className="overflow-x-auto rounded-md border border-coach-border">
                    <table className="w-full text-left text-xs"><GridHead />
                        <tbody>
                            {Array.from({ length: Math.max(1, rounds) }).map((_, i) => {
                                const d = detailFor(p, i);
                                return (
                                    <tr key={i} className={i > 0 ? 'border-t border-coach-border/60' : ''}>
                                        <td className="px-2 py-1 font-mono text-coach-faint">{i + 1}</td>
                                        {fields.map((f) => input(f, d[f], (v) => ctx.onEdit!(setRoundDetail(ctx.day, path, i, f, v, rounds))))}
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                </div>
                <button onClick={() => ctx.onEdit!(makeUniform(ctx.day, path))} className="text-[10px] font-semibold text-coach-muted hover:text-coach-ink hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus">← Make uniform</button>
            </div>
        );
    }

    // Read-only: one row per round.
    return (
        <div className="mt-1.5 overflow-x-auto rounded-md border border-coach-border">
            <table className="w-full text-left text-xs"><GridHead />
                <tbody>
                    {Array.from({ length: Math.max(1, rounds) }).map((_, i) => {
                        const d = detailFor(p, i);
                        return (
                            <tr key={i} className={i > 0 ? 'border-t border-coach-border/60' : ''}>
                                <td className="px-2 py-1 font-mono text-coach-faint">{i + 1}</td>
                                {readCell(d.reps)}{readCell(d.load)}{readCell(d.rpe)}{readCell(d.duration)}
                            </tr>
                        );
                    })}
                </tbody>
            </table>
        </div>
    );
}

/** A selectable exercise row (a prescription, or a group-of-one shown plainly). */
function Row({ p, rounds, rest, sideOrder, groupPath, groupMarkers, path, paired, ctx }: { p: Prescription; rounds: number; rest?: string; sideOrder?: Group['sideOrder']; groupPath?: number[]; groupMarkers?: InstructionMarkerSnapshot[]; path: number[]; paired?: boolean; ctx: EditCtx }) {
    const [expanded, setExpanded] = useState(false);
    // The demo stays closed until asked for: expanding a row to edit its grid is
    // routine, and loading a signed video preview each time would not be.
    const [showDemo, setShowDemo] = useState(false);
    const k = keyOf(path);
    const isSelected = ctx.selected.has(k);
    const isSwapTarget = ctx.swapTargetKey === k;
    // A straight set inside a group (section › group › straight set).
    const nestedSet = Boolean(groupPath) && path.length > 2;
    const hint = ctx.recordedHint?.(p) ?? null;
    return (
        <div className={`rounded-md border px-3 py-2 ${isSwapTarget ? 'border-coach-accent bg-coach-accent-soft ring-2 ring-coach-accent/20' : isSelected ? 'border-coach-accent bg-coach-accent-soft/70' : 'border-coach-border bg-coach-card'}`}>
            <div className="prescription-row flex items-center gap-2">
                {ctx.editable && (
                    <input
                        type="checkbox"
                        checked={isSelected}
                        onChange={() => ctx.toggle(k)}
                        aria-label={`Select ${p.name} to group`}
                        className="h-3.5 w-3.5 shrink-0 accent-coach-accent"
                        title="Select to group"
                    />
                )}
                <button onClick={() => setExpanded((v) => !v)} className="shrink-0 rounded p-0.5 text-coach-faint hover:text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus" title={expanded ? 'Collapse' : 'Expand grid'}>
                    {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                </button>
                <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-semibold text-coach-ink">{p.name}</span>
                        {!p.uniform && p.perRound.length !== rounds && (
                            // The fix lives in the expanded row, so the tag opens it.
                            <button
                                type="button"
                                onClick={() => setExpanded(true)}
                                aria-expanded={expanded}
                                className="rounded bg-amber-100 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide text-amber-800 hover:bg-amber-200 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
                                title={`${p.perRound.length} rows saved for ${rounds} rounds — open to fit`}
                            >
                                fit rounds
                            </button>
                        )}
                        {p.draft && <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide text-amber-700">draft</span>}
                        {!p.uniform && <span className="rounded bg-violet-100 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide text-violet-700">ramp</span>}
                        {p.anatomyDemo?.motionId && (
                            <span className="rounded bg-coach-accent-soft px-1.5 py-0.5 text-[9px] font-extrabold uppercase tracking-wide text-coach-accent" title={`3D Anatomy: ${p.anatomyDemo.motionId}`}>
                                3D
                            </span>
                        )}
                        {/* The media-state mark doubles as the inline-demo toggle (#67 §2) */}
                        {hasDemo(p)
                            ? (
                                <button
                                    onClick={() => { setShowDemo(v => !v); }}
                                    className={`shrink-0 rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus ${showDemo ? 'text-green-600' : 'text-green-500 hover:text-green-700'}`}
                                    title={showDemo ? 'Hide demo' : 'Play demo'}
                                    aria-label={showDemo ? 'Hide demo' : 'Play demo'}
                                    aria-pressed={showDemo}
                                >
                                    <CheckCircle2 size={13} />
                                </button>
                            )
                            : <AlertTriangle size={13} className="shrink-0 text-amber-500" aria-label="no demo" />}
                    </div>
                    {p.notes && <p className="truncate text-xs text-coach-muted">{p.notes}</p>}
                    {/* What the client last recorded; opens History like the row's button. */}
                    {hint && (ctx.onViewHistory
                        ? (
                            <button
                                type="button"
                                onClick={(event) => ctx.onViewHistory!(p, event.currentTarget)}
                                className="block max-w-full truncate rounded text-left font-mono text-[11px] text-coach-muted hover:text-coach-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
                                title={`${hint}. Open history for ${p.name}`}
                                aria-label={`${hint}. Open history for ${p.name}`}
                            >
                                {hint}
                            </button>
                        )
                        : <p className="truncate font-mono text-[11px] text-coach-muted">{hint}</p>)}
                </div>
                <PrescriptionSummary p={p} rounds={rounds} rest={rest} paired={paired} />
                {ctx.onViewHistory && (
                    <button
                        type="button"
                        onClick={(event) => ctx.onViewHistory!(p, event.currentTarget)}
                        className="shrink-0 rounded p-1 text-coach-faint transition-colors hover:bg-coach-accent-soft hover:text-coach-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
                        title={`View history for ${p.name}`}
                        aria-label={`View history for ${p.name}`}
                    >
                        <History className="inline" size={13} /> <span className="hidden text-xs xl:inline">History</span>
                    </button>
                )}
                {ctx.editable && ctx.onEdit && ctx.onSwapRow && (
                    <button
                        type="button"
                        onClick={() => ctx.onSwapRow!(path, p)}
                        aria-pressed={isSwapTarget}
                        aria-label={`Swap ${p.name}`}
                        title={isSwapTarget ? `Cancel swapping ${p.name}` : `Choose a replacement for ${p.name}`}
                        className={`shrink-0 rounded p-1 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus ${isSwapTarget ? 'bg-coach-accent text-white' : 'text-coach-faint hover:bg-coach-accent-soft hover:text-coach-accent'}`}
                    >
                        <ArrowLeftRight size={13} className="hidden lg:block" />
                        <span className="text-xs font-bold text-coach-accent">Swap</span>
                    </button>
                )}
                <MoveButtons path={path} ctx={ctx} />
                <UnnestButton path={path} ctx={ctx} />
                {ctx.editable && ctx.onEdit && (
                    <button
                        onClick={() => { ctx.onEdit!(removeAt(ctx.day, path)); ctx.clearSelection(); }}
                        className="shrink-0 rounded p-1 text-coach-faint transition-colors hover:bg-red-50 hover:text-red-500 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
                        title="Remove exercise"
                    >
                        <Trash2 size={13} />
                    </button>
                )}
            </div>
            <div className="mt-1.5 space-y-1">
                {/* A straight set's side order is authored structure the client sees; show it on the row.
                    Inside a repeating block it is one pass per round, in the client's own words. */}
                {groupPath && sideOrder && (isInsetSidedPass(ctx.day, groupPath)
                    ? <SidedPassWords group={{ sideOrder, children: [p] }} />
                    : (
                        <span className="inline-flex items-center gap-1 rounded bg-coach-surface px-1.5 py-0.5 text-[10px] font-semibold text-coach-muted">
                            <span className="text-coach-faint">Sides</span>
                            <span>{sideOrder === 'right-left' ? 'Right → Left' : 'Left → Right'}</span>
                        </span>
                    ))}
                {groupPath && <MarkerAssignmentControl target="group" path={groupPath} markers={groupMarkers} ctx={ctx} />}
                <MarkerAssignmentControl target="prescription" path={path} markers={p.markers} ctx={ctx} />
            </div>
            {showDemo && hasDemo(p) && (
                <div className="mt-2 overflow-hidden rounded-lg border border-coach-border bg-black">
                    <div className="flex aspect-video w-full items-center justify-center">
                        <CoachMediaPreview exerciseName={p.name} media={p.exerciseMedia} anatomyDemo={p.anatomyDemo} fallbackUrl={demoFallbackUrl(p)} />
                    </div>
                </div>
            )}
            {expanded && (
                <div>
                    {/* Inside a superset or circuit the group header has its own Rest
                        and Sides; these belong to this exercise's sets, so say so. */}
                    {nestedSet && ctx.editable && ctx.onEdit && (
                        <p className="mt-1.5 text-[10px] font-semibold text-coach-muted">This exercise's own sets, repeated inside each group round:</p>
                    )}
                    {groupPath && isSidedPassAt(ctx.day, groupPath) ? (
                        <div className="mt-1.5"><SidedPassRounds path={groupPath} rounds={rounds} nested ctx={ctx} /></div>
                    ) : groupPath && ctx.editable && ctx.onEdit && (
                        <label className="mt-1.5 flex items-center gap-2 text-[10px] font-semibold text-coach-muted">
                            {nestedSet ? 'Sets' : 'Rounds'}
                            <input
                                type="number"
                                min={1}
                                step={1}
                                value={rounds}
                                aria-label={`Rounds for ${p.name}`}
                                onChange={(e) => ctx.onEdit!(setRoundsAt(ctx.day, groupPath, parseInt(e.target.value, 10) || 1))}
                                className="w-16 rounded border border-coach-border bg-coach-card px-2 py-1 text-xs text-coach-ink outline-hidden focus:border-coach-focus"
                            />
                        </label>
                    )}
                    <RoundGrid p={p} rounds={rounds} path={path} ctx={ctx} />
                    <RampMismatchNotice p={p} rounds={rounds} path={path} ctx={ctx} />
                    {groupPath && <GroupRestField path={groupPath} rest={rest} ctx={ctx} label={nestedSet ? 'Rest between sets' : undefined} />}
                    {groupPath && ctx.editable && ctx.onEdit && <div className="mt-1.5"><SideOrderField path={groupPath} sideOrder={sideOrder} ctx={ctx} label={nestedSet ? 'Sides for each set' : undefined} /></div>}
                    {ctx.editable && ctx.onEdit && (
                        <input
                            value={p.notes}
                            onChange={(e) => ctx.onEdit!(setPrescriptionNotes(ctx.day, path, e.target.value))}
                            placeholder="Cues / notes…"
                            className="mt-1.5 w-full rounded-md border border-coach-border bg-coach-card px-2 py-1 text-xs text-coach-ink placeholder-coach-faint outline-hidden focus:border-coach-focus"
                        />
                    )}
                    <MoveToBlock path={path} ctx={ctx} />
                </div>
            )}
        </div>
    );
}

function RoundPill({ path, rounds, nested, ctx }: { path: number[]; rounds: number; nested: boolean; ctx: EditCtx }) {
    const tone = nested ? 'bg-violet-600' : 'bg-coach-accent';
    const shape = (
        <span className={`grid h-4 w-4 place-items-center text-white ${tone} ${nested ? 'rotate-45 rounded-[3px]' : 'rounded-full'}`} title={nested ? 'nested group' : 'round bracket'} />
    );
    if (!ctx.editable || !ctx.onEdit) {
        return <span className="inline-flex items-center gap-1 text-[11px] font-bold text-coach-muted">{shape}×{rounds}</span>;
    }
    return (
        <span className="inline-flex items-center gap-1 text-[11px] font-bold text-coach-muted">
            {shape}×
            <input
                type="number"
                min={1}
                value={rounds}
                aria-label="Group rounds"
                onChange={(e) => ctx.onEdit!(setRoundsAt(ctx.day, path, parseInt(e.target.value, 10) || 1))}
                className="w-10 rounded border border-coach-border bg-coach-card px-1 py-0.5 text-[11px] text-coach-ink outline-hidden focus:border-coach-focus"
                title="Rounds"
            />
        </span>
    );
}

/**
 * A side-ordered group inside a repeating block is one pass of both sides per
 * round of that block (ADR 0044), so its count is fixed at one and says why
 * (#314). A count saved before that rule is shown with a one-tap fix.
 */
function SidedPassRounds({ path, rounds, nested, ctx }: { path: number[]; rounds: number; nested: boolean; ctx: EditCtx }) {
    const tone = nested ? 'bg-violet-600' : 'bg-coach-accent';
    return (
        <span className="inline-flex flex-wrap items-center gap-1.5 text-[11px] font-bold text-coach-muted" title="A side-ordered group inside a repeating block has one pass of both sides per round of the block">
            <span className={`grid h-4 w-4 place-items-center text-white ${tone} ${nested ? 'rotate-45 rounded-[3px]' : 'rounded-full'}`} />
            <span aria-label="Group rounds fixed at 1">×1</span>
            <span className="text-[10px] font-semibold text-coach-muted">one pass of both sides per round of the block</span>
            {rounds !== 1 && ctx.editable && ctx.onEdit && (
                <button
                    type="button"
                    onClick={() => ctx.onEdit!(setRoundsAt(ctx.day, path, 1))}
                    className="rounded border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800 hover:bg-amber-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
                >
                    Saved as ×{rounds} · set to 1
                </button>
            )}
        </span>
    );
}

function GroupRestField({ path, rest, ctx, label }: { path: number[]; rest?: string; ctx: EditCtx; label?: string }) {
    if (!ctx.editable || !ctx.onEdit) {
        return rest ? <span className="text-[10px] font-semibold text-coach-muted">{label ?? 'Rest'} {rest}</span> : null;
    }
    return (
        <label className="inline-flex items-center gap-1 text-[10px] font-semibold text-coach-muted">
            {label ?? 'Rest'}
            <input
                aria-label={label ?? 'Rest between rounds'}
                value={rest ?? ''}
                onChange={(e) => ctx.onEdit!(setGroupRest(ctx.day, path, e.target.value))}
                placeholder="—"
                className="w-16 rounded border border-coach-border bg-coach-card px-1 py-0.5 text-[11px] text-coach-ink outline-hidden focus:border-coach-focus"
            />
        </label>
    );
}

function SideOrderField({ path, sideOrder, ctx, label }: { path: number[]; sideOrder?: Group['sideOrder']; ctx: EditCtx; label?: string }) {
    if (!ctx.editable || !ctx.onEdit) return sideOrder
        ? <span className="text-[10px] font-semibold text-coach-muted">{sideOrder === 'right-left' ? 'Right → Left' : 'Left → Right'}</span>
        : null;
    return (
        <label className="inline-flex items-center gap-1 text-[10px] font-semibold text-coach-muted">
            {label ?? 'Sides'}
            <select aria-label={label ?? 'Side order'} value={sideOrder || ''} onChange={(event) => {
                const value = event.target.value;
                const next = value === 'left-right' || value === 'right-left' ? value : undefined;
                ctx.onEdit!(setGroupSideOrder(ctx.day, path, next));
            }} className="rounded border border-coach-border bg-coach-card px-1 py-0.5 text-[11px] text-coach-ink outline-hidden focus:border-coach-focus">
                <option value="">Not side-specific</option>
                <option value="left-right">Left, then right</option>
                <option value="right-left">Right, then left</option>
            </select>
        </label>
    );
}

/** Lift a node out of the group it sits in. Only meaningful inside a real group. */
function UnnestButton({ path, ctx }: { path: number[]; ctx: EditCtx }) {
    if (!ctx.editable || !ctx.onEdit || path.length < 3) return null;
    return (
        <button
            onClick={() => { ctx.onEdit!(unnestAt(ctx.day, path)); ctx.clearSelection(); }}
            className="shrink-0 rounded p-1 text-coach-faint transition-colors hover:bg-coach-accent-soft hover:text-coach-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
            title="Move out of this group"
        >
            <CornerLeftUp size={12} />
        </button>
    );
}

/** Send a node to another block. Lives in the expanded area to keep rows compact. */
function MoveToBlock({ path, ctx }: { path: number[]; ctx: EditCtx }) {
    if (!ctx.editable || !ctx.onEdit) return null;
    const others = ctx.day.nodes
        .map((node, index) => ({ index, title: (isGroup(node) && node.title) || `Block ${index + 1}` }))
        .filter(({ index }) => index !== path[0]);
    if (others.length === 0) return null;
    return (
        <label className="mt-1.5 flex items-center gap-1.5 text-[10px] text-coach-muted">
            Move to
            <select
                value=""
                onChange={(e) => {
                    const target = parseInt(e.target.value, 10);
                    if (!Number.isNaN(target)) { ctx.onEdit!(moveToSection(ctx.day, path, target)); ctx.clearSelection(); }
                }}
                className="rounded border border-coach-border bg-coach-card px-1 py-0.5 text-[10px] text-coach-ink outline-hidden focus:border-coach-focus"
            >
                <option value="">block…</option>
                {others.map(({ index, title }) => <option key={index} value={index}>{title}</option>)}
            </select>
        </label>
    );
}

function MoveButtons({ path, ctx }: { path: number[]; ctx: EditCtx }) {
    if (!ctx.editable || !ctx.onEdit) return null;
    const move = (direction: -1 | 1) => {
        const destinationIndex = path[path.length - 1] + direction;
        const siblings = path.length === 1
            ? ctx.day.nodes
            : (() => {
                const parent = path.slice(0, -1).reduce<ProgramNode | undefined>((node, index) => {
                    if (!node) return ctx.day.nodes[index];
                    return isGroup(node) ? node.children[index] : undefined;
                }, undefined);
                return parent && isGroup(parent) ? parent.children : [];
            })();
        if (destinationIndex < 0 || destinationIndex >= siblings.length) return;
        ctx.onEdit!(moveNode(ctx.day, path, direction));
        ctx.clearSelection();
    };
    return (
        <div className="flex shrink-0 flex-col text-coach-faint">
            <button onClick={() => move(-1)} className="hover:text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus" title="Move up"><ChevronUp size={11} /></button>
            <button onClick={() => move(1)} className="-mt-1 hover:text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus" title="Move down"><ChevronDown size={11} /></button>
        </div>
    );
}

/**
 * A block's or circuit's children as drop positions (#284): each child gets a
 * measured wrapper with its grip in the gutter, and the hovered drop draws its
 * line. Outside a drag provider (read-only canvases) children render as they are.
 */
function DropItems({ parentPath, hover, enabled, ctx, children }: { parentPath: number[]; hover: DropHover | null; enabled: boolean; ctx: EditCtx; children: ReactNode[] }) {
    const drag = useBuildDrag();
    if (!enabled || !drag) return <>{children}</>;
    const count = children.length;
    return (
        <>
            {children.map((child, index) => {
                const path = [...parentPath, index];
                const key = keyOf(path);
                return (
                    <div key={key} data-drop-item className={`drag-item relative pl-4 ${drag.activeKey === key ? 'opacity-40' : ''}`}>
                        <DragGrip path={path} label={dropSourceName(ctx.day, { kind: 'node', path })} className="absolute left-0 top-2.5" />
                        {hover?.target.index === index && <DropLine plan={hover.plan} at="top" />}
                        {hover && index === count - 1 && hover.target.index === count && <DropLine plan={hover.plan} at="bottom" />}
                        {child}
                    </div>
                );
            })}
            {hover && count === 0 && <div className="relative h-0"><DropLine plan={hover.plan} at="top" /></div>}
        </>
    );
}

/** A list that is the target of an allowed drop is tinted, so "into" reads at a glance. */
const dropTint = (hover: DropHover | null) => Boolean(hover?.plan.ok);

function Node({ node, path, nested, inheritedRounds, paired, ctx }: { node: ProgramNode; path: number[]; nested: boolean; inheritedRounds: number; paired?: boolean; ctx: EditCtx }) {
    if (isPrescription(node)) return <Row p={node} rounds={inheritedRounds} path={path} paired={paired} ctx={ctx} />;
    // Only a wrapper around a Prescription collapses into a row; a one-child
    // group of a group is a real nested bracket with its own rounds (P2-08).
    if (isGroupOfOne(node)) return <Row p={node.children[0]} rounds={node.rounds} rest={node.rest} sideOrder={node.sideOrder} groupPath={path} groupMarkers={node.markers} path={path} ctx={ctx} />;
    // Real bracket (superset / circuit / nested group)
    return <GroupBlock group={node} path={path} nested={nested} ctx={ctx} />;
}

function GroupBlock({ group, path, nested, ctx }: { group: Group; path: number[]; nested: boolean; ctx: EditCtx }) {
    const notes = group.notes || '';
    const [isWritingNotes, setIsWritingNotes] = useState(Boolean(notes));
    const k = keyOf(path);
    const isSelected = ctx.selected.has(k);
    const drop = useDropList(path, ctx.editable);
    return (
        <div ref={drop.setNodeRef} className={`rounded-lg border px-2.5 py-2 transition-colors ${dropTint(drop.hover) ? 'border-coach-accent bg-coach-accent-soft' : isSelected ? 'border-coach-accent bg-coach-accent-soft/70 ring-2 ring-coach-accent/20' : nested ? 'border-coach-border bg-coach-card' : 'border-coach-border bg-coach-surface'}`}>
            <div className="mb-1.5 flex flex-wrap items-center gap-2 pl-0.5">
                {ctx.editable && (
                    <input
                        type="checkbox"
                        checked={isSelected}
                        onChange={() => ctx.toggle(k)}
                        aria-label="Select Group to group"
                        title="Select to group"
                        className="h-3.5 w-3.5 shrink-0 accent-coach-accent"
                    />
                )}
                {isSidedPassAt(ctx.day, path)
                    ? <SidedPassRounds path={path} rounds={group.rounds} nested={nested} ctx={ctx} />
                    : <RoundPill path={path} rounds={group.rounds} nested={nested} ctx={ctx} />}
                <GroupRestField path={path} rest={group.rest} ctx={ctx} />
                <SideOrderField path={path} sideOrder={group.sideOrder} ctx={ctx} />
                {ctx.editable && ctx.onEdit && (
                    <button
                        onClick={() => { ctx.onEdit!(ungroupAt(ctx.day, path)); ctx.clearSelection(); }}
                        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-semibold text-coach-muted hover:bg-coach-card hover:text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
                        title="Ungroup"
                    >
                        <Ungroup size={12} /> ungroup
                    </button>
                )}
                <UnnestButton path={path} ctx={ctx} />
                {/* Notes belong to a Group, not to a section — a cue that governs
                    one circuit inside a block is authored and read there (#131). */}
                {ctx.editable && ctx.onEdit && (
                    <button
                        onClick={() => setIsWritingNotes((open) => !open)}
                        className={`rounded p-1 transition-colors hover:bg-coach-card focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus ${notes ? 'text-coach-accent' : 'text-coach-faint hover:text-coach-ink'}`}
                        title={notes ? 'Edit group notes' : 'Add group notes'}
                    >
                        <StickyNote size={12} />
                    </button>
                )}
            </div>
            <div className="mb-1.5"><MarkerAssignmentControl target="group" path={path} markers={group.markers} ctx={ctx} /></div>
            {ctx.editable && ctx.onEdit && isWritingNotes ? (
                <textarea
                    value={notes}
                    onChange={(e) => ctx.onEdit!(setGroupNotes(ctx.day, path, e.target.value))}
                    onBlur={() => { if (!notes) setIsWritingNotes(false); }}
                    rows={2}
                    placeholder="Group notes — markdown, shown to the client"
                    className="mb-1.5 w-full rounded border border-coach-border bg-coach-card px-2 py-1 text-xs leading-snug text-coach-ink focus:border-coach-focus focus:outline-none"
                />
            ) : notes ? (
                <p className="mb-1.5 pl-0.5 text-xs italic leading-snug text-coach-muted">{notes}</p>
            ) : null}
            {/* The client reads a sided pass as one side, then the other, never as a superset. */}
            {isInsetSidedPass(ctx.day, path) ? <SidedPassWords group={group} className="mb-1.5 pl-0.5" /> : <BlockShapeLine group={group} />}
            <div className="space-y-1.5 pr-1.5" {...drop.listProps}>
                <DropItems parentPath={path} hover={drop.hover} enabled={ctx.editable} ctx={ctx}>
                    {group.children.map((child, i) => (
                        <Node key={i} node={child} path={[...path, i]} nested inheritedRounds={group.rounds} paired={group.children.length > 1} ctx={ctx} />
                    ))}
                </DropItems>
            </div>
        </div>
    );
}

/**
 * What the client will be told this block is — derived from its shape, never
 * authored, so the builder and the dashboard use one word for one structure.
 */
function BlockShapeLine({ group }: { group: Group }) {
    const sequence = groupSequence(group);
    if (sequence.length < 2) return null;
    return (
        <p className="mb-1.5 flex flex-wrap items-center gap-1.5 pl-0.5 text-[11px] font-semibold text-coach-accent">
            <span className="rounded-full bg-coach-accent px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide text-white">{groupShape(group)}</span>
            {sequence.join(' → ')}, back to back{group.rounds > 1 ? `, ${group.rounds} rounds` : ''}
        </p>
    );
}

/**
 * A sided group inside a repeating block, as the client reads it (ADR 0044):
 * one pass of both sides per round of the block, titled with its order.
 */
function SidedPassWords({ group, className = '' }: { group: Pick<Group, 'sideOrder' | 'children'>; className?: string }) {
    const { title, sentence } = sidedPassWords(group);
    return (
        <p className={`flex flex-wrap items-baseline gap-x-1.5 text-[11px] text-coach-accent ${className}`}>
            <span className="font-bold uppercase tracking-wide">{title}</span>
            <span>{sentence}</span>
        </p>
    );
}

function SectionBlock({ node, path, ctx }: { node: ProgramNode; path: number[]; ctx: EditCtx }) {
    const title = isGroup(node) ? (node.title ?? 'Block') : node.name;
    const children = isGroup(node) ? node.children : [node];
    const notes = (isGroup(node) && node.notes) || '';
    const [isWritingNotes, setIsWritingNotes] = useState(Boolean(notes));
    const sectionIndex = path[0];
    const drop = useDropList(path, ctx.editable && isGroup(node));
    return (
        <section
            ref={drop.setNodeRef}
            aria-label={`${title} section`}
            className={`space-y-1.5 rounded-lg border p-2.5 transition-colors ${dropTint(drop.hover) ? 'border-coach-accent bg-coach-accent-soft' : 'border-coach-border bg-coach-surface/70'}`}
        >
            {ctx.editable && ctx.onEdit ? (
                <div className="flex items-center gap-1">
                    <input
                        value={title}
                        onChange={(e) => ctx.onEdit!(renameSection(ctx.day, sectionIndex, e.target.value))}
                        className="flex-1 rounded border border-transparent bg-transparent px-1 py-0.5 text-[10px] font-black uppercase tracking-widest text-coach-muted hover:border-coach-border focus:border-coach-focus focus:outline-none"
                    />
                    <button
                        onClick={() => setIsWritingNotes((open) => !open)}
                        className={`rounded p-1 transition-colors hover:bg-coach-accent-soft hover:text-coach-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus ${notes ? 'text-coach-accent' : 'text-coach-faint'}`}
                        title={notes ? 'Edit section notes' : 'Add section notes'}
                    >
                        <StickyNote size={12} />
                    </button>
                    {isGroup(node) && (node.rounds > 1 || node.rest) && <GroupRestField path={path} rest={node.rest} ctx={ctx} />}
                    <MoveButtons path={path} ctx={ctx} />
                    {ctx.onCopyNode && (
                        <button
                            onClick={() => ctx.onCopyNode!(node, title)}
                            className="rounded p-1 text-coach-faint transition-colors hover:bg-coach-accent-soft hover:text-coach-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
                            title="Copy section"
                        >
                            <Copy size={12} />
                        </button>
                    )}
                    <button
                        onClick={() => {
                            ctx.onEdit!(removeSection(ctx.day, sectionIndex));
                            ctx.clearSelection();
                        }}
                        className="rounded p-1 text-coach-faint transition-colors hover:bg-red-50 hover:text-red-500 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
                        title="Delete section"
                    >
                        <Trash2 size={12} />
                    </button>
                </div>
            ) : (
                <h3 className="text-[10px] font-black uppercase tracking-widest text-coach-muted">{title}</h3>
            )}
            {isGroup(node) && (
                <MarkerAssignmentControl target="group" path={path} markers={node.markers} ctx={ctx} />
            )}
            {/* The client reads these as markdown, on screen and on paper. */}
            {ctx.editable && ctx.onEdit && isWritingNotes ? (
                <textarea
                    value={notes}
                    onChange={(e) => ctx.onEdit!(setGroupNotes(ctx.day, path, e.target.value))}
                    onBlur={() => { if (!notes) setIsWritingNotes(false); }}
                    rows={2}
                    placeholder="Section notes — markdown, shown to the client"
                    className="w-full rounded border border-coach-border bg-coach-card px-2 py-1 text-xs leading-snug text-coach-ink focus:border-coach-focus focus:outline-none"
                />
            ) : notes ? (
                <p className="px-1 text-xs italic leading-snug text-coach-muted">{notes}</p>
            ) : null}
            {isGroup(node) && node.rounds > 1 && <BlockShapeLine group={node} />}
            <div className="space-y-1.5" {...drop.listProps}>
                <DropItems parentPath={path} hover={drop.hover} enabled={ctx.editable && isGroup(node)} ctx={ctx}>
                    {children.map((child, i) => (
                        <Node key={i} node={child} path={[...path, i]} nested={false} inheritedRounds={isGroup(node) ? node.rounds : 1} paired={isGroup(node) && node.rounds > 1 && node.children.length > 1} ctx={ctx} />
                    ))}
                </DropItems>
                {children.length === 0 && <p className="px-1 text-xs italic text-coach-faint">Empty. Drag an exercise here from the Rail.</p>}
            </div>
        </section>
    );
}

/** Are the selected paths ≥2 contiguous siblings under one parent? */
function groupableSelection(selected: Set<string>): { parentPath: number[]; indices: number[] } | null {
    if (selected.size < 2) return null;
    const paths = [...selected].map((k) => k.split('.').map(Number));
    const parentKey = keyOf(paths[0].slice(0, -1));
    if (!paths.every((p) => keyOf(p.slice(0, -1)) === parentKey)) return null; // same parent
    const indices = paths.map((p) => p[p.length - 1]).sort((a, b) => a - b);
    if (indices[indices.length - 1] - indices[0] !== indices.length - 1) return null; // contiguous
    return { parentPath: paths[0].slice(0, -1), indices };
}

export default function GroupCanvas({ day, onEdit, clipboard, onCopyNode, onViewHistory, recordedHint, instructionMarkerDefinitions = [], swapTargetPath = null, onSwapRow }: {
    day: ProgramDay;
    onEdit?: (day: ProgramDay) => void;
    clipboard?: { node: ProgramNode; label: string } | null;
    onCopyNode?: (node: ProgramNode, label: string) => void;
    onViewHistory?: (prescription: Prescription, trigger: HTMLButtonElement) => void;
    /** Each row's "Last …" line from the client's recorded sets (#532); rows with none show nothing. */
    recordedHint?: (prescription: Prescription) => string | null;
    instructionMarkerDefinitions?: InstructionMarkerDefinition[];
    swapTargetPath?: number[] | null;
    onSwapRow?: (rowPath: number[], prescription: Prescription) => void;
}) {
    const [selected, setSelected] = useState<Set<string>>(new Set());
    const clearSelection = () => setSelected(new Set());
    const toggle = (k: string) => setSelected((prev) => {
        const next = new Set(prev);
        next.has(k) ? next.delete(k) : next.add(k);
        return next;
    });
    // A drop renumbers paths, so a selection made before it would point elsewhere.
    const dropCount = useBuildDrag()?.dropCount ?? 0;
    useEffect(() => { if (dropCount > 0) setSelected(new Set()); }, [dropCount]);
    const blocks = useDropList([], !!onEdit);
    const ctx: EditCtx = {
        editable: !!onEdit,
        selected,
        toggle,
        onEdit,
        day,
        clearSelection,
        onCopyNode: onEdit ? onCopyNode : undefined,
        onViewHistory,
        recordedHint,
        instructionMarkerDefinitions,
        swapTargetKey: swapTargetPath ? keyOf(swapTargetPath) : null,
        onSwapRow: onEdit ? onSwapRow : undefined,
    };

    if (day.nodes.length === 0 && !onEdit) {
        return <p className="rounded-lg border border-dashed border-coach-border p-8 text-center text-sm text-coach-muted">No exercises on this day yet.</p>;
    }

    const groupable = onEdit ? groupableSelection(selected) : null;
    const groupingOptions = { instructionMarkerDefinitions };
    // A selection that would lose authored instructions is refused with a reason (P2-09).
    const groupBlocker = groupable ? groupChildrenBlocker(day, groupable.parentPath, groupable.indices, groupingOptions) : null;
    const canGroup = Boolean(groupable) && !groupBlocker;

    return (
        <div className="space-y-3">
            {/* Selection action bar */}
            {onEdit && selected.size > 0 && (
                <div className="sticky top-14 z-10 flex items-center gap-3 rounded-lg border border-coach-accent/30 bg-coach-accent-soft px-3 py-2 shadow-sm">
                    <span className="text-xs font-semibold text-coach-accent">{selected.size} selected</span>
                    <button
                        disabled={!canGroup}
                        onClick={() => { if (groupable && canGroup) { onEdit(groupChildren(day, groupable.parentPath, groupable.indices, 3, groupingOptions)); clearSelection(); } }}
                        className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus ${canGroup ? 'bg-coach-accent text-white hover:bg-coach-accent-hover' : 'cursor-not-allowed bg-coach-border text-coach-muted'}`}
                        title={groupBlocker ?? (groupable ? 'Group into a circuit ×3' : 'Select at least two contiguous sibling items in the same Group')}
                    >
                        <Layers size={13} /> Group ×3
                    </button>
                    {groupBlocker && <span role="status" className="min-w-0 flex-1 text-[11px] font-semibold text-amber-800">{groupBlocker}</span>}
                    <button onClick={clearSelection} className="ml-auto inline-flex items-center gap-1 text-xs text-coach-muted hover:text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus">
                        <X size={12} /> clear
                    </button>
                </div>
            )}

            <div ref={blocks.setNodeRef} className="space-y-3" {...blocks.listProps}>
                <DropItems parentPath={[]} hover={blocks.hover} enabled={ctx.editable} ctx={ctx}>
                    {day.nodes.map((node, i) => <SectionBlock key={i} node={node} path={[i]} ctx={ctx} />)}
                </DropItems>
            </div>

            {onEdit && (
                <div className="flex gap-2">
                    <button
                        onClick={() => onEdit(addSection(day))}
                        className="flex-1 rounded-lg border-2 border-dashed border-coach-border py-2 text-[10px] font-bold uppercase tracking-widest text-coach-muted transition-all hover:border-coach-accent hover:text-coach-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
                    >
                        + Add section
                    </button>
                    {clipboard && (
                        <button
                            onClick={() => onEdit(appendNode(day, clipboard.node))}
                            className="inline-flex items-center gap-1.5 rounded-lg border-2 border-dashed border-coach-accent/40 px-3 py-2 text-[10px] font-bold uppercase tracking-widest text-coach-accent transition-all hover:border-coach-accent hover:bg-coach-accent-soft focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
                            title={`Paste section "${clipboard.label}"`}
                        >
                            <ClipboardPaste size={12} /> Paste “{clipboard.label}”
                        </button>
                    )}
                </div>
            )}

            {/* Legend (#67 §4) */}
            <div className="flex flex-wrap items-center gap-4 border-t border-coach-border pt-3 text-[10px] text-coach-muted">
                <span className="inline-flex items-center gap-1.5"><span className="h-3.5 w-3.5 rounded-full bg-coach-accent" /> round bracket</span>
                <span className="inline-flex items-center gap-1.5"><span className="h-3.5 w-3.5 rotate-45 rounded-[3px] bg-violet-600" /> nested group</span>
                <span className="inline-flex items-center gap-1.5"><CheckCircle2 size={12} className="text-green-500" /> demo — click to play</span>
                <span className="inline-flex items-center gap-1.5"><AlertTriangle size={12} className="text-amber-500" /> no demo</span>
            </div>
        </div>
    );
}
