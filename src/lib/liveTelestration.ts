/**
 * Live telestration geometry (#582). Marks are held in the video frame's own
 * coordinates scaled to 0..1 (see `LiveShape` in `realtimeProtocol.ts`). Each
 * screen shows the frame at its own size and fit, so each end maps marks
 * through `frameRect`, the place the whole frame occupies inside its `<video>`
 * box: letterboxed for `object-fit: contain`, overflowing for `cover`.
 */

import { drawShapes, type Point } from './frameMarkup';
import type { LiveShape } from './realtimeProtocol';

export type Size = { width: number; height: number };
/** Pixels, from the video element's top-left corner. */
export type FrameRect = { left: number; top: number; width: number; height: number };
export type VideoFit = 'contain' | 'cover';

/** Where the whole frame sits in an element of `box` size showing it with `fit`. Null until both have a size. */
export function frameRect(box: Size, frame: Size, fit: VideoFit): FrameRect | null {
  if (!(box.width > 0 && box.height > 0 && frame.width > 0 && frame.height > 0)) return null;
  const scales = [box.width / frame.width, box.height / frame.height];
  const scale = fit === 'contain' ? Math.min(...scales) : Math.max(...scales);
  const width = frame.width * scale;
  const height = frame.height * scale;
  return { left: (box.width - width) / 2, top: (box.height - height) / 2, width, height };
}

/** A point on the element as a 0..1 point of the frame; a point in the letterbox clamps to the frame's edge. */
export function toFrame(point: Point, rect: FrameRect): Point {
  const clamp = (value: number) => Math.min(1, Math.max(0, value));
  return { x: clamp((point.x - rect.left) / rect.width), y: clamp((point.y - rect.top) / rect.height) };
}

/** A 0..1 point of the frame as a point on the element. */
export function toElement(point: Point, rect: FrameRect): Point {
  return { x: rect.left + point.x * rect.width, y: rect.top + point.y * rect.height };
}

function mapShape(shape: LiveShape, move: (point: Point) => Point): LiveShape {
  return shape.tool === 'pen' ? { ...shape, points: shape.points.map(move) } : { ...shape, from: move(shape.from), to: move(shape.to) };
}

/**
 * Draws 0..1 marks onto a context the size of the element, scaled by `pixelRatio`.
 * Strokes are sized by the frame as shown, so a mark reads the same on a phone as in the Cockpit.
 */
export function drawLiveShapes(context: Parameters<typeof drawShapes>[0], shapes: readonly LiveShape[], rect: FrameRect, pixelRatio = 1) {
  const scaled = { left: rect.left * pixelRatio, top: rect.top * pixelRatio, width: rect.width * pixelRatio, height: rect.height * pixelRatio };
  drawShapes(context, shapes.map((shape) => mapShape(shape, (point) => toElement(point, scaled))), scaled);
}

/** Whether a finished line, arrow or circle is long enough to be meant; a tap is not a mark. Freehand always counts. */
export function isLiveMark(shape: LiveShape, rect: FrameRect): boolean {
  if (shape.tool === 'pen') return shape.points.length > 0;
  return Math.hypot((shape.to.x - shape.from.x) * rect.width, (shape.to.y - shape.from.y) * rect.height) >= 6;
}
