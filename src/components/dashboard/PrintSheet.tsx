import { Marked } from 'marked';
import { prescriptionStill, prescriptionStillKey } from '../../lib/prescriptionMedia';
import { BOTH_SIDES_FOLLOW, hasAuthoredRpe, isGroup, orderedSides, type Group, type Prescription, type ProgramDay, type ProgramNode } from '../../lib/programGroups';
import { renderableInstructionMarkers, type InstructionMarkerSnapshot } from '../../lib/instructionMarkers';

const marked = new Marked({
    breaks: true
});

/**
 * The Round Grid (#133) — the printed session, in paper's own dialect.
 *
 * The screen's rail does not cross over. A repeating group becomes a table
 * whose *columns are its rounds*, so "3 rounds through" is three columns you
 * can see rather than a badge you read, and each round cell is an empty box you
 * tick with a pen. Ticking is paper's alone: it adds no write path, no stored
 * round state and no coach-side view — the boundary is that paper may be worked
 * on, the app may not.
 *
 * Screen and paper agree on structure, not on layout, and that is deliberate:
 * the Carbon Copy variant, which mirrored the screen in ink, was the one most
 * likely to be "correct" and lost anyway.
 */

/** Column widths in inches — fixed so separate tables line up down the page. */
const W = { image: 0.45, exercise: 2.4, prescribed: 1.45, round: 0.62, rampRound: 1.05 };

/** "10 reps · 95# · RPE 7 · Hold 3s" — the uniform case on one line. */
const oneLine = (detail: Prescription['perRound'][number] | undefined): string =>
    detail ? [detail.reps && `${detail.reps} reps`, detail.load, detail.rpe && `RPE ${detail.rpe}`, detail.duration && `Hold ${detail.duration}`].filter(Boolean).join('  ·  ') : '';

/**
 * A signed link once fetched, `null` once the fetch has failed. Absent means the
 * request has not settled — the sheet is not ready to print.
 */
export type SignedStills = Record<string, string | null>;

/**
 * What goes in the image column, by ADR 0034's client-wide rule: the composed
 * Exercise Media snapshot's still first, the legacy `demo` only where nothing
 * was composed (#136). Signing failure prints nothing — paper cannot offer the
 * retry the session view does, and a marker in a 0.45in column is noise.
 */
const thumbnailUrl = (prescription: Prescription, stills: SignedStills): string | undefined => {
    const still = prescriptionStill(prescription);
    if (!still) return undefined;
    if (still.source === 'url') return still.url;
    const signed = stills[prescriptionStillKey(still)];
    return signed || (signed === null ? still.fallbackUrl : undefined);
};

type GridRow = {
    prescription: Prescription;
    /** Passes made *inside* one of the table's rounds — 1 for a direct member. */
    inner: number;
    /**
     * Rounds of the nearest repeating group *inside* the table that governs this
     * prescription's ramp — the length of the cycle its passes repeat in. Absent
     * when the table's own group governs it, which a ramp then follows by column.
     */
    period?: number;
    /** Notes of the enclosing group, printed once above its first row. */
    groupNotes?: string;
    sideLabel?: string;
    /** The first row after a sided pair: where the pair ends and both sides work at once. */
    bothSides?: boolean;
    /** Recovery of the enclosing nested group, printed beside its notes. */
    groupRest?: string;
    /** Ordered markers from invisible nested/group-of-one ancestors. */
    groupMarkers: InstructionMarkerSnapshot[];
};

/**
 * Every prescription under a group, with the number of passes it makes inside
 * one of that group's rounds — 1 for a direct member, the nested group's round
 * count for a member of one, multiplied all the way down. A nested group's own
 * notes ride on its first row, because a grid has no other place to put them
 * and dropping them is what made section notes unauthorable in the first place.
 *
 * The pass count multiplies every nested repeat, but a ramp varies only across
 * the rounds of the group that governs it. So each row also carries that
 * group's round count (`period`): pass N of a row is round `N % period` of its
 * governing group, however many repeating groups sit between it and the table.
 * A one-round group repeats nothing and so governs nothing.
 */
function gridRows(group: Group, includeRootMarkers: boolean): GridRow[] {
    // Siblings in order. The rows after a sided pair are for both sides at once,
    // so the first of them says so, as the dashboard does (#311, #315).
    const walkAll = (nodes: ProgramNode[], inner: number, ancestors: InstructionMarkerSnapshot[], period?: number): GridRow[] =>
        nodes.flatMap((child, index) => {
            const rows = walk(child, inner, ancestors, period);
            const previous = index > 0 ? nodes[index - 1] : undefined;
            const afterSides = previous !== undefined && isGroup(previous) && Boolean(previous.sideOrder) && !(isGroup(child) && child.sideOrder);
            if (afterSides && rows[0]) rows[0] = { ...rows[0], bothSides: true };
            return rows;
        });
    const walk = (node: ProgramNode, inner: number, ancestors: InstructionMarkerSnapshot[], period?: number): GridRow[] => {
        if (!isGroup(node)) return [{ prescription: node, inner, ...(period ? { period } : {}), groupMarkers: ancestors }];
        const nextAncestors = [...ancestors, ...(node.markers || [])];
        const governs = node.rounds > 1 ? node.rounds : period;
        const children = () => walkAll(node.children, inner * node.rounds, nextAncestors, governs);
        const rows = node.sideOrder ? orderedSides(node).flatMap((side) => {
            const sideRows = children();
            if (sideRows[0]) sideRows[0] = { ...sideRows[0], sideLabel: `${side} · ${node.rounds} ${node.rounds === 1 ? 'pass' : 'passes'} per outer round` };
            return sideRows;
        }) : children();
        if ((node.notes || node.rest) && rows[0]) {
            rows[0] = {
                ...rows[0],
                ...(node.notes ? { groupNotes: node.notes } : {}),
                ...(node.rest ? { groupRest: node.rest } : {}),
            };
        }
        return rows;
    };
    const rootMarkers = includeRootMarkers ? (group.markers || []) : [];
    return walkAll(group.children, 1, rootMarkers);
}

function plainInstructionMarkers(markers: unknown, owner: 'Group' | 'Exercise') {
    return renderableInstructionMarkers(markers).map((marker, index) => {
        const label = marker.kind === 'snapshot' ? marker.snapshot.label : marker.label;
        return <span key={`${owner}:${label}:${index}`} className="mr-1 font-sans text-[9px] font-black">[{owner}: {label}]</span>;
    });
}

/**
 * The printable sheet, hidden on screen and shown by the print stylesheet.
 * PrintManager loads this module only when Print first opens, so `marked`
 * stays out of the dashboard bundle until then.
 */
export default function PrintSheet({ session, clientName, images, stills }: { session: ProgramDay; clientName: string; images: boolean; stills: SignedStills }) {
    return (
        <div id="printable-workout" className="hidden print:block fixed inset-0 bg-white z-[9999] p-4 overflow-auto text-black">
            <div className="max-w-4xl mx-auto space-y-4">
                <header className="border-b-2 border-black pb-1 flex justify-between items-baseline">
                    <div>
                        <h1 className="text-lg font-bold tracking-tight">{clientName}</h1>
                        <p className="text-[10px] font-bold uppercase tracking-widest text-gray-500">Tick each round as you finish it</p>
                    </div>
                    <div className="text-right">
                        <h2 className="text-base font-bold">{session.title}</h2>
                        <p className="text-[10px] text-gray-500 uppercase font-bold">{new Date(`${session.date}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' })}</p>
                    </div>
                </header>

                {session.notes?.trim() && (
                    <div
                        className="prose prose-xs max-w-none rounded border border-gray-300 bg-gray-50 px-3 py-2 text-[11px] leading-snug text-black"
                        dangerouslySetInnerHTML={{ __html: marked.parse(session.notes) as string }}
                    />
                )}

                <div className="space-y-4">
                    {session.nodes.map((node, index) => (
                        <PrintSection key={index} node={node} images={images} stills={stills} />
                    ))}
                </div>
            </div>
        </div>
    );
}

function PrintSection({ node, images, stills }: { node: ProgramNode; images: boolean; stills: SignedStills }) {
    if (!isGroup(node)) return <Grid group={{ kind: 'group', rounds: 1, children: [node] }} header badge={false} images={images} stills={stills} includeRootMarkers={false} />;

    // A section that repeats is one grid. A section that does not is a heading
    // over the grids of the groups inside it, each sized to its own round count.
    // A bare prescription sitting directly in a section gets a grid of its own
    // rather than being dropped off the page.
    const blocks: Group[] = node.rounds > 1 || node.sideOrder
        ? [node]
        : node.children.map((child) => (isGroup(child) ? child : { kind: 'group', rounds: 1, children: [child] }));

    return (
        <section className="break-inside-avoid space-y-1">
            <div className="mb-1 flex items-baseline justify-between border-b border-black pb-0.5">
                <h3 className="text-sm font-black uppercase tracking-tight">{node.title}</h3>
                {(node.rounds > 1 || node.rest) && (
                    <span className="text-[10px] font-black uppercase tracking-widest">
                        {node.rounds > 1 ? `${node.rounds} rounds through` : ''}{node.rounds > 1 && node.rest ? ' · ' : ''}{node.rest ? `Rest ${node.rest}` : ''}
                    </span>
                )}
            </div>
            {node.markers?.length ? <div>{plainInstructionMarkers(node.markers, 'Group')}</div> : null}
            {node.notes && (
                <div
                    className="prose prose-sm max-w-none text-[11px] text-gray-700 italic leading-snug"
                    dangerouslySetInnerHTML={{ __html: marked.parse(node.notes) as string }}
                />
            )}
            {blocks.map((block, index) => (
                // A side-ordered block draws its grid once per side, but its
                // recovery is said once: on the first side's margin, and not at
                // all where the section heading above already says it.
                block.sideOrder ? <div key={index} className="space-y-1"><p className="text-[9px] font-bold uppercase">{orderedSides(block).join(' → ')} · both sides complete one round</p>{orderedSides(block).map((side, sideIndex) => <div key={side}><h4 className="text-[9px] font-black uppercase">{side}</h4><Grid group={block} header badge={node.rounds === 1} marginRest={block !== node && sideIndex === 0} images={images} stills={stills} includeRootMarkers={block !== node} /></div>)}</div>
                : <Grid key={index} group={block} header={index === 0} badge={node.rounds === 1} images={images} stills={stills} includeRootMarkers={block !== node} />
            ))}
        </section>
    );
}

function Grid({ group, header, badge, marginRest = true, images, stills, includeRootMarkers }: { group: Group; header: boolean; badge: boolean; marginRest?: boolean; images: boolean; stills: SignedStills; includeRootMarkers: boolean }) {
    const rounds = Array.from({ length: Math.max(1, group.rounds) }, (_, index) => index + 1);
    const rows = gridRows(group, includeRootMarkers);
    if (rows.length === 0) return null;

    // A ramp column carries numbers *and* a box, so it needs more room than a
    // column holding a box alone.
    const roundWidth = rows.some((row) => !row.prescription.uniform) ? W.rampRound : W.round;
    const roundLabel = group.children.length === 1 && rows.some((row) => !row.prescription.uniform) ? 'Set' : 'Rd';

    return (
        <table className="w-full table-fixed break-inside-avoid border-collapse text-[11px]">
            <colgroup>
                {images && <col style={{ width: `${W.image}in` }} />}
                <col style={{ width: `${W.exercise}in` }} />
                <col style={{ width: `${W.prescribed}in` }} />
                {rounds.map((round) => (
                    <col key={round} style={{ width: `${roundWidth}in` }} />
                ))}
                <col />
            </colgroup>
            {header && (
                <thead>
                    <tr className="text-[8px] font-black uppercase tracking-widest text-gray-500">
                        {images && <th className="border border-gray-300 px-1 py-0.5" />}
                        <th className="border border-gray-300 px-1.5 py-0.5 text-left">Exercise</th>
                        <th className="border border-gray-300 px-1.5 py-0.5 text-left">Prescribed</th>
                        {rounds.map((round) => (
                            <th key={round} className="border border-gray-300 px-1 py-0.5 text-center">{roundLabel} {round}</th>
                        ))}
                        <th />
                    </tr>
                </thead>
            )}
            <tbody>
                {rows.map(({ prescription, inner, period, groupNotes, groupRest, groupMarkers, sideLabel, bothSides }, index) => (
                    <PrintRow
                        key={index}
                        prescription={prescription}
                        inner={inner}
                        period={period}
                        groupNotes={groupNotes}
                        sideLabel={sideLabel}
                        bothSides={bothSides}
                        groupRest={groupRest}
                        groupMarkers={groupMarkers}
                        rounds={rounds}
                        images={images}
                        stills={stills}
                        // The group's own badge sits in the right margin, printed
                        // once against its first row — only where the section
                        // heading has not already said the round count.
                        margin={badge && index === 0
                            ? [group.rounds > 1 ? `${group.rounds} ${group.children.length === 1 && !isGroup(group.children[0]) ? 'sets total' : 'rounds'}` : '', marginRest && group.rest ? `Rest ${group.rest}` : ''].filter(Boolean).join(' · ')
                            : ''}
                    />
                ))}
            </tbody>
        </table>
    );
}

function PrintRow({ prescription, inner, period, sideLabel, bothSides, groupNotes, groupRest, groupMarkers, rounds, images, stills, margin }: {
    prescription: Prescription;
    inner: number;
    period?: number;
    groupNotes?: string;
    sideLabel?: string;
    bothSides?: boolean;
    groupRest?: string;
    groupMarkers: InstructionMarkerSnapshot[];
    rounds: number[];
    images: boolean;
    stills: SignedStills;
    margin: string;
}) {
    const showRpe = hasAuthoredRpe(prescription);
    const span = 2 + (images ? 1 : 0) + rounds.length;
    const thumbnail = thumbnailUrl(prescription, stills);
    // A ramp varies across the rounds of the group that governs it. Inside a
    // nested repeating group that is the pass modulo that group's round count,
    // so every outer column replays the whole sequence; an unnested ramp varies
    // across the table's rounds and is indexed by the column.
    const detailFor = (round: number, pass: number) => prescription.perRound[period ? pass % period : round - 1];

    return (
        <>
            {(groupNotes || groupRest) && (
                <tr className="break-inside-avoid">
                    <td
                        colSpan={span}
                        className="border border-gray-300 px-1.5 py-0.5 text-[10px] leading-tight text-gray-700"
                    >
                        {groupRest && <span className="mr-2 font-black uppercase tracking-widest not-italic">Rest {groupRest}</span>}
                        {groupNotes && <span className="italic" dangerouslySetInnerHTML={{ __html: marked.parseInline(groupNotes) as string }} />}
                    </td>
                    <td />
                </tr>
            )}
            <tr className={`break-inside-avoid align-top ${bothSides ? 'border-t-2 border-black' : ''}`}>
                {images && (
                    <td className="border border-gray-300 p-0.5">
                        {/* Eager: the sheet lives in a `display:none` container
                            until the print dialog opens, and a lazy image there
                            may never be fetched before the page is rasterised. */}
                        {thumbnail ? (
                            <img src={thumbnail} alt={prescription.name} className="h-9 w-9 shrink-0 rounded border border-gray-300 object-cover grayscale" />
                        ) : prescription.anatomyDemo?.motionId ? (
                            <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded border border-gray-400 font-mono text-[9px] font-bold">3D</span>
                        ) : null}
                    </td>
                )}
                <td className="border border-gray-300 px-1.5 py-1">
                    {bothSides && <strong className="block border-b border-gray-500 pb-1 text-[10px] uppercase">{BOTH_SIDES_FOLLOW}</strong>}
                    {sideLabel && <strong className="block border-b border-gray-500 pb-1 text-[10px] uppercase">{sideLabel}</strong>}
                    {groupMarkers.length ? <span className="block">{plainInstructionMarkers(groupMarkers, 'Group')}</span> : null}
                    {prescription.markers?.length ? <span className="block">{plainInstructionMarkers(prescription.markers, 'Exercise')}</span> : null}
                    <span className="font-bold leading-tight">{prescription.name}</span>
                    {inner > 1 && (
                        <span className="ml-1 whitespace-nowrap rounded-full border border-gray-500 px-1.5 text-[8px] font-black uppercase tracking-widest">
                            ×{inner} inside each round
                        </span>
                    )}
                </td>
                <td className="border border-gray-300 px-1.5 py-1 font-mono">
                    {prescription.uniform ? oneLine(prescription.perRound[0]) : <span className="text-gray-500">per round →</span>}
                </td>
                {rounds.map((round) => (
                    <td key={round} className="border border-gray-300 p-1 text-center align-middle">
                        {prescription.uniform ? (
                            <div className="flex items-center justify-center gap-1">
                                {Array.from({ length: inner }, (_, index) => (
                                    <span key={index} className="inline-block h-4 w-4 border border-gray-400" />
                                ))}
                            </div>
                        ) : (
                            // A ramp cell carries the prescription *and* a box, so
                            // every pass on the sheet is tickable, ramp or not —
                            // including each pass of a nested ramp.
                            Array.from({ length: inner }, (_, pass) => {
                                const detail = detailFor(round, pass);
                                return (
                                    <span key={pass} className="block font-mono text-[10px] font-bold">
                                        <span className="whitespace-nowrap">
                                            {detail?.reps ?? '—'}
                                            {detail?.load ? ` × ${detail.load}` : ''}
                                            <span className="ml-1 inline-block h-3 w-3 translate-y-[2px] border border-gray-400" />
                                        </span>
                                        {showRpe && detail?.rpe ? (
                                            <span className="block font-sans text-[8px] font-black uppercase tracking-widest text-gray-500">
                                                RPE {detail.rpe}
                                            </span>
                                        ) : null}
                                        {detail?.duration ? (
                                            <span className="block font-sans text-[8px] font-black uppercase tracking-widest text-gray-500">
                                                Hold {detail.duration}
                                            </span>
                                        ) : null}
                                    </span>
                                );
                            })
                        )}
                    </td>
                ))}
                <td className="pl-1.5 align-middle">
                    {margin && (
                        <span className="whitespace-nowrap text-[8px] font-black uppercase tracking-widest text-gray-500">
                            ← {margin}
                        </span>
                    )}
                </td>
            </tr>
            {prescription.notes && (
                <tr className="break-inside-avoid">
                    <td
                        colSpan={span}
                        className="border border-gray-300 px-1.5 py-0.5 text-[10px] italic leading-tight text-gray-600"
                        dangerouslySetInnerHTML={{ __html: marked.parse(prescription.notes) as string }}
                    />
                    <td />
                </tr>
            )}
        </>
    );
}
