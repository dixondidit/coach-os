import { createContext, useContext, useId, useRef, useState, type ReactNode } from 'react';
import {
    DndContext,
    DragOverlay,
    KeyboardSensor,
    PointerSensor,
    useDraggable,
    useDroppable,
    useSensor,
    useSensors,
    type Active,
    type Announcements,
    type CollisionDetection,
    type DragEndEvent,
    type DragMoveEvent,
    type DragOverEvent,
    type DragStartEvent,
    type Over,
} from '@dnd-kit/core';
import { Ban, GripVertical } from 'lucide-react';
import type { InstructionMarkerDefinition } from '../../../../src/lib/instructionMarkers';
import {
    dropSourceName,
    planDrop,
    resolveDropTarget,
    type DropPlan,
    type DropSource,
    type DropTarget,
    type Prescription,
    type ProgramDay,
} from '../lib/programGroups';

/**
 * Drag and drop on the Build canvas (#284).
 *
 * Wrap the canvas and the Rail in `<BuildDragProvider>`. Inside it the canvas
 * shows a `DragGrip` on each row, circuit and block, its lists accept drops
 * through `useDropList`, and Rail cards drag through `RailDraggable`. This file
 * only measures where the pointer is; `planDrop` in programGroups.ts decides
 * what a drop does and whether it is allowed.
 */

/** The drop the coach is hovering, if any. */
export type DropHover = { target: DropTarget; plan: DropPlan };

type BuildDragState = {
    /** keyOf(path) of the canvas node being dragged. */
    activeKey: string | null;
    hover: DropHover | null;
    /** Counts applied drops, so the canvas can clear a selection whose paths moved. */
    dropCount: number;
};

const BuildDragContext = createContext<BuildDragState | null>(null);

/** The drag state, or null outside a provider (read-only canvases). */
export const useBuildDrag = () => useContext(BuildDragContext);

type DragData = { source: DropSource };
type ListData = { path: number[] };

const keyOf = (path: number[]) => path.join('.');
const sourceOf = (active: Active | null) => (active?.data.current as DragData | undefined)?.source ?? null;
const listPathOf = (over: Over | null) => (over?.data.current as ListData | undefined)?.path ?? null;
const isPrefix = (prefix: number[], path: number[]) => path.length >= prefix.length && prefix.every((v, i) => path[i] === v);
const samePath = (a: number[], b: number[]) => a.length === b.length && isPrefix(a, b);

/**
 * The deepest list under the point wins, so hovering a row inside a circuit
 * targets the circuit, and the gap beside it targets the block. A block only
 * ever targets the list of blocks, and nothing targets a list inside itself.
 */
const collisionDetection: CollisionDetection = ({ active, collisionRect, droppableContainers, droppableRects, pointerCoordinates }) => {
    const source = sourceOf(active);
    if (!source) return [];
    const draggingBlock = source.kind === 'node' && source.path.length === 1;
    const point = pointerCoordinates ?? { x: collisionRect.left + collisionRect.width / 2, y: collisionRect.top + collisionRect.height / 2 };
    let best: { container: (typeof droppableContainers)[number]; area: number } | null = null;
    for (const container of droppableContainers) {
        const path = (container.data.current as ListData | undefined)?.path;
        const rect = droppableRects.get(container.id);
        if (!path || !rect || container.disabled) continue;
        if (draggingBlock !== (path.length === 0)) continue;
        if (source.kind === 'node' && isPrefix(source.path, path)) continue;
        const inside = point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom;
        if (!draggingBlock && !inside) continue;
        const area = rect.width * rect.height;
        if (!best || area < best.area) best = { container, area };
    }
    return best ? [{ id: best.container.id, data: { droppableContainer: best.container, value: best.area } }] : [];
};

/**
 * Where the drop is aimed, in viewport coordinates like the rows it is
 * compared with: the pointer as last seen, or the dragged grip's centre when
 * the keyboard drives.
 */
function aimY(event: DragMoveEvent | DragOverEvent | DragEndEvent, pointerY: number | null): number | null {
    if (pointerY !== null) return pointerY;
    const rect = event.active.rect.current.translated;
    return rect ? rect.top + rect.height / 2 : null;
}

/** Vertical middles of a list's children, top to bottom, as rendered by `DropItem`s. */
function childMiddles(path: number[]): number[] {
    const list = document.querySelector(`[data-drop-list="${keyOf(path)}"]`);
    if (!list) return [];
    return Array.from(list.querySelectorAll(':scope > [data-drop-item]'), (item) => {
        const rect = item.getBoundingClientRect();
        return rect.top + rect.height / 2;
    });
}

const sameHover = (a: DropHover | null, b: DropHover | null) =>
    a === b || Boolean(a && b && samePath(a.target.parentPath, b.target.parentPath) && a.target.index === b.target.index
        && a.plan.ok === b.plan.ok && a.plan.label === b.plan.label);

export function BuildDragProvider({ day, onEdit, instructionMarkerDefinitions, children }: {
    /** The day on the canvas, or null when no day is open (drops do nothing). */
    day: ProgramDay | null;
    onEdit: (day: ProgramDay) => void;
    instructionMarkerDefinitions: InstructionMarkerDefinition[];
    children: ReactNode;
}) {
    const sensors = useSensors(
        useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
        useSensor(KeyboardSensor),
    );
    const [source, setSource] = useState<DropSource | null>(null);
    const [hover, setHover] = useState<DropHover | null>(null);
    const [dropCount, setDropCount] = useState(0);
    // Announcements read the latest hover without re-creating the context.
    const hoverRef = useRef<DropHover | null>(null);
    hoverRef.current = hover;
    // dnd-kit's delta counts scrolling, so follow the pointer itself.
    const pointerYRef = useRef<number | null>(null);
    const [trackPointer] = useState(() => (event: PointerEvent) => { pointerYRef.current = event.clientY; });

    const plan = (event: DragMoveEvent | DragOverEvent | DragEndEvent): DropHover | null => {
        const dragged = sourceOf(event.active);
        const listPath = listPathOf(event.over);
        const y = aimY(event, pointerYRef.current);
        if (!day || !dragged || !listPath || y === null) return null;
        const target = resolveDropTarget(listPath, childMiddles(listPath), y);
        return { target, plan: planDrop(day, dragged, target, { instructionMarkerDefinitions }) };
    };
    const start = ({ active, activatorEvent }: DragStartEvent) => {
        setSource(sourceOf(active));
        setHover(null);
        pointerYRef.current = activatorEvent instanceof PointerEvent ? activatorEvent.clientY : null;
        if (pointerYRef.current !== null) window.addEventListener('pointermove', trackPointer, { capture: true });
    };
    // onDragMove runs before dnd-kit updates `over`, and onDragOver after, so both re-plan.
    const aim = (event: DragMoveEvent | DragOverEvent) => {
        const next = plan(event);
        setHover((previous) => sameHover(previous, next) ? previous : next);
    };
    const finish = () => {
        window.removeEventListener('pointermove', trackPointer, { capture: true });
        pointerYRef.current = null;
        setSource(null);
        setHover(null);
    };
    const nameOf = (active: Active) => {
        const dragged = sourceOf(active);
        return day && dragged ? dropSourceName(day, dragged) : 'item';
    };
    const announcements: Announcements = {
        onDragStart: ({ active }) => `Picked up ${nameOf(active)}.`,
        onDragMove: () => {
            const current = hoverRef.current;
            if (!current) return undefined;
            return current.plan.ok ? current.plan.label : `${current.plan.label}: ${current.plan.reason}`;
        },
        onDragOver: () => undefined,
        onDragEnd: ({ active }) => `Dropped ${nameOf(active)}.`,
        onDragCancel: ({ active }) => `Put ${nameOf(active)} back.`,
    };

    const blocked = hover !== null && !hover.plan.ok;
    return (
        <DndContext
            sensors={sensors}
            collisionDetection={collisionDetection}
            accessibility={{ announcements }}
            onDragStart={start}
            onDragMove={aim}
            onDragOver={aim}
            onDragEnd={(event) => {
                const result = plan(event);
                finish();
                if (result?.plan.ok && result.plan.day !== day) {
                    onEdit(result.plan.day);
                    setDropCount((count) => count + 1);
                }
            }}
            onDragCancel={finish}
        >
            <BuildDragContext.Provider value={{ activeKey: source?.kind === 'node' ? keyOf(source.path) : null, hover, dropCount }}>
                {children}
            </BuildDragContext.Provider>
            <DragOverlay dropAnimation={null}>
                {source && day ? (
                    <span className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] font-semibold text-white shadow-lg ${blocked ? 'bg-red-700' : 'bg-coach-ink'}`}>
                        {blocked ? <Ban size={12} /> : <GripVertical size={12} />}
                        {dropSourceName(day, source)}
                    </span>
                ) : null}
            </DragOverlay>
        </DndContext>
    );
}

/**
 * The only handle that starts dragging a canvas node. It sits in the gutter
 * and shows on the hovered or focused row (see `.drag-grip` in global.css).
 */
export function DragGrip({ path, label, className = '' }: { path: number[]; label: string; className?: string }) {
    const source: DropSource = { kind: 'node', path };
    const { attributes, listeners, setNodeRef } = useDraggable({ id: `node:${keyOf(path)}`, data: { source } satisfies DragData });
    return (
        <button
            type="button"
            ref={setNodeRef}
            {...attributes}
            {...listeners}
            aria-label={`Drag ${label}`}
            title="Drag to move"
            className={`drag-grip cursor-grab touch-none rounded text-coach-faint hover:text-coach-ink focus-visible:outline-2 focus-visible:outline-coach-focus ${className}`}
        >
            <GripVertical size={14} />
        </button>
    );
}

/**
 * Make the list at `path` accept drops. Put `setNodeRef` on the whole block or
 * circuit (its header counts as "the start of this list") and spread
 * `listProps` on the element whose children are `DropItem`s. `hover` is set
 * while a drop is aimed at this list. A read-only canvas in the same provider
 * (the workout history preview) gets an inert id, so it never shadows the
 * editable canvas's lists.
 */
export function useDropList(path: number[], enabled: boolean) {
    const drag = useBuildDrag();
    const inertId = useId();
    const active = enabled && drag !== null;
    const { setNodeRef } = useDroppable({ id: active ? `list:${keyOf(path)}` : `inert:${inertId}`, data: { path } satisfies ListData, disabled: !active });
    const hover = active && drag.hover && samePath(drag.hover.target.parentPath, path) ? drag.hover : null;
    const listProps = active ? { 'data-drop-list': keyOf(path) } : {};
    return { setNodeRef, hover, listProps };
}

/**
 * The drop line between two children, labelled with what the drop does. A
 * refused drop is a red dashed line with the reason under it. Absolutely
 * placed, so showing it never moves the rows being measured.
 */
export function DropLine({ plan, at }: { plan: DropPlan; at: 'top' | 'bottom' }) {
    const tone = plan.ok ? 'bg-coach-accent' : 'bg-red-600';
    return (
        <div className={`pointer-events-none absolute inset-x-0 z-20 ${at === 'top' ? '-top-1' : '-bottom-1'}`}>
            <div className={`relative ${plan.ok ? `h-0.5 rounded ${tone}` : 'border-t-2 border-dashed border-red-600'}`}>
                <span className={`absolute -left-1 -top-[3px] h-2 w-2 rounded-full border-2 bg-coach-card ${plan.ok ? 'border-coach-accent' : 'border-red-600'}`} />
                <span className={`absolute -top-2.5 right-0 whitespace-nowrap rounded-full px-1.5 py-0.5 text-[9px] font-bold text-white ${tone}`}>{plan.label}</span>
            </div>
            {!plan.ok && (
                <p className="mt-1.5 rounded border border-red-200 bg-red-50 px-2 py-1 text-[10px] font-semibold text-red-800 shadow">{plan.reason}</p>
            )}
        </div>
    );
}

/**
 * A Rail card the coach can drag onto the canvas. The whole card is the
 * handle; its buttons still click, and keyboard users keep the + button.
 */
export function RailDraggable({ id, prescription, className, onClick, children }: {
    id: string;
    prescription: Prescription;
    className: string;
    onClick: () => void;
    children: ReactNode;
}) {
    const { listeners, setNodeRef, setActivatorNodeRef, isDragging } = useDraggable({
        id: `rail:${id}`,
        data: { source: { kind: 'rail', prescription } } satisfies DragData,
    });
    const ref = (node: HTMLDivElement | null) => { setNodeRef(node); setActivatorNodeRef(node); };
    return (
        <div ref={ref} {...listeners} onClick={onClick} className={`${className} ${isDragging ? 'opacity-40' : ''}`}>
            {children}
        </div>
    );
}
