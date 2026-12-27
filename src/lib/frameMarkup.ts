/**
 * The drawing half of Coach OS's frame markup (issue #289): what the coach draws on
 * a still grabbed from a client's video, how it is drawn, undo and redo, and
 * the frame-stepping arithmetic of the player. Shapes stay as vectors in the
 * still's own pixel coordinates while he edits; `drawShapes` flattens them onto
 * the frame when the reply is sent. No DOM here beyond a 2D context, so the
 * rules are testable in Node.
 */
import type { VideoMarks } from './videoMarks';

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

/** Which frame of the video shows at a time. */
export const frameAt = (time: number, frameSeconds: number) => Math.floor(time / frameSeconds + 1e-6);
/**
 * The video's last frame, and a time inside it. Sound often runs a little past
 * the picture, so less than half a frame left over at the end is not a frame.
 */
export function lastFrame(frameSeconds: number, duration: number) {
  if (!Number.isFinite(duration) || duration <= 0) return { index: Infinity, time: Infinity };
  const index = Math.max(0, Math.round(duration / frameSeconds) - 1);
  return { index, time: Math.min((index + 0.5) * frameSeconds, (index * frameSeconds + duration) / 2) };
}

/**
 * Where a move of `frames` frames lands: ← and → move one. A seek aims at the
 * middle of the target frame, so rounding in the media clock never shows the
 * same frame twice or skips one. It stops on the first and last frames.
 */
export function stepTime(current: number, frames: number, frameSeconds: number, duration: number) {
  const frame = Math.max(1e-3, frameSeconds);
  const last = lastFrame(frame, duration);
  // A video that played out rests at its duration, past the last frame it still shows.
  const index = Math.min(frameAt(current, frame), last.index) + frames;
  if (index <= 0) return 0;
  return index >= last.index ? last.time : (index + 0.5) * frame;
}

/** Where a jump of `seconds` lands: the nearest whole number of frames, at least one. */
export function jumpTime(current: number, seconds: number, frameSeconds: number, duration: number) {
  const frames = Math.max(1, Math.round(Math.abs(seconds) / Math.max(1e-3, frameSeconds)));
  return stepTime(current, Math.sign(seconds) * frames, frameSeconds, duration);
}

/** Playback speeds, slowest first (issue #80). */
export const MARKUP_RATES = [0.1, 0.25, 0.5, 1, 2] as const;
export function nextRate(rate: number, direction: -1 | 1) {
  const index = MARKUP_RATES.findIndex(value => value === rate) + direction;
  return MARKUP_RATES[Math.min(MARKUP_RATES.length - 1, Math.max(0, index))];
}

/**
 * The section of the video that repeats (issue #80). An edge is the time of a
 * frame the coach saw, and both of those frames play. An edge not set yet is
 * that end of the video.
 */
export type MarkupLoop = { start: number | null; end: number | null; on: boolean };
export const NO_LOOP: MarkupLoop = { start: null, end: null, on: false };

/**
 * The loop a video opens with: its movement marks (issue #78), off until asked
 * for. A mark past the end of the video is no edge.
 */
export function marksLoop(marks: Pick<VideoMarks, 'startMs' | 'endMs'> | null | undefined, duration: number): MarkupLoop {
  const start = marks?.startMs == null ? null : marks.startMs / 1000;
  if (start === null || start >= duration) return NO_LOOP;
  // Rounded as the mark was, so one set where the video ends is kept.
  const end = marks?.endMs == null || marks.endMs > Math.round(duration * 1000) ? null : marks.endMs / 1000;
  return { start, end, on: false };
}

/** Set one edge. An edge on the wrong side of the new one is dropped. The loop turns on once both are set. */
export function setLoopEdge(loop: MarkupLoop, edge: 'start' | 'end', time: number, frameSeconds: number): MarkupLoop {
  const next = { ...loop, [edge]: time };
  if (next.start !== null && next.end !== null && next.end - next.start < frameSeconds / 2) next[edge === 'start' ? 'end' : 'start'] = null;
  return { ...next, on: next.start !== null && next.end !== null };
}

export function loopRange(loop: MarkupLoop, duration: number) {
  return { start: loop.start ?? 0, end: loop.end ?? duration };
}

/** The loop's first and last frames. */
export function loopFrames(loop: MarkupLoop, frameSeconds: number, duration: number) {
  const { start, end } = loopRange(loop, duration);
  const { index } = lastFrame(frameSeconds, duration);
  return { first: Math.min(frameAt(start, frameSeconds), index), last: Math.min(frameAt(end, frameSeconds), index) };
}

/** The frame on screen, as the browser reported it, and how long it has been there. */
export type ShownFrame = { mediaTime: number; forMs: number };
/**
 * Whether playback has shown the loop's last frame and should go back to its
 * start. The video's clock can read a whole frame behind the picture, so the
 * frame on screen decides. It goes back a quarter of the last frame's time
 * early, or two display refreshes if that is longer, so the next frame does not
 * appear; the last one stays up until the seek lands. The clock decides only
 * while the browser has reported no frame.
 */
export function loopDone(current: number, shown: ShownFrame | null, last: number, frameSeconds: number, rate: number) {
  const refresh = 1 / 60;
  if (!shown) return current + Math.min(frameSeconds / 2, rate * refresh) >= (last + 1) * frameSeconds;
  const lasts = frameSeconds / rate;
  const index = Math.round(shown.mediaTime / frameSeconds);
  return index > last || (index === last && shown.forMs / 1000 >= lasts - Math.max(lasts / 4, 2 * refresh));
}

/** The still ↑ or ↓ opens. From the video, either opens the first. */
export function nextStill(times: readonly number[], view: 'video' | number, direction: -1 | 1): number | null {
  if (!times.length) return null;
  const index = view === 'video' ? 0 : times.indexOf(view) + direction;
  return times[Math.min(times.length - 1, Math.max(0, index))];
}

export type MarkupHotkey =
  | { kind: 'play' | 'grab' | 'video' | 'help' | 'loop' }
  | { kind: 'step' | 'still' | 'rate'; direction: -1 | 1 }
  | { kind: 'jump'; seconds: number }
  | { kind: 'loopSet' | 'loopGo'; edge: 'start' | 'end' }
  | { kind: 'tool'; index: number };

/**
 * Frame markup's shortcuts (issue #80), from a keydown's `key`, whether Shift is
 * held, and whether Cmd, Ctrl or Alt is (any of them leaves the key to the
 * browser, as in live sessions). Shift counts only where it is part of the
 * shortcut; a digit or symbol is told by its character, however it is typed.
 */
export function markupHotkey(key: string, shift: boolean, modified: boolean): MarkupHotkey | null {
  if (modified) return null;
  switch (key) {
    case '?': return { kind: 'help' };
    case '[': return { kind: 'rate', direction: -1 };
    case ']': return { kind: 'rate', direction: 1 };
    case 'ArrowLeft': return shift ? { kind: 'jump', seconds: -0.5 } : { kind: 'step', direction: -1 };
    case 'ArrowRight': return shift ? { kind: 'jump', seconds: 0.5 } : { kind: 'step', direction: 1 };
  }
  if (/^[1-9]$/.test(key)) return { kind: 'tool', index: Number(key) - 1 };
  const letter = key.toLowerCase();
  if (letter === 'i' || letter === 'o') return { kind: shift ? 'loopGo' : 'loopSet', edge: letter === 'i' ? 'start' : 'end' };
  if (shift) return null;
  switch (letter) {
    case ' ': case 'k': return { kind: 'play' };
    case 'j': return { kind: 'jump', seconds: -2 };
    case 'l': return { kind: 'jump', seconds: 2 };
    case 'p': return { kind: 'loop' };
    case 'g': return { kind: 'grab' };
    case 'v': return { kind: 'video' };
    case 'arrowup': return { kind: 'still', direction: -1 };
    case 'arrowdown': return { kind: 'still', direction: 1 };
    default: return null;
  }
}

type ShortcutGroup = { heading: string; video?: true; shortcuts: readonly { keys: readonly string[]; label: string }[] };
/** What the ? overlay lists. A `video` group is left out when the stills come from a live call. */
export const MARKUP_SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
  { heading: 'Playback', video: true, shortcuts: [
    { keys: ['Space', 'K'], label: 'Play or pause' },
    { keys: ['←', '→'], label: 'Back or forward one frame' },
    { keys: ['⇧←', '⇧→'], label: 'Back or forward half a second' },
    { keys: ['J', 'L'], label: 'Back or forward two seconds' },
    { keys: ['[', ']'], label: 'Slower or faster' },
  ] },
  { heading: 'Loop', video: true, shortcuts: [
    { keys: ['I', 'O'], label: 'Set the loop start or end' },
    { keys: ['⇧I', '⇧O'], label: 'Go to the loop start or end' },
    { keys: ['P'], label: 'Loop on or off' },
  ] },
  { heading: 'Grab', video: true, shortcuts: [
    { keys: ['G'], label: 'Grab the frame shown' },
  ] },
  { heading: 'Stills', shortcuts: [
    { keys: ['↑', '↓'], label: 'Previous or next still' },
    { keys: ['V'], label: 'Back to the video or grabbed frames' },
    { keys: ['1–9'], label: 'Choose a drawing tool on a still' },
    { keys: ['⌘Z', '⇧⌘Z'], label: 'Undo or redo a drawing' },
  ] },
  { heading: 'Help', shortcuts: [
    { keys: ['?'], label: 'Show or hide this list' },
  ] },
];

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
