/**
 * Adjusting the marks on a frame markup still (issue #81): which mark is under
 * the pointer, the handles a selected mark shows, and what dragging the mark or
 * a handle makes of it. Everything is in the still's own pixels; the caller
 * turns a finger's reach on screen into them.
 */
import { angleLabelAt, isMark, labelAreas, mapShape, markSize, markupFont, markupScale, type MarkedStill, type MarkupContext, type Point, type Shape, type Size } from './frameMarkup';

type TextShape = Extract<Shape, { tool: 'text' }>;
type BoxShape = Extract<Shape, { from: Point } | { tool: 'pen' }>;
/** Smaller than this, a label cannot be read on a phone in the sent image. */
const MIN_TEXT_SCALE = 0.75;
const MAX_TEXT_SCALE = 3;

const tenth = (value: number) => Math.round(value * 10) / 10;

/** Where a line from `from` towards `to` ends when it is kept vertical, horizontal or at 45°, whichever is nearest. */
export function snapLine(from: Point, to: Point): Point {
  const eighth = Math.PI / 4;
  const angle = Math.round(Math.atan2(to.y - from.y, to.x - from.x) / eighth) * eighth;
  const length = (to.x - from.x) * Math.cos(angle) + (to.y - from.y) * Math.sin(angle);
  return { x: tenth(from.x + length * Math.cos(angle)), y: tenth(from.y + length * Math.sin(angle)) };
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

/** What can be dragged to reshape a mark: a line's ends, an angle's points, a label's right edge, or the corners of the box round the rest. */
export function markHandles(context: MarkupContext, shape: Shape, still: MarkedStill): Point[] {
  switch (shape.tool) {
    case 'angle': return shape.points;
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
    case 'line': case 'arrow': {
      const fixed = handle === 0 ? shape.to : shape.from;
      return { ...shape, [handle === 0 ? 'from' : 'to']: snap ? snapLine(fixed, to) : to };
    }
    case 'text': {
      const width = textWidth(context, shape, still);
      const wider = 1 + (to.x - markHandles(context, shape, still)[0].x) / width;
      return { ...shape, scale: Math.min(MAX_TEXT_SCALE, Math.max(MIN_TEXT_SCALE, (shape.scale ?? 1) * wider)) };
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

/** Whether an adjusted mark can stay: not one squeezed to nothing, though a mark a smaller layout already shrank can still be changed. */
export const isAdjusted = (before: Shape, after: Shape, size: Size) => isMark(after, size) || !isMark(before, size);

export const moveMark = (shape: Shape, x: number, y: number) => mapShape(shape, point => ({ x: point.x + x, y: point.y + y }));

function toSegment(at: Point, from: Point, to: Point) {
  const x = to.x - from.x, y = to.y - from.y;
  const along = Math.max(0, Math.min(1, ((at.x - from.x) * x + (at.y - from.y) * y) / (x * x + y * y || 1)));
  return Math.hypot(at.x - from.x - along * x, at.y - from.y - along * y);
}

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
      if (shape.tool === 'angle') {
        const label = angleLabelAt(shape.points, font, labelAreas(still));
        lines.push(Math.max(0, Math.hypot(at.x - label.x, at.y - label.y) - font * 0.6));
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
