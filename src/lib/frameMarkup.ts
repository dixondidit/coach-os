/**
 * The drawing half of Coach OS's frame markup (issue #289): what the coach draws on
 * a still grabbed from a client's video, how it is drawn, undo and redo, and
 * the frame-stepping arithmetic of the player. Shapes stay as vectors in the
 * still's own pixel coordinates while he edits; `drawShapes` flattens them onto
 * the frame when the reply is sent. No DOM here beyond a 2D context, so the
 * rules are testable in Node.
 */

export type Point = { x: number; y: number };
export type MarkupTool = 'pen' | 'line' | 'arrow' | 'ellipse' | 'text';
export type Shape =
  | { tool: 'pen'; colour: string; points: Point[] }
  | { tool: 'line' | 'arrow' | 'ellipse'; colour: string; from: Point; to: Point }
  | { tool: 'text'; colour: string; at: Point; text: string };

/** High-contrast on gym footage, each drawn over a dark outline. */
export const MARKUP_COLOURS = [
  { name: 'Red', value: '#ff2d2d' },
  { name: 'Yellow', value: '#ffd60a' },
  { name: 'White', value: '#ffffff' },
] as const;

export const MARKUP_TOOLS: { tool: MarkupTool; label: string }[] = [
  { tool: 'pen', label: 'Freehand' },
  { tool: 'line', label: 'Line' },
  { tool: 'arrow', label: 'Arrow' },
  { tool: 'ellipse', label: 'Circle' },
  { tool: 'text', label: 'Text' },
];

/** The most stills one reply carries (ADR 0043). */
export const MARKUP_MAX_FRAMES = 4;

/** Stroke and text sizes scale with the still, so a mark reads the same on a 4K frame as on a 720p one. */
export function markupScale(size: { width: number; height: number }) {
  const short = Math.max(1, Math.min(size.width, size.height));
  const stroke = Math.max(2, Math.round(short / 150));
  return { stroke, outline: Math.max(1, Math.round(stroke / 2)), font: Math.max(14, Math.round(short / 14)) };
}

/** A line, arrow or circle shorter than this many pixels of the still is a stray click, not a mark. */
export function isMark(shape: Shape, size: { width: number; height: number }) {
  if (shape.tool === 'text') return shape.text.trim().length > 0;
  if (shape.tool === 'pen') return shape.points.length > 0;
  const minimum = markupScale(size).stroke * 1.5;
  return Math.hypot(shape.to.x - shape.from.x, shape.to.y - shape.from.y) >= minimum;
}

type Context = Pick<CanvasRenderingContext2D,
  'save' | 'restore' | 'beginPath' | 'moveTo' | 'lineTo' | 'stroke' | 'fill' | 'arc' | 'ellipse' | 'closePath' | 'strokeText' | 'fillText'
> & {
  strokeStyle: CanvasRenderingContext2D['strokeStyle'];
  fillStyle: CanvasRenderingContext2D['fillStyle'];
  lineWidth: number;
  lineCap: CanvasLineCap;
  lineJoin: CanvasLineJoin;
  font: string;
  textBaseline: CanvasTextBaseline;
};

const OUTLINE = 'rgba(0, 0, 0, 0.7)';

function path(context: Context, shape: Exclude<Shape, { tool: 'text' }>, head: number) {
  context.beginPath();
  if (shape.tool === 'pen') {
    const [first, ...rest] = shape.points;
    context.moveTo(first.x, first.y);
    // A single tap is a dot.
    if (!rest.length) context.lineTo(first.x + 0.01, first.y);
    for (const point of rest) context.lineTo(point.x, point.y);
    return;
  }
  if (shape.tool === 'ellipse') {
    const cx = (shape.from.x + shape.to.x) / 2;
    const cy = (shape.from.y + shape.to.y) / 2;
    context.ellipse(cx, cy, Math.abs(shape.to.x - shape.from.x) / 2, Math.abs(shape.to.y - shape.from.y) / 2, 0, 0, Math.PI * 2);
    return;
  }
  context.moveTo(shape.from.x, shape.from.y);
  context.lineTo(shape.to.x, shape.to.y);
  if (shape.tool === 'arrow') {
    const angle = Math.atan2(shape.to.y - shape.from.y, shape.to.x - shape.from.x);
    for (const side of [-1, 1]) {
      context.moveTo(shape.to.x, shape.to.y);
      context.lineTo(shape.to.x - head * Math.cos(angle + side * Math.PI / 6), shape.to.y - head * Math.sin(angle + side * Math.PI / 6));
    }
  }
}

/** Draw the shapes over whatever is already on the context (the grabbed frame), in order. */
export function drawShapes(context: Context, shapes: readonly Shape[], size: { width: number; height: number }) {
  const { stroke, outline, font } = markupScale(size);
  context.save();
  context.lineCap = 'round';
  context.lineJoin = 'round';
  for (const shape of shapes) {
    if (shape.tool === 'text') {
      context.font = `700 ${font}px system-ui, -apple-system, sans-serif`;
      context.textBaseline = 'middle';
      context.lineWidth = Math.max(2, Math.round(font / 6));
      context.strokeStyle = OUTLINE;
      context.strokeText(shape.text, shape.at.x, shape.at.y);
      context.fillStyle = shape.colour;
      context.fillText(shape.text, shape.at.x, shape.at.y);
      continue;
    }
    const head = stroke * 5;
    path(context, shape, head);
    context.strokeStyle = OUTLINE;
    context.lineWidth = stroke + outline * 2;
    context.stroke();
    path(context, shape, head);
    context.strokeStyle = shape.colour;
    context.lineWidth = stroke;
    context.stroke();
  }
  context.restore();
}

/** One still's marks with their undo and redo history. Clear is one more step, so it can be undone. */
export type MarkupHistory = { shapes: Shape[]; past: Shape[][]; future: Shape[][] };
export const emptyHistory = (shapes: Shape[] = []): MarkupHistory => ({ shapes, past: [], future: [] });
export function commitShapes(history: MarkupHistory, shapes: Shape[]): MarkupHistory {
  return { shapes, past: [...history.past, history.shapes], future: [] };
}
export function undoShapes(history: MarkupHistory): MarkupHistory {
  if (!history.past.length) return history;
  return { shapes: history.past[history.past.length - 1], past: history.past.slice(0, -1), future: [history.shapes, ...history.future] };
}
export function redoShapes(history: MarkupHistory): MarkupHistory {
  if (!history.future.length) return history;
  return { shapes: history.future[0], past: [...history.past, history.shapes], future: history.future.slice(1) };
}

/**
 * A compare still (issue #293): two pictures put together as one image, side by
 * side or stacked, drawn on and sent as one still. Each panel is a still grabbed
 * from the client's video or an Exercise's library demo still.
 */
export type CompareLayout = 'side' | 'stacked';
/** Where one panel sits in the compare still, and how much it was shrunk to fit. */
export type PanelPlacement = { x: number; y: number; width: number; height: number; scale: number };
type Size = { width: number; height: number };

/**
 * Side by side, both panels share the shorter panel's height; stacked, the
 * narrower panel's width. A panel is shrunk to fit, never enlarged, so the
 * client's frame keeps its own pixels unless the other picture is smaller.
 * A thin dark gap keeps the two apart.
 */
export function compareGeometry(panels: readonly Size[], layout: CompareLayout) {
  const side = layout === 'side';
  const common = Math.max(1, Math.min(...panels.map(panel => side ? panel.height : panel.width)));
  const gap = Math.max(2, Math.round(common / 120));
  const placements: PanelPlacement[] = [];
  let along = 0;
  for (const panel of panels) {
    const scale = common / Math.max(1, side ? panel.height : panel.width);
    const width = side ? Math.max(1, Math.round(panel.width * scale)) : common;
    const height = side ? common : Math.max(1, Math.round(panel.height * scale));
    placements.push(side ? { x: along, y: 0, width, height, scale } : { x: 0, y: along, width, height, scale });
    along += (side ? width : height) + gap;
  }
  along -= gap;
  return { width: side ? along : common, height: side ? common : along, placements };
}

/**
 * The size a compare still's marks are drawn for: its first panel, which is
 * always a grabbed frame (a demo goes last). Marks carried in from a frame
 * keep the size they had on it, shrunk only as far as the frame itself was,
 * and do not grow because two pictures now share the image.
 */
export function compareMarkSize(panels: readonly Size[], layout: CompareLayout): Size {
  return compareGeometry(panels, layout).placements[0];
}

/** The layout whose compare still is closer to square: phone footage (portrait) sits side by side, landscape stacks. */
export function defaultCompareLayout(panels: readonly Size[]): CompareLayout {
  const squareness = (layout: CompareLayout) => { const { width, height } = compareGeometry(panels, layout); return Math.abs(Math.log(width / height)); };
  return squareness('side') <= squareness('stacked') ? 'side' : 'stacked';
}

function mapShape(shape: Shape, move: (point: Point) => Point): Shape {
  if (shape.tool === 'pen') return { ...shape, points: shape.points.map(move) };
  if (shape.tool === 'text') return { ...shape, at: move(shape.at) };
  return { ...shape, from: move(shape.from), to: move(shape.to) };
}
const anchor = (shape: Shape) => shape.tool === 'pen' ? shape.points[0] : shape.tool === 'text' ? shape.at : shape.from;
/** A single still's marks carried into its panel of a compare still. */
export function placeShapes(shapes: readonly Shape[], placement: PanelPlacement) {
  return shapes.map(shape => mapShape(shape, point => ({ x: placement.x + point.x * placement.scale, y: placement.y + point.y * placement.scale })));
}

/**
 * The marks of a compare still after its layout changes. Each mark moves with
 * the panel it starts in (the nearest one, for a mark that starts in the gap),
 * so a circle round a knee stays round that knee.
 */
export function moveShapes(shapes: readonly Shape[], from: readonly PanelPlacement[], to: readonly PanelPlacement[]) {
  return shapes.map((shape) => {
    const start = anchor(shape);
    const distance = (placement: PanelPlacement) => Math.hypot(
      Math.max(placement.x - start.x, 0, start.x - (placement.x + placement.width)),
      Math.max(placement.y - start.y, 0, start.y - (placement.y + placement.height)),
    );
    const index = from.reduce((best, placement, position) => distance(placement) < distance(from[best]) ? position : best, 0);
    const before = from[index], after = to[index];
    return mapShape(shape, point => ({
      x: after.x + (point.x - before.x) / before.scale * after.scale,
      y: after.y + (point.y - before.y) / before.scale * after.scale,
    }));
  });
}

/** What a browser cannot tell us until the video plays a few frames: phone footage is usually 30 fps. */
export const DEFAULT_FRAME_SECONDS = 1 / 30;

/**
 * Where ← or → lands. A seek aims at the middle of the next or previous frame,
 * so rounding in the media clock never shows the same frame twice or skips one.
 */
export function stepTime(current: number, direction: -1 | 1, frameSeconds: number, duration: number) {
  const frame = Math.max(1e-3, frameSeconds);
  const index = Math.floor(current / frame + 1e-6) + direction;
  if (index <= 0) return 0;
  const target = (index + 0.5) * frame;
  return Number.isFinite(duration) && duration > 0 ? Math.min(target, Math.max(0, duration - frame / 2)) : target;
}

/** Frame rates phones and cameras record at; a measured rate within 3% of one is taken to be it. */
const STANDARD_RATES = [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 120, 240];

/**
 * The video's frame length from frames the browser presented while it played
 * (requestVideoFrameCallback): the mean gap between consecutive frames,
 * ignoring dropped frames and seeks, snapped to the nearest standard rate.
 * Containers round timestamps (WebM to the millisecond, so 30 fps reads as
 * gaps of 33 and 34 ms); unsnapped, ← / → would drift a frame every few dozen
 * steps. Null until there is a sample.
 */
export function frameSecondsFrom(samples: readonly { mediaTime: number; presentedFrames: number }[]) {
  const gaps: number[] = [];
  for (let index = 1; index < samples.length; index++) {
    const frames = samples[index].presentedFrames - samples[index - 1].presentedFrames;
    const gap = samples[index].mediaTime - samples[index - 1].mediaTime;
    if (frames === 1 && gap >= 1 / 250 && gap <= 1 / 5) gaps.push(gap);
  }
  if (!gaps.length) return null;
  // The mean, not the median: rounded timestamps average out to the true gap.
  const mean = gaps.reduce((sum, gap) => sum + gap, 0) / gaps.length;
  const measured = 1 / mean;
  const nearest = STANDARD_RATES.reduce((best, rate) => Math.abs(rate - measured) < Math.abs(best - measured) ? rate : best);
  return Math.abs(nearest - measured) / nearest <= 0.03 ? 1 / nearest : mean;
}

/** 0:01.23: minutes, seconds and hundredths, enough to tell frames apart. */
export function frameTimeLabel(seconds: number) {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const hundredths = Math.floor(safe * 100 + 1e-6);
  const minutes = Math.floor(hundredths / 6000);
  const rest = hundredths % 6000;
  return `${minutes}:${String(Math.floor(rest / 100)).padStart(2, '0')}.${String(rest % 100).padStart(2, '0')}`;
}

/**
 * Phone layout (issue #294). On the Mac a still's box on screen is the still's
 * own shape. On a phone the box is whatever space the layout leaves, and the
 * still is letterboxed inside it (object-fit: contain). Where the still sits
 * in its box: the box's corner and its scale, or the letterboxed picture.
 */
export type ScreenBox = { left: number; top: number; width: number; height: number };
export function stillInBox(box: ScreenBox, size: Size) {
  const scaleX = box.width / size.width, scaleY = box.height / size.height;
  // The same shape, give or take a rounded pixel: the still fills the box, as it always has on the Mac.
  if (Math.abs(scaleX - scaleY) <= 0.01 * Math.max(scaleX, scaleY)) return { left: box.left, top: box.top, scaleX, scaleY, fills: true };
  const scale = Math.min(scaleX, scaleY);
  return { left: box.left + (box.width - size.width * scale) / 2, top: box.top + (box.height - size.height * scale) / 2, scaleX: scale, scaleY: scale, fills: false };
}

/** The still pixel, to a tenth, under a point on screen. */
export function stillPoint(client: Point, box: ScreenBox, size: Size): Point {
  const fit = stillInBox(box, size);
  const round = (value: number) => Math.round(value * 10) / 10;
  if (fit.fills) return { x: round((client.x - box.left) * size.width / box.width), y: round((client.y - box.top) * size.height / box.height) };
  return { x: round((client.x - fit.left) / fit.scaleX), y: round((client.y - fit.top) / fit.scaleY) };
}

/** Pinch-zoom on a still (issue #294): a scale, and where the zoomed box's corner moved to, in screen pixels. */
export type Zoom = { scale: number; x: number; y: number };
export const NO_ZOOM: Zoom = { scale: 1, x: 0, y: 0 };
export const MAX_ZOOM = 5;

/**
 * Two fingers moved from `from` to `to`, measured from the box's unzoomed
 * corner: the zoom that keeps the picture under the fingers. Never smaller than
 * the box, and never panned off it.
 */
export function pinchZoom(start: Zoom, from: readonly [Point, Point], to: readonly [Point, Point], box: Size): Zoom {
  const distance = (pair: readonly [Point, Point]) => Math.hypot(pair[1].x - pair[0].x, pair[1].y - pair[0].y);
  const middle = (pair: readonly [Point, Point]) => ({ x: (pair[0].x + pair[1].x) / 2, y: (pair[0].y + pair[1].y) / 2 });
  const before = distance(from);
  const scale = Math.min(MAX_ZOOM, Math.max(1, before > 0 ? start.scale * distance(to) / before : start.scale));
  if (scale === 1) return NO_ZOOM;
  const [m0, m1] = [middle(from), middle(to)];
  // The picture point under the fingers when they landed stays under them.
  const held = { x: (m0.x - start.x) / start.scale, y: (m0.y - start.y) / start.scale };
  const clamp = (value: number, length: number) => Math.min(0, Math.max(length * (1 - scale), value));
  return { scale, x: clamp(m1.x - held.x * scale, box.width), y: clamp(m1.y - held.y * scale, box.height) };
}
