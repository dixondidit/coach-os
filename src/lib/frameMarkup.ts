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
/** Where the traced point was in one frame of the client's video, and that frame's time. */
export type PathPoint = Point & { timeMs: number };
/**
 * `panel` is which of a compare still's two pictures a mark belongs to, kept
 * once its still has joined another or changed layout. Without one, its place
 * says: in an overlay the first, otherwise the picture it starts in or is
 * nearest to.
 */
export type Shape = { panel?: 0 | 1 } & (
  | { tool: 'pen'; colour: string; points: Point[] }
  | { tool: 'line' | 'arrow' | 'ellipse'; colour: string; from: Point; to: Point }
  /** `scale` is the label's size against the usual one; labels in older drafts have none. */
  | { tool: 'text'; colour: string; at: Point; text: string; scale?: number }
  /** Three points, the measured one in the middle. Fewer while it is being placed. */
  | { tool: 'angle'; colour: string; points: Point[] }
  /** A circle with everything outside it dimmed. */
  | { tool: 'spotlight'; colour: string; from: Point; to: Point }
  /** How one point travelled (issue #87), traced on the video, in time order. `drift` adds a vertical line through its start. */
  | { tool: 'path'; colour: string; points: PathPoint[]; drift?: boolean }
);
type PathShape = Extract<Shape, { tool: 'path' }>;
/** What the coach can hold: a tool for each kind of mark drawn on a still, and Select, which adjusts the marks already there. A path starts from the video instead. */
export type MarkupTool = Exclude<Shape['tool'], 'path'> | 'select';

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
  // Number keys choose by position, so a new tool goes at the end.
  { tool: 'select', label: 'Select' },
  { tool: 'angle', label: 'Angle' },
  { tool: 'spotlight', label: 'Spotlight' },
];

/** The most stills one reply carries (ADR 0043). */
export const MARKUP_MAX_FRAMES = 4;

/** Stroke and text sizes scale with the still, so a mark reads the same on a 4K frame as on a 720p one. */
export function markupScale(size: { width: number; height: number }) {
  const short = Math.max(1, Math.min(size.width, size.height));
  const stroke = Math.max(2, Math.round(short / 150));
  return { stroke, outline: Math.max(1, Math.round(stroke / 2)), font: Math.max(14, Math.round(short / 14)) };
}

/** Two points of an angle closer than this are one click made twice. */
export const anglePointGap = (size: { width: number; height: number }) => markupScale(size).stroke * 4;

/** How long a mark is where it is shortest: a line's length, an angle's shorter side, a spotlight's width. Freehand, text and a path count at any size. */
export function markLength(shape: Shape) {
  switch (shape.tool) {
    case 'text': case 'pen': case 'path': return Infinity;
    case 'angle': {
      const [first, middle, last] = shape.points;
      return shape.points.length === 3 ? Math.min(...[first, last].map(point => Math.hypot(point.x - middle.x, point.y - middle.y))) : 0;
    }
    case 'spotlight': return Math.min(Math.abs(shape.to.x - shape.from.x), Math.abs(shape.to.y - shape.from.y));
    default: return Math.hypot(shape.to.x - shape.from.x, shape.to.y - shape.from.y);
  }
}

/** A line, arrow or circle shorter than this many pixels of the still is a stray click, not a mark. */
export const markMinimum = (shape: Shape, size: { width: number; height: number }) => shape.tool === 'angle' ? anglePointGap(size) : markupScale(size).stroke * 1.5;

export function isMark(shape: Shape, size: { width: number; height: number }) {
  if (shape.tool === 'text') return shape.text.trim().length > 0;
  if (shape.tool === 'pen') return shape.points.length > 0;
  if (shape.tool === 'path') return shape.points.length > 1;
  return markLength(shape) >= markMinimum(shape, size);
}

/** The degrees at the middle of three points, 0 to 180, as they lie in the picture. */
export function angleDegrees([first, middle, last]: readonly Point[]) {
  const a = { x: first.x - middle.x, y: first.y - middle.y }, b = { x: last.x - middle.x, y: last.y - middle.y };
  return Math.atan2(Math.abs(a.x * b.y - a.y * b.x), a.x * b.x + a.y * b.y) * 180 / Math.PI;
}

/** How an angle's degrees are written: their size, and the areas they stay inside. With `loose`, those of an angle carried out of the picture go with it. */
export type AngleLabels = { font: number; areas: readonly (Area & { foot?: number })[]; loose?: boolean };

/** The centre of an angle's degrees: outside the angle, clear of the limbs it measures, and inside its picture. */
export function angleLabelAt([first, middle, last]: readonly Point[], { font, areas, loose }: AngleLabels): Point {
  const unit = (point: Point) => { const length = Math.hypot(point.x - middle.x, point.y - middle.y) || 1; return { x: (point.x - middle.x) / length, y: (point.y - middle.y) / length }; };
  const a = unit(first), b = unit(last);
  let out = { x: -a.x - b.x, y: -a.y - b.y };
  // A straight angle has no outside, so its degrees go beside it.
  if (Math.hypot(out.x, out.y) < 1e-6) out = { x: -a.y, y: a.x };
  const length = Math.hypot(out.x, out.y) || 1;
  const at = { x: middle.x + out.x / length * font * 1.6, y: middle.y + out.y / length * font * 1.1 };
  const area = areas[areaOf(middle, areas)];
  if (!area || (loose && areaDistance(middle, area) > font)) return at;
  const clamp = (value: number, start: number, extent: number, margin: number) => Math.max(start + margin, Math.min(start + extent - margin, value));
  return { x: clamp(at.x, area.x, area.width, font * 1.2), y: clamp(at.y, area.y, area.height, font * 0.6) };
}

export type MarkupContext = Pick<CanvasRenderingContext2D,
  'canvas' | 'save' | 'restore' | 'beginPath' | 'moveTo' | 'lineTo' | 'stroke' | 'fill' | 'arc' | 'ellipse' | 'rect' | 'clip' | 'fillRect' | 'closePath' | 'strokeText' | 'fillText' | 'measureText' | 'setLineDash'
> & {
  strokeStyle: CanvasRenderingContext2D['strokeStyle'];
  fillStyle: CanvasRenderingContext2D['fillStyle'];
  lineWidth: number;
  lineCap: CanvasLineCap;
  lineJoin: CanvasLineJoin;
  font: string;
  textBaseline: CanvasTextBaseline;
  textAlign: CanvasTextAlign;
};

const OUTLINE = 'rgba(0, 0, 0, 0.7)';
const DIM = 'rgba(0, 0, 0, 0.6)';
export const markupFont = (pixels: number) => `700 ${pixels}px system-ui, -apple-system, sans-serif`;

function path(context: MarkupContext, shape: Exclude<Shape, { tool: 'text' | 'path' }>, { stroke, font }: { stroke: number; font: number }) {
  context.beginPath();
  if (shape.tool === 'angle') {
    const [first, middle, last] = shape.points;
    context.moveTo(first.x, first.y);
    for (const point of shape.points.slice(1)) context.lineTo(point.x, point.y);
    if (last) {
      const start = Math.atan2(first.y - middle.y, first.x - middle.x);
      const sweep = Math.atan2(last.y - middle.y, last.x - middle.x) - start;
      const radius = Math.min(font * 0.9, ...[first, last].map(point => Math.hypot(point.x - middle.x, point.y - middle.y) / 2));
      context.moveTo(middle.x + radius * Math.cos(start), middle.y + radius * Math.sin(start));
      // The short way round.
      context.arc(middle.x, middle.y, radius, start, start + sweep, Math.sin(sweep) < 0);
    }
    for (const point of shape.points) {
      context.moveTo(point.x + stroke, point.y);
      context.arc(point.x, point.y, stroke, 0, Math.PI * 2);
    }
    return;
  }
  if (shape.tool === 'pen') {
    const [first, ...rest] = shape.points;
    context.moveTo(first.x, first.y);
    // A single tap is a dot.
    if (!rest.length) context.lineTo(first.x + 0.01, first.y);
    for (const point of rest) context.lineTo(point.x, point.y);
    return;
  }
  if (shape.tool === 'ellipse' || shape.tool === 'spotlight') {
    const cx = (shape.from.x + shape.to.x) / 2;
    const cy = (shape.from.y + shape.to.y) / 2;
    context.ellipse(cx, cy, Math.abs(shape.to.x - shape.from.x) / 2, Math.abs(shape.to.y - shape.from.y) / 2, 0, 0, Math.PI * 2);
    return;
  }
  context.moveTo(shape.from.x, shape.from.y);
  context.lineTo(shape.to.x, shape.to.y);
  if (shape.tool === 'arrow') {
    const head = stroke * 5;
    const angle = Math.atan2(shape.to.y - shape.from.y, shape.to.x - shape.from.x);
    for (const side of [-1, 1]) {
      context.moveTo(shape.to.x, shape.to.y);
      context.lineTo(shape.to.x - head * Math.cos(angle + side * Math.PI / 6), shape.to.y - head * Math.sin(angle + side * Math.PI / 6));
    }
  }
}

function write(context: MarkupContext, text: string, at: Point, font: number, colour: string, align: CanvasTextAlign) {
  context.font = markupFont(font);
  context.textBaseline = 'middle';
  context.textAlign = align;
  context.lineWidth = Math.max(2, Math.round(font / 6));
  context.strokeStyle = OUTLINE;
  context.strokeText(text, at.x, at.y);
  context.fillStyle = colour;
  context.fillText(text, at.x, at.y);
}

/**
 * What a path draws besides its line: a ring where it starts and a dot where it
 * ends, each named on the side away from the other, and the vertical line that
 * shows drift, a little longer than the path is high. The names and the line's
 * extra length stay in the path's own picture.
 */
export function pathParts(context: Pick<MarkupContext, 'font' | 'measureText'>, { points, drift }: PathShape, stroke: number, { font: size, areas }: AngleLabels) {
  const first = points[0], last = points[points.length - 1];
  const ring = stroke * 3, dot = stroke * 1.5, font = size * 0.75;
  context.font = markupFont(font);
  const name = (text: string, point: Point, side: -1 | 1) => {
    const area = areas[areaOf(point, areas)];
    const width = context.measureText(text).width;
    const across = (way: number) => point.x + way * (ring + font * 0.4 + width / 2);
    const fits = (way: number) => !area || (across(way) - width / 2 >= area.x && across(way) + width / 2 <= area.x + area.width);
    const way = fits(side) || !fits(-side) ? side : -side;
    // A point outside the picture takes its name with it. One on the strip for the note, such as a foot on the floor, is inside.
    const outside = !area || areaDistance(point, { ...area, height: area.height + (area.foot ?? 0) }) > 0;
    const within = (y: number, margin: number) => outside ? y : Math.max(area.y + margin, Math.min(area.y + area.height - margin, y));
    return { text, way, width, font, x: across(way), y: within(point.y, font * 0.6), within };
  };
  const side = first.x <= last.x ? -1 : 1;
  const names = [name('Start', first, side), ...(points.length > 1 ? [name('End', last, -side as -1 | 1)] : [])];
  // Both on one side, at the edge of the picture: one above the other.
  if (names.length === 2 && names[0].way === names[1].way && Math.abs(names[0].y - names[1].y) < font * 1.2 && Math.abs(names[0].x - names[1].x) < (names[0].width + names[1].width) / 2) {
    const middle = names[0].within((names[0].y + names[1].y) / 2, font * 1.2);
    const down = names[0].y <= names[1].y ? 1 : -1;
    names[0].y = middle - down * font * 0.6;
    names[1].y = middle + down * font * 0.6;
  }
  let guide: [Point, Point] | null = null;
  if (drift) {
    const ys = points.map(point => point.y), top = Math.min(...ys), bottom = Math.max(...ys);
    const area = areas[areaOf(first, areas)];
    const extra = (room: number) => Math.max(0, Math.min(size, room));
    guide = [{ x: first.x, y: top - extra(area ? top - area.y : size) }, { x: first.x, y: bottom + extra(area ? area.y + area.height - bottom : size) }];
  }
  return { ends: [{ at: first, radius: ring }, ...(points.length > 1 ? [{ at: last, radius: dot }] : [])], names, guide };
}

function drawPath(context: MarkupContext, shape: PathShape, { stroke, outline }: { stroke: number; outline: number }, labels: AngleLabels) {
  const { ends: [start, end], names, guide } = pathParts(context, shape, stroke, labels);
  /** Dark first, then the colour over it. */
  const twice = (trace: () => void, width: number) => {
    for (const [colour, lineWidth] of [[OUTLINE, width + outline * 2], [shape.colour, width]] as const) {
      context.beginPath();
      trace();
      context.strokeStyle = colour;
      context.lineWidth = lineWidth;
      context.stroke();
    }
  };
  const circle = ({ at, radius }: typeof start) => { context.moveTo(at.x + radius, at.y); context.arc(at.x, at.y, radius, 0, Math.PI * 2); };
  if (guide) {
    context.setLineDash([stroke * 2, stroke * 3]);
    twice(() => { context.moveTo(guide[0].x, guide[0].y); context.lineTo(guide[1].x, guide[1].y); }, stroke * 0.6);
    context.setLineDash([]);
  }
  if (end) {
    twice(() => shape.points.forEach((point, index) => index ? context.lineTo(point.x, point.y) : context.moveTo(point.x, point.y)), stroke);
    // A circle this small, stroked this wide, is a full dot.
    twice(() => circle({ at: end.at, radius: end.radius / 2 }), end.radius);
  }
  twice(() => circle(start), stroke);
  for (const { text, x, y, font } of names) write(context, text, { x, y }, font, shape.colour, 'center');
}

/** Whether a spotlight lights any of the picture. One carried right out of it by an overlay's top still must not leave the whole picture dark. */
function spotlightReaches({ from, to }: Extract<Shape, { tool: 'spotlight' }>, { width, height }: Size) {
  const off = (a: number, b: number, length: number) => { const middle = (a + b) / 2; return (Math.max(0, Math.min(length, middle)) - middle) / (Math.abs(b - a) / 2 || 1); };
  return Math.hypot(off(from.x, to.x, width), off(from.y, to.y, height)) < 1;
}

/** Dim everything outside every spotlight. It goes under the other marks, so they keep their colours. */
function dim(context: MarkupContext, spotlights: readonly Extract<Shape, { tool: 'spotlight' }>[]) {
  const { width, height } = context.canvas;
  context.save();
  // Each clip leaves out one circle.
  for (const { from, to } of spotlights) {
    context.beginPath();
    context.rect(0, 0, width, height);
    context.ellipse((from.x + to.x) / 2, (from.y + to.y) / 2, Math.abs(to.x - from.x) / 2, Math.abs(to.y - from.y) / 2, 0, 0, Math.PI * 2);
    context.clip('evenodd');
  }
  context.fillStyle = DIM;
  context.fillRect(0, 0, width, height);
  context.restore();
}

/**
 * Draw the shapes over whatever is already on the context (the grabbed frame),
 * in order.
 */
export function drawShapes(context: MarkupContext, shapes: readonly Shape[], size: { width: number; height: number }, labels: AngleLabels = { font: markupScale(size).font, areas: [] }) {
  const { stroke, outline, font } = markupScale(size);
  context.save();
  context.lineCap = 'round';
  context.lineJoin = 'round';
  const spotlights = shapes.filter(shape => shape.tool === 'spotlight').filter(shape => spotlightReaches(shape, context.canvas));
  if (spotlights.length) dim(context, spotlights);
  for (const shape of shapes) {
    if (shape.tool === 'text') {
      write(context, shape.text, shape.at, font * (shape.scale ?? 1), shape.colour, 'left');
      continue;
    }
    if (shape.tool === 'path') { drawPath(context, shape, { stroke, outline }, labels); continue; }
    path(context, shape, { stroke, font });
    context.strokeStyle = OUTLINE;
    context.lineWidth = stroke + outline * 2;
    context.stroke();
    path(context, shape, { stroke, font });
    context.strokeStyle = shape.colour;
    context.lineWidth = stroke;
    context.stroke();
    if (shape.tool === 'angle' && shape.points.length === 3) {
      write(context, `${Math.round(angleDegrees(shape.points))}°`, angleLabelAt(shape.points, labels), labels.font, shape.colour, 'center');
    }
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
 * side, stacked or one over the other (issue #86), drawn on and sent as one
 * still. Each panel is a still grabbed from the client's video or an Exercise's
 * library demo still.
 */
export type CompareLayout = 'side' | 'stacked' | 'overlay';
/** Where one panel sits in the compare still, how much it was resized to fit, and whether it is mirrored there. */
export type PanelPlacement = { x: number; y: number; width: number; height: number; scale: number; flip?: boolean };
export type Size = { width: number; height: number };
/**
 * How the second still lies over the first: how far its middle is from the
 * first's, in the first's pixels, and its size against the largest that fits
 * inside the first.
 */
export type TopStill = { x: number; y: number; scale: number; flip: boolean; opacity: number };
export const TOP_STILL: TopStill = { x: 0, y: 0, scale: 1, flip: false, opacity: 0.5 };
/** What an overlay adds to a compare still's two pictures. `top` is only on the second. The other layouts ignore it, and keep it for the next overlay. */
export type OverlayPanel = { tag?: string; tint?: boolean; top?: TopStill };
export type ComparePanel = Size & OverlayPanel;
/** Told apart by the colour-blind too. */
export const OVERLAY_TINTS = ['#ff8a1f', '#2f9bff'] as const;
export const OVERLAY_TAG_LENGTH = 40;

/** The panels as an overlay first shows them. What was set before stays. */
export function overlayPanels<Panel extends ComparePanel & { timeMs: number | null }>(panels: readonly Panel[]): (Panel & OverlayPanel)[] {
  return panels.map((panel, index) => ({ tint: true, tag: panel.timeMs === null ? 'Demo' : frameTimeLabel(panel.timeMs / 1000), ...(index ? { top: TOP_STILL } : {}), ...panel }));
}
type Area = { x: number; y: number; width: number; height: number };

/**
 * Side by side, both panels share the shorter panel's height; stacked, the
 * narrower panel's width. A panel is shrunk to fit, never enlarged, so the
 * client's frame keeps its own pixels unless the other picture is smaller.
 * A thin dark gap keeps the two apart. An overlay is the first panel at its own
 * size, with the second fitted inside it until the coach moves it.
 */
export function compareGeometry(panels: readonly ComparePanel[], layout: CompareLayout) {
  if (layout === 'overlay') {
    const [{ width, height }, over] = panels;
    const top = over.top ?? TOP_STILL;
    const scale = Math.min(width / over.width, height / over.height) * top.scale;
    const placed = { width: over.width * scale, height: over.height * scale };
    const placements: PanelPlacement[] = [
      { x: 0, y: 0, width, height, scale: 1 },
      { x: width / 2 + top.x - placed.width / 2, y: height / 2 + top.y - placed.height / 2, ...placed, scale, flip: top.flip },
    ];
    return { width, height, placements };
  }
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
export function compareMarkSize(panels: readonly ComparePanel[], layout: CompareLayout): Size {
  return compareGeometry(panels, layout).placements[0];
}

/** The layout whose compare still is closer to square: phone footage (portrait) sits side by side, landscape stacks. */
export function defaultCompareLayout(panels: readonly Size[]): 'side' | 'stacked' {
  const squareness = (layout: CompareLayout) => { const { width, height } = compareGeometry(panels, layout); return Math.abs(Math.log(width / height)); };
  return squareness('side') <= squareness('stacked') ? 'side' : 'stacked';
}

export function mapShape(shape: Shape, move: (point: Point) => Point): Shape {
  if (shape.tool === 'pen' || shape.tool === 'angle') return { ...shape, points: shape.points.map(move) };
  if (shape.tool === 'path') return { ...shape, points: shape.points.map(point => ({ ...point, ...move(point) })) };
  if (shape.tool === 'text') return { ...shape, at: move(shape.at) };
  return { ...shape, from: move(shape.from), to: move(shape.to) };
}
/** The point that says which picture of a compare still a mark is in; an angle belongs to the joint it measures, and a spotlight to its middle, and a path to its start. */
export const anchor = (shape: Shape) => shape.tool === 'angle' ? shape.points[1] : shape.tool === 'spotlight' ? { x: (shape.from.x + shape.to.x) / 2, y: (shape.from.y + shape.to.y) / 2 } : shape.tool === 'pen' || shape.tool === 'path' ? shape.points[0] : shape.tool === 'text' ? shape.at : shape.from;
const areaDistance = (point: Point, area: Area) => Math.hypot(
  Math.max(area.x - point.x, 0, point.x - (area.x + area.width)),
  Math.max(area.y - point.y, 0, point.y - (area.y + area.height)),
);
/** The index of the area a point is in, or the nearest one. */
export function areaOf(point: Point, areas: readonly Area[]) {
  return areas.reduce((best, area, index) => areaDistance(point, area) < areaDistance(point, areas[best]) ? index : best, 0);
}
/** A single still's marks carried into its panel of a compare still. */
export function placeShapes(shapes: readonly Shape[], placement: PanelPlacement) {
  return shapes.map(shape => mapShape(shape, point => ({ x: placement.x + point.x * placement.scale, y: placement.y + point.y * placement.scale })));
}

/** Points traced on the client's video, on a picture of it: a whole still, or a compare still's panel, mirrored if that is. */
export function placePath(points: readonly PathPoint[], video: Size, place: Omit<PanelPlacement, 'scale'>): PathPoint[] {
  return points.map(({ x, y, timeMs }) => {
    const across = x * place.width / video.width;
    return { x: place.flip ? place.x + place.width - across : place.x + across, y: place.y + y * place.height / video.height, timeMs };
  });
}

/** A still as it is drawn on: one picture, or a compare still's two. */
export type MarkedStill = Size & { compare?: { layout: CompareLayout; panels: readonly ComparePanel[] } };
/** What a still's marks are sized for: the still, or a compare still's first panel. */
export const markSize = (still: MarkedStill): Size => still.compare ? compareMarkSize(still.compare.panels, still.compare.layout) : still;
const stillAreas = (still: MarkedStill): Area[] => still.compare && still.compare.layout !== 'overlay' ? compareGeometry(still.compare.panels, still.compare.layout).placements : [{ x: 0, y: 0, width: still.width, height: still.height }];

/**
 * An angle's degrees go in its own picture, clear of the note `drawStill` puts
 * along the bottom. They are a thirtieth of the still's width at least, about
 * 12 pixels on a phone, where two landscape pictures side by side shrink a lot.
 * `foot` is the strip kept for the note.
 */
export function angleLabels(still: MarkedStill): AngleLabels {
  const font = Math.max(markupScale(markSize(still)).font, Math.round(still.width / 30));
  return { font, areas: stillAreas(still).map(area => { const height = Math.min(area.height, still.height - font * 1.4 - area.y); return { ...area, height, foot: area.height - height }; }), loose: still.compare?.layout === 'overlay' };
}

/** The whole degrees of every angle, listed by the picture it is in. In an overlay that is the still it belongs to, however that one is moved, resized or flipped. */
export function stillAngles(shapes: readonly Shape[], still: MarkedStill): number[][] {
  const areas = stillAreas(still);
  const overlay = still.compare?.layout === 'overlay';
  const angles: number[][] = (still.compare?.panels ?? areas).map(() => []);
  for (const shape of shapes) if (shape.tool === 'angle' && shape.points.length === 3) angles[overlay ? shape.panel ?? 0 : areaOf(shape.points[1], areas)].push(Math.round(angleDegrees(shape.points)));
  return angles;
}
/** How far apart a compare still's two angles are, as the shown values read. Null unless each picture has exactly one. */
export function angleDifference(angles: readonly (readonly number[])[]) {
  return angles.length === 2 && angles.every(list => list.length === 1) ? Math.abs(angles[0][0] - angles[1][0]) : null;
}

/**
 * Why the angles in a compare still's two pictures may not be comparable, or
 * null for two frames of one video, whose camera is taken to have stayed put.
 */
export function compareCaution(panels: readonly (ComparePanel & { timeMs: number | null })[], live: boolean, overlay = false) {
  if (panels.some(panel => panel.timeMs === null)) return 'These angles may not be comparable: the demo was seen from another camera.';
  if (overlay && panels[1].top?.flip) return 'These angles may not be comparable: a flipped still shows the other side of the body.';
  const [first, second] = panels.map(panel => panel.width / panel.height);
  if (Math.abs(first - second) > 0.01 * first) return 'These angles may not be comparable: the pictures are different shapes, so the camera moved.';
  return live ? 'These angles may not be comparable: the camera can move during a call.' : null;
}

/**
 * A still's marks as the coach sees them and the client receives them: the
 * shapes, and along the bottom what an angle is, since it depends on where the
 * camera was. The note is shrunk to fit a narrow still. An overlay's stills are
 * named in its top left corner, each beside its tint.
 */
export function drawStill(context: MarkupContext, shapes: readonly Shape[], still: MarkedStill) {
  const labels = angleLabels(still);
  drawShapes(context, shapes, markSize(still), labels);
  if (still.compare?.layout === 'overlay') drawTags(context, still.compare.panels, still);
  const angles = stillAngles(shapes, still);
  const count = angles.flat().length;
  if (!count) return;
  const difference = angleDifference(angles);
  const note = difference !== null ? `Difference in the pictures: ${difference}°` : count > 1 ? 'Angles in the picture' : 'Angle in the picture';
  context.save();
  context.lineJoin = 'round';
  let { font } = labels;
  context.font = markupFont(font);
  font *= Math.min(1, still.width * 0.92 / context.measureText(note).width);
  write(context, note, { x: still.width / 2, y: still.height - font * 0.9 }, font, '#ffffff', 'center');
  context.restore();
}

/** About 15 pixels high on a phone, whichever way the still is turned. A long name is shrunk to fit. */
function drawTags(context: MarkupContext, panels: readonly OverlayPanel[], still: Size) {
  const font = Math.max(12, Math.round(still.width / 26));
  context.save();
  context.lineJoin = 'round';
  let row = 0;
  for (const [index, { tag, tint }] of panels.entries()) {
    const name = tag?.trim();
    if (!name) continue;
    const x = font * 0.6, y = font * (1 + 1.4 * row++);
    const start = tint ? x + font * 1.1 : x;
    if (tint) {
      context.fillStyle = OUTLINE;
      context.fillRect(x - font * 0.1, y - font * 0.5, font, font);
      context.fillStyle = OVERLAY_TINTS[index];
      context.fillRect(x, y - font * 0.4, font * 0.8, font * 0.8);
    }
    context.font = markupFont(font);
    write(context, name, { x: start, y }, font * Math.min(1, (still.width - start - x) / context.measureText(name).width), '#ffffff', 'left');
  }
  context.restore();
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

/** How many frames the video can move on after each point of a path (issue #87). */
export const PATH_STRIDES = [1, 2, 3, 5, 10] as const;
export const PATH_MAX_POINTS = 500;
/**
 * A path from the clicks that traced it, which Undo takes back one by one. A
 * frame has one point: clicked again, as when the coach steps back to correct
 * it or the video has no more frames, the last click counts.
 */
export function tracePoints(clicks: readonly PathPoint[], frameSeconds: number): PathPoint[] {
  const frames = new Map(clicks.map(click => [frameAt(click.timeMs / 1000, frameSeconds), click]));
  return [...frames.values()].sort((a, b) => a.timeMs - b.timeMs);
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
  | { kind: 'play' | 'grab' | 'video' | 'help' | 'loop' | 'delete' | 'moveTop' | 'flipTop' | 'trace' }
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
    case 'Delete': case 'Backspace': return { kind: 'delete' };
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
    case 'm': return { kind: 'moveTop' };
    case 'f': return { kind: 'flipTop' };
    case 't': return { kind: 'trace' };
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
  ] },
  { heading: 'Marks', shortcuts: [
    { keys: ['⌫'], label: 'Delete the selected mark' },
    { keys: ['⇧'], label: 'Hold to keep a line level, upright or at 45°' },
    { keys: ['Esc'], label: 'Let go of a mark' },
    { keys: ['⌘Z', '⇧⌘Z'], label: 'Undo or redo a drawing' },
  ] },
  { heading: 'Overlay', shortcuts: [
    { keys: ['M'], label: 'Adjust the top still, or stop' },
    { keys: ['F'], label: 'Flip the top still' },
  ] },
  { heading: 'Path', video: true, shortcuts: [
    { keys: ['T'], label: 'Trace a path on the video' },
    { keys: ['⌫', '⌘Z'], label: 'Take back its last point' },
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
