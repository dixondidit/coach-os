/**
 * Adjusting the marks on a frame markup still (issue #81): which mark is under
 * the pointer, the handles a selected mark shows, and what dragging the mark or
 * a handle makes of it. Everything is in the still's own pixels; the caller
 * turns a finger's reach on screen into them.
 */
import { anchor, angleLabelAt, angleLabels, areaOf, compareGeometry, mapShape, markLength, markMinimum, markSize, markupFont, markupScale, pathParts, TOP_STILL, type CompareLayout, type ComparePanel, type MarkedStill, type MarkupContext, type PanelPlacement, type Point, type Shape, type Size, type TopStill } from './frameMarkup';

type TextShape = Extract<Shape, { tool: 'text' }>;
type BoxShape = Extract<Shape, { from: Point } | { tool: 'pen' }>;
/** Smaller than this, a label cannot be read on a phone in the sent image. */
const MIN_TEXT_SCALE = 0.75;
const MAX_TEXT_SCALE = 3;

const tenth = (value: number) => Math.round(value * 10) / 10;

/**
 * The point on the way from `from` to `to` where the picture ends, or `to` when it is in the picture.
 * A mark can start outside the picture; when nothing on the way ends inside, it is `otherwise`.
 */
function withinPicture(from: Point, to: Point, { width, height }: Size, otherwise: Point): Point {
  const share = (start: number, end: number, length: number) => end < 0 ? start / (start - end) : end > length ? (length - start) / (end - start) : 1;
  const part = Math.max(0, Math.min(share(from.x, to.x, width), share(from.y, to.y, height)));
  const end = { x: tenth(from.x + (to.x - from.x) * part), y: tenth(from.y + (to.y - from.y) * part) };
  return end.x >= 0 && end.x <= width && end.y >= 0 && end.y <= height ? end : otherwise;
}

/** Where a line from `from` towards `to` ends when it is kept vertical, horizontal or at 45°, whichever is nearest. */
export function snapLine(from: Point, to: Point, still: Size): Point {
  const eighth = Math.PI / 4;
  const angle = Math.round(Math.atan2(to.y - from.y, to.x - from.x) / eighth) * eighth;
  const length = (to.x - from.x) * Math.cos(angle) + (to.y - from.y) * Math.sin(angle);
  // Rounded first, or a line along the edge would end a hair outside the picture.
  return withinPicture(from, { x: tenth(from.x + length * Math.cos(angle)), y: tenth(from.y + length * Math.sin(angle)) }, still, to);
}

/** The corner opposite `from` of the square a drag to `to` makes: a spotlight is a circle, as wide as the drag's longer side. */
export function squareCorner(from: Point, to: Point, still: Size): Point {
  const side = Math.max(Math.abs(to.x - from.x), Math.abs(to.y - from.y));
  const corner = { x: from.x + (to.x < from.x ? -side : side), y: from.y + (to.y < from.y ? -side : side) };
  return withinPicture(from, corner, still, corner);
}

function textWidth(context: MarkupContext, shape: TextShape, still: MarkedStill) {
  context.font = markupFont(markupScale(markSize(still)).font * (shape.scale ?? 1));
  return context.measureText(shape.text).width;
}

/** Two opposite corners of the box round a mark. */
function boxOf(shape: BoxShape): { from: Point; to: Point } {
  if (shape.tool !== 'pen') return shape;
  const xs = shape.points.map(point => point.x), ys = shape.points.map(point => point.y);
  const low = (values: number[]) => values.reduce((a, b) => Math.min(a, b)), high = (values: number[]) => values.reduce((a, b) => Math.max(a, b));
  return { from: { x: low(xs), y: low(ys) }, to: { x: high(xs), y: high(ys) } };
}

/** What can be dragged to reshape a mark: a line's ends, an angle's or a path's points, a label's right edge, or the corners of the box round the rest. */
export function markHandles(context: MarkupContext, shape: Shape, still: MarkedStill): Point[] {
  switch (shape.tool) {
    case 'angle': case 'path': return shape.points;
    case 'line': case 'arrow': return [shape.from, shape.to];
    // A label can run past the edge; its handle stays in the picture.
    case 'text': return [{ x: Math.min(still.width, shape.at.x + textWidth(context, shape, still)), y: shape.at.y }];
    default: {
      const { from, to } = boxOf(shape);
      return [from, { x: to.x, y: from.y }, to, { x: from.x, y: to.y }];
    }
  }
}

/** The handle under the pointer, or -1. On a small mark handles reach less far, which leaves its middle to move it by. */
export function handleAt(context: MarkupContext, shape: Shape, at: Point, reach: number, still: MarkedStill) {
  const handles = markHandles(context, shape, still);
  const points = shape.tool === 'text' ? [shape.at, ...handles] : handles;
  const extent = (values: number[]) => Math.max(...values) - Math.min(...values);
  const length = Math.max(extent(points.map(point => point.x)), extent(points.map(point => point.y)));
  const grip = Math.min(reach, Math.max(reach, length) / 3);
  const distance = (point: Point) => Math.hypot(point.x - at.x, point.y - at.y);
  const nearest = handles.reduce((best, point, index) => distance(point) < distance(handles[best]) ? index : best, 0);
  return distance(handles[nearest]) <= grip ? nearest : -1;
}

/** A mark with one handle dragged to `to`. `snap` keeps a line or arrow vertical, horizontal or at 45°. */
export function reshapeMark(context: MarkupContext, shape: Shape, handle: number, to: Point, still: MarkedStill, snap: boolean): Shape {
  switch (shape.tool) {
    case 'angle': return { ...shape, points: shape.points.map((point, index) => index === handle ? to : point) };
    // The point is moved in the picture. The frame it was at stays.
    case 'path': return { ...shape, points: shape.points.map((point, index) => index === handle ? { ...point, ...to } : point) };
    case 'line': case 'arrow': {
      const fixed = handle === 0 ? shape.to : shape.from;
      return { ...shape, [handle === 0 ? 'from' : 'to']: snap ? snapLine(fixed, to, still) : to };
    }
    case 'text': {
      const width = textWidth(context, shape, still);
      const wider = 1 + (to.x - markHandles(context, shape, still)[0].x) / width;
      return { ...shape, scale: Math.min(MAX_TEXT_SCALE, Math.max(MIN_TEXT_SCALE, (shape.scale ?? 1) * wider)) };
    }
    case 'spotlight': {
      const corners = markHandles(context, shape, still);
      const fixed = corners[(handle + 2) % 4];
      return { ...shape, from: fixed, to: squareCorner(fixed, to, still) };
    }
    default: {
      const before = boxOf(shape);
      const after = { from: { ...before.from }, to: { ...before.to } };
      after[handle === 0 || handle === 3 ? 'from' : 'to'].x = to.x;
      after[handle === 0 || handle === 1 ? 'from' : 'to'].y = to.y;
      if (shape.tool !== 'pen') return { ...shape, ...after };
      // A dot has no size to change, so its handle moves it.
      if (before.from.x === before.to.x && before.from.y === before.to.y) return mapShape(shape, () => to);
      // A freehand line stretches with its box. One drawn dead straight has no width or height to stretch.
      const stretch = (value: number, axis: 'x' | 'y') => {
        const length = before.to[axis] - before.from[axis];
        return length ? after.from[axis] + (value - before.from[axis]) / length * (after.to[axis] - after.from[axis]) : value;
      };
      return mapShape(shape, point => ({ x: stretch(point.x, 'x'), y: stretch(point.y, 'y') }));
    }
  }
}

/** The points along what is drawn of a mark. */
function outline(shape: Exclude<Shape, TextShape>): readonly Point[] {
  if ('points' in shape) return shape.points;
  if (shape.tool === 'line' || shape.tool === 'arrow') return [shape.from, shape.to];
  const x = (shape.from.x + shape.to.x) / 2, y = (shape.from.y + shape.to.y) / 2;
  return Array.from({ length: 65 }, (_, index) => ({ x: x + (shape.to.x - x) * Math.cos(index * Math.PI / 32), y: y + (shape.to.y - y) * Math.sin(index * Math.PI / 32) }));
}

/** How much of the way from `from` to `to` is in the picture. */
function lengthWithin(from: Point, to: Point, { width, height }: Size) {
  let enter = 0, leave = 1;
  for (const [start, step, length] of [[from.x, to.x - from.x, width], [from.y, to.y - from.y, height]]) {
    if (!step) { if (start < 0 || start > length) return 0; continue; }
    const [low, high] = [-start / step, (length - start) / step].sort((a, b) => a - b);
    enter = Math.max(enter, low); leave = Math.min(leave, high);
  }
  return Math.max(0, leave - enter) * Math.hypot(to.x - from.x, to.y - from.y);
}

/** How much of a mark's line can be seen. A dot has no length, and a label no line. */
const seenLength = (shape: Shape, still: Size) => shape.tool === 'text' ? Infinity
  : outline(shape).reduce((sum, point, index, points) => sum + (index ? lengthWithin(points[index - 1], point, still) : 0), 0);

/**
 * Whether a reshaped mark is still one, with enough of it in the picture to see and pick up again.
 * One that was already smaller than the usual minimum can lose up to half of what it has left.
 */
export function isAdjusted(before: Shape, after: Shape, still: MarkedStill) {
  // Its ends show even where it has no length, and the point in hand stays in the picture.
  if (after.tool === 'path') return true;
  const minimum = markMinimum(after, markSize(still));
  return markLength(after) >= Math.min(minimum, markLength(before) / 2) && seenLength(after, still) >= Math.min(minimum, seenLength(before, still) / 2);
}

/** Whether a move leaves some of a mark in the picture. Near an edge, a line can be picked up by a part already outside it. */
export function isMoved(before: Shape, after: Shape, still: Size) {
  // A path whose point never moved has no length, but its ends show.
  const shows = (shape: Shape) => seenLength(shape, still) > 0 || (shape.tool === 'path' && shape.points.some(({ x, y }) => x >= 0 && x <= still.width && y >= 0 && y <= still.height));
  return shows(after) || !shows(before);
}

export const moveMark = (shape: Shape, x: number, y: number) => mapShape(shape, point => ({ x: point.x + x, y: point.y + y }));

function toSegment(at: Point, from: Point, to: Point) {
  const x = to.x - from.x, y = to.y - from.y;
  const along = Math.max(0, Math.min(1, ((at.x - from.x) * x + (at.y - from.y) * y) / (x * x + y * y || 1)));
  return Math.hypot(at.x - from.x - along * x, at.y - from.y - along * y);
}

const partsOf = (context: MarkupContext, shape: Extract<Shape, { tool: 'path' }>, still: MarkedStill) => pathParts(context, shape, markupScale(markSize(still)).stroke, angleLabels(still));
/** The middle and size of each end of a path, and of its name. */
const pathBoxes = ({ ends, names }: ReturnType<typeof pathParts>) => [...ends.map(({ at, radius }) => ({ ...at, width: radius * 2, height: radius * 2 })), ...names.map(({ x, y, width, font }) => ({ x, y, width, height: font }))];

/** How far a point is from what is drawn of a mark. */
function distanceTo(context: MarkupContext, shape: Shape, at: Point, still: MarkedStill) {
  const { font } = markupScale(markSize(still));
  switch (shape.tool) {
    case 'line': case 'arrow': return toSegment(at, shape.from, shape.to);
    case 'text': {
      const over = Math.max(shape.at.x - at.x, 0, at.x - shape.at.x - textWidth(context, shape, still));
      return Math.hypot(over, Math.max(0, Math.abs(at.y - shape.at.y) - font * (shape.scale ?? 1) / 2));
    }
    case 'ellipse': case 'spotlight': {
      const middle = { x: (shape.from.x + shape.to.x) / 2, y: (shape.from.y + shape.to.y) / 2 };
      const across = Math.max(0.1, Math.abs(shape.to.x - shape.from.x) / 2), down = Math.max(0.1, Math.abs(shape.to.y - shape.from.y) / 2);
      const angle = Math.atan2((at.y - middle.y) / down, (at.x - middle.x) / across);
      return Math.hypot(at.x - middle.x - across * Math.cos(angle), at.y - middle.y - down * Math.sin(angle));
    }
    default: {
      const lines = shape.points.map((point, index) => toSegment(at, shape.points[Math.max(0, index - 1)], point));
      if (shape.tool === 'path') {
        const parts = partsOf(context, shape, still);
        if (parts.guide) lines.push(toSegment(at, ...parts.guide));
        // With its line carried out of the picture, a name may be all there is to pick it up by.
        for (const box of pathBoxes(parts)) lines.push(Math.hypot(Math.max(0, Math.abs(at.x - box.x) - box.width / 2), Math.max(0, Math.abs(at.y - box.y) - box.height / 2)));
      }
      if (shape.tool === 'angle') {
        const labels = angleLabels(still);
        const label = angleLabelAt(shape.points, labels);
        lines.push(Math.max(0, Math.hypot(at.x - label.x, at.y - label.y) - labels.font * 0.6));
      }
      return lines.reduce((a, b) => Math.min(a, b));
    }
  }
}

/** The index of the mark under the pointer: the nearest one drawn within reach, else the smallest circle round it. Null when there is none. */
export function markAt(context: MarkupContext, shapes: readonly Shape[], at: Point, reach: number, still: MarkedStill): number | null {
  let found: number | null = null, best = reach;
  for (const [index, shape] of shapes.entries()) {
    const distance = distanceTo(context, shape, at, still);
    // Of two as near, the one on top.
    if (distance <= best) { best = distance; found = index; }
  }
  if (found !== null) return found;
  best = Infinity;
  for (const [index, shape] of shapes.entries()) {
    if (shape.tool !== 'ellipse' && shape.tool !== 'spotlight') continue;
    const across = Math.abs(shape.to.x - shape.from.x) / 2, down = Math.abs(shape.to.y - shape.from.y) / 2;
    const inside = Math.hypot((at.x - (shape.from.x + shape.to.x) / 2) / across, (at.y - (shape.from.y + shape.to.y) / 2) / down) <= 1;
    if (inside && across * down <= best) { best = across * down; found = index; }
  }
  return found;
}

/** Whether any of a mark shows in the picture, an angle's degrees and all a path draws included, or any of its line in one `area` of it. */
export function isSeen(context: MarkupContext, shape: Shape, still: MarkedStill, only?: Point & Size) {
  const area = only ?? { x: 0, y: 0, width: still.width, height: still.height };
  if (!only && shape.tool === 'angle' && shape.points.length === 3) {
    const labels = angleLabels(still), { x, y } = angleLabelAt(shape.points, labels);
    if (Math.abs(x - area.width / 2) < area.width / 2 + labels.font && Math.abs(y - area.height / 2) < area.height / 2 + labels.font / 2) return true;
  }
  if (!only && shape.tool === 'path') {
    const parts = partsOf(context, shape, still), { guide } = parts;
    if (pathBoxes(parts).some(({ x, y, width, height }) => Math.abs(x - area.width / 2) < (area.width + width) / 2 && Math.abs(y - area.height / 2) < (area.height + height) / 2)) return true;
    if (guide && lengthWithin(...guide, area) > 0) return true;
  }
  const mark = moveMark(shape, -area.x, -area.y);
  if (mark.tool === 'text') {
    const half = markupScale(markSize(still)).font * (mark.scale ?? 1) / 2;
    return mark.at.x < area.width && mark.at.x + textWidth(context, mark, still) > 0 && mark.at.y + half > 0 && mark.at.y - half < area.height;
  }
  // A line just past the edge still shows some of its width. A spotlight has no line.
  const edge = only || mark.tool === 'spotlight' ? 0 : markupScale(markSize(still)).stroke / 2;
  const box = { width: area.width + edge * 2, height: area.height + edge * 2 }, inBox = moveMark(mark, edge, edge) as typeof mark;
  return seenLength(inBox, box) > 0 || outline(inBox).some(({ x, y }) => x >= 0 && x <= box.width && y >= 0 && y <= box.height);
}

export type CompareStill = Size & { compare: { layout: CompareLayout; panels: readonly ComparePanel[] } };
const placementsOf = ({ compare }: CompareStill) => compareGeometry(compare.panels, compare.layout).placements;

/**
 * A compare still's marks after its layout changes or the top still of an
 * overlay is adjusted (issue #86). Each mark stays on its own picture, so a
 * circle round a knee stays round that knee, moved, resized or flipped with it.
 * With the pictures apart, a mark none of which is on its own one goes by its
 * place: a tab opened before overlays moves a mark and leaves its old owner.
 */
export function carryShapes(context: MarkupContext, shapes: readonly Shape[], before: CompareStill, after: CompareStill): Shape[] {
  const [from, to] = [placementsOf(before), placementsOf(after)];
  const [wasOver, isOver] = [before, after].map(still => still.compare.layout === 'overlay');
  const carry = (shape: Shape, index: number): Shape => {
    const start = from[index], end = to[index];
    const place = ({ x, y }: Point): Point => {
      const across = (start.flip ? start.x + start.width - x : x - start.x) / start.scale;
      return { x: end.flip ? end.x + end.width - across * end.scale : end.x + across * end.scale, y: end.y + (y - start.y) / start.scale * end.scale };
    };
    // Mirrored writing still runs to the right, so a label on the second still keeps its middle where it was.
    if (shape.tool !== 'text' || !index || !(wasOver || isOver)) return mapShape(shape, place);
    const middle = place({ x: shape.at.x + textWidth(context, shape, before) / 2, y: shape.at.y });
    return { ...shape, at: { x: middle.x - textWidth(context, shape, after) / 2, y: middle.y } };
  };
  return shapes.map(({ panel, ...mark }) => {
    const own = panel !== undefined && (wasOver || isSeen(context, mark, before, from[panel])) ? panel : null;
    const index = own ?? (wasOver ? 0 : areaOf(anchor(mark), from) as 0 | 1);
    return { ...carry(mark, index), panel: index };
  });
}

/**
 * A mark the coach has just moved or reshaped by hand. With the pictures apart,
 * its new place says whose it is. In an overlay it stays with its still, unless
 * none of it is on the second still any more. Then it is the first still's: it
 * could otherwise be carried out of sight with a picture it is not on.
 */
export function placedByHand(context: MarkupContext, { panel, ...mark }: Shape, still: MarkedStill): Shape {
  if (still.compare?.layout !== 'overlay') return mark;
  return { ...mark, panel: panel && isSeen(context, mark, still, placementsOf(still as CompareStill)[1]) ? 1 : 0 };
}

const MIN_TOP_SCALE = 0.2;
const MAX_TOP_SCALE = 5;
/** The top still moved. Its middle stays in the picture, so there is always some of it to take hold of. */
export function moveTop(top: TopStill, x: number, y: number, { width, height }: Size): TopStill {
  const within = (value: number, length: number) => Math.max(-length / 2, Math.min(length / 2, value));
  return { ...top, x: within(top.x + x, width), y: within(top.y + y, height) };
}
const corners = ({ x, y, width, height }: PanelPlacement): Point[] => [{ x, y }, { x: x + width, y }, { x: x + width, y: y + height }, { x, y: y + height }];
/** The top still's corners, brought `inset` inside the picture where they are outside it. */
export function topHandles(still: CompareStill, inset: number): Point[] {
  const within = (value: number, length: number) => Math.max(inset, Math.min(length - inset, value));
  return corners(placementsOf(still)[1]).map(({ x, y }) => ({ x: within(x, still.width), y: within(y, still.height) }));
}
/** The top still resized about its middle, by a drag of one corner. */
export function resizeTop(still: CompareStill, corner: number, x: number, y: number): TopStill {
  const top = still.compare.panels[1].top ?? TOP_STILL;
  const placed = placementsOf(still)[1];
  const at = corners(placed)[corner];
  const arm = { x: at.x - placed.x - placed.width / 2, y: at.y - placed.y - placed.height / 2 };
  const grown = 1 + (x * arm.x + y * arm.y) / (arm.x ** 2 + arm.y ** 2);
  return { ...top, scale: Math.max(MIN_TOP_SCALE, Math.min(MAX_TOP_SCALE, top.scale * grown)) };
}

/** The handles of the selected mark, on the coach's screen only. */
export function drawHandles(context: MarkupContext, handles: readonly Point[], radius: number) {
  context.save();
  context.fillStyle = '#ffffff';
  context.strokeStyle = '#1463ff';
  context.lineWidth = radius / 3;
  for (const point of handles) {
    context.beginPath();
    context.arc(point.x, point.y, radius, 0, Math.PI * 2);
    context.fill();
    context.stroke();
  }
  context.restore();
}
