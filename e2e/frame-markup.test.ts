import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_FRAME_SECONDS, angleDegrees, angleDifference, angleLabelAt, angleLabels, commitShapes, compareCaution, compareGeometry, compareMarkSize, defaultCompareLayout, drawShapes, drawStill, marksLoop, overlayPanels, pathParts, placePath, placeShapes, TOP_STILL, tracePoints, emptyHistory, frameAt, frameSecondsFrom, frameTimeLabel, isMark, jumpTime, lastFrame, loopDone, loopFrames, markupHotkey, markupScale, MAX_ZOOM, nextStill, NO_LOOP, NO_ZOOM, pinchZoom, redoShapes, setLoopEdge, stepTime, stillAngles, stillInBox, stillPoint, undoShapes, type CompareLayout, type ComparePanel, type Shape, type TopStill,
} from '../src/lib/frameMarkup';
import { carryShapes, handleAt, isAdjusted, isMoved, isSeen, markAt, markHandles, moveMark, moveTop, placedByHand, reshapeMark, resizeTop, snapLine, squareCorner, topHandles } from '../src/lib/markupAdjust';
import { STILL_CONFIRM_RETRY_MS, newStillUpload, restorableStillUpload, stillUploadExpired, type StillUpload } from '../src/lib/stillUploads';

// Issue #289: the rules behind Coach OS frame markup that need no browser.

const red = '#ff2d2d';
/** Ten pixels a letter at the usual label size, whatever the font. */
const ruler = { font: '', measureText: (text: string) => ({ width: text.length * 10 * parseFloat(ruler.font.split(' ')[1]) / 21 }) } as never as Parameters<typeof carryShapes>[0] & { font: string };
const pair = (panels: readonly ComparePanel[], layout: CompareLayout) => ({ ...compareGeometry(panels, layout), compare: { layout, panels } });
/** The marks without which picture each belongs to. */
const unowned = (shapes: readonly Shape[]) => shapes.map(({ panel: _panel, ...shape }) => shape);
const line = (x: number): Shape => ({ tool: 'line', colour: red, from: { x: 0, y: 0 }, to: { x, y: 0 } });

test('undo and redo walk the history, Clear is one undoable step, and a new mark drops the redo branch', () => {
  let history = emptyHistory();
  history = commitShapes(history, [line(10)]);
  history = commitShapes(history, [...history.shapes, line(20)]);
  history = commitShapes(history, []);
  assert.deepEqual(history.shapes, []);
  history = undoShapes(history);
  assert.deepEqual(history.shapes, [line(10), line(20)]);
  history = undoShapes(history);
  assert.deepEqual(history.shapes, [line(10)]);
  history = redoShapes(history);
  assert.deepEqual(history.shapes, [line(10), line(20)]);
  history = commitShapes(undoShapes(history), [line(10), line(30)]);
  assert.deepEqual(history.future, []);
  assert.equal(redoShapes(history), history);
  assert.equal(undoShapes(emptyHistory()).shapes.length, 0);
});

test('stepping lands mid-frame, never before the start or past the last frame', () => {
  const frame = 1 / 30;
  assert.equal(stepTime(0, 1, frame, 2), 1.5 * frame);
  assert.equal(stepTime(1.5 * frame, 1, frame, 2), 2.5 * frame);
  assert.equal(stepTime(2.5 * frame, -1, frame, 2), 1.5 * frame);
  assert.equal(stepTime(1.5 * frame, -1, frame, 2), 0);
  assert.equal(stepTime(0, -1, frame, 2), 0);
  // A paused time that is not mid-frame still moves exactly one frame.
  assert.ok(Math.abs(stepTime(0.5, 1, frame, 2) - 16.5 * frame) < 1e-9);
  assert.ok(stepTime(1.99, 1, frame, 2) <= 2 - frame / 2);
  assert.equal(DEFAULT_FRAME_SECONDS, 1 / 30);
  // Played out, the video still shows its last frame: one step back is the frame before it.
  assert.ok(Math.abs(stepTime(2, -1, frame, 2) - 58.5 * frame) < 1e-9);
  // Sound a little longer than the picture adds no frame; a last frame cut short is still reached.
  assert.deepEqual([2, 2.01, 1.99].map(duration => frameAt(stepTime(1.9, 60, frame, duration), frame)), [59, 59, 59]);
  assert.ok(lastFrame(frame, 1.99).time < 1.99);
});

test('a jump is a whole number of frames, at least one, and stops at both ends', () => {
  const frame = 1 / 30;
  const near = (value: number, expected: number) => assert.ok(Math.abs(value - expected) < 1e-9, `${value} is not ${expected}`);
  near(jumpTime(30.5 * frame, 0.5, frame, 9), 45.5 * frame);
  near(jumpTime(75.5 * frame, -2, frame, 9), 15.5 * frame);
  near(jumpTime(1, 0.5, 1, 9), 2.5);
  assert.equal(jumpTime(0.4, -0.5, frame, 2), 0);
  near(jumpTime(0.4, 2, frame, 2), 59.5 * frame);
});

test('the loop turns on once both ends are set, and an end on the wrong side of the new one is dropped', () => {
  const frame = 1 / 30;
  const started = setLoopEdge(NO_LOOP, 'start', 0.5, frame);
  assert.deepEqual(started, { start: 0.5, end: null, on: false });
  const both = setLoopEdge(started, 'end', 1, frame);
  assert.deepEqual(both, { start: 0.5, end: 1, on: true });
  assert.deepEqual(setLoopEdge(both, 'start', 1.5, frame), { start: 1.5, end: null, on: false });
  assert.deepEqual(setLoopEdge(both, 'end', 0.5, frame), { start: null, end: 0.5, on: false });
});

test('a video opens with its movement marks as the loop, off, and a mark past the end is no edge', () => {
  assert.deepEqual(marksLoop({ startMs: 6200, endMs: 8500 }, 10), { start: 6.2, end: 8.5, on: false });
  assert.deepEqual(marksLoop({ startMs: 6200, endMs: 10_000 }, 9.9996), { start: 6.2, end: 10, on: false });
  assert.deepEqual(marksLoop({ startMs: 6200, endMs: 12_000 }, 10), { start: 6.2, end: null, on: false });
  assert.deepEqual(marksLoop({ startMs: 12_000, endMs: 13_000 }, 10), NO_LOOP);
  assert.deepEqual(marksLoop({ startMs: null, endMs: null }, 10), NO_LOOP);
  assert.deepEqual(marksLoop(null, 10), NO_LOOP);
});

test('the loop goes back once its last frame has had its time on screen, wherever the clock reads', () => {
  const frame = 1 / 30;
  const showing = (index: number, forMs: number) => ({ mediaTime: Math.round(index * frame * 1000) / 1000, forMs });
  // At 0.1× a frame stays up for 333 ms.
  assert.equal(loopDone(19.5 * frame, showing(19, 5000), 20, frame, 0.1), false);
  assert.equal(loopDone(19.5 * frame, showing(20, 200), 20, frame, 0.1), false);
  assert.equal(loopDone(19.5 * frame, showing(20, 260), 20, frame, 0.1), true);
  assert.equal(loopDone(19.5 * frame, showing(21, 0), 20, frame, 0.1), true);
  // Nor does a clock ahead of the picture skip the last frame.
  assert.equal(loopDone(20.99 * frame, showing(19, 40), 20, frame, 1), false);
  // Until a frame is reported, the clock decides.
  assert.equal(loopDone(20.1 * frame, null, 20, frame, 2), false);
  assert.equal(loopDone(20.99 * frame, null, 20, frame, 0.1), true);
});

test('a loop with an end left open runs to the first or last frame of the video', () => {
  const frame = 1 / 30;
  assert.deepEqual(loopFrames({ start: 0.5, end: 15.5 * frame + 0.5, on: true }, frame, 2), { first: 15, last: 30 });
  assert.deepEqual(loopFrames({ ...NO_LOOP, on: true }, frame, 2), { first: 0, last: 59 });
  assert.deepEqual(loopFrames({ ...NO_LOOP, end: 2, on: true }, frame, 1.99), { first: 0, last: 59 });
});

test('shortcuts ignore Cmd, Ctrl and Alt, take Shift only where it is part of the key, and work with Caps Lock', () => {
  for (const key of ['k', ' ', 'ArrowLeft', '?', '1', 'i']) assert.equal(markupHotkey(key, false, true), null, key);
  for (const key of ['K', ' ', 'J', 'P', 'G', 'V', 'ArrowUp']) assert.equal(markupHotkey(key, true, false), null, key);
  assert.deepEqual(markupHotkey('K', false, false), { kind: 'play' });
  assert.deepEqual(markupHotkey('ArrowRight', true, false), { kind: 'jump', seconds: 0.5 });
  assert.deepEqual(markupHotkey('O', true, false), { kind: 'loopGo', edge: 'end' });
  assert.deepEqual(markupHotkey('O', false, false), { kind: 'loopSet', edge: 'end' });
  assert.deepEqual(markupHotkey('9', false, false), { kind: 'tool', index: 8 });
  assert.equal(markupHotkey('0', false, false), null);
});

test('↑ and ↓ walk the stills and stop at either end', () => {
  assert.equal(nextStill([], 'video', 1), null);
  assert.equal(nextStill([100, 200], 'video', 1), 100);
  assert.equal(nextStill([100, 200], 100, 1), 200);
  assert.equal(nextStill([100, 200], 200, 1), 200);
  assert.equal(nextStill([100, 200], 100, -1), 100);
});

test('the frame length is the mean presented-frame gap, snapped to a standard rate, ignoring dropped frames and seeks', () => {
  assert.equal(frameSecondsFrom([]), null);
  // WebM rounds 30 fps to the millisecond: gaps of 33 and 34 ms.
  const webm = [0, 33, 67, 100, 133, 167, 200].map((ms, index) => ({ mediaTime: ms / 1000, presentedFrames: index + 1 }));
  assert.equal(frameSecondsFrom(webm), 1 / 30);
  assert.equal(frameSecondsFrom([0, 17, 33, 50].map((ms, index) => ({ mediaTime: ms / 1000, presentedFrames: index + 1 }))), 1 / 60);
  assert.equal(frameSecondsFrom([0, 1001 / 30000, 2002 / 30000].map((mediaTime, index) => ({ mediaTime, presentedFrames: index + 1 }))), 1 / 29.97);
  // A dropped frame (two presented at once) and a seek back are not gaps.
  assert.equal(frameSecondsFrom([
    { mediaTime: 0, presentedFrames: 1 },
    { mediaTime: 0.1, presentedFrames: 4 },
    { mediaTime: 0.04, presentedFrames: 5 },
  ]), null);
  // An odd rate is kept as measured.
  assert.equal(frameSecondsFrom([{ mediaTime: 0, presentedFrames: 1 }, { mediaTime: 0.1, presentedFrames: 2 }]), 0.1);
});

test('frame times read as m:ss.hh', () => {
  assert.equal(frameTimeLabel(0), '0:00.00');
  assert.equal(frameTimeLabel(1.23), '0:01.23');
  assert.equal(frameTimeLabel(61.5), '1:01.50');
  assert.equal(frameTimeLabel(Number.NaN), '0:00.00');
});

test('marks scale with the still, and a stray click or empty label is not a mark', () => {
  const size = { width: 1080, height: 1920 };
  assert.deepEqual(markupScale(size), { stroke: 7, outline: 4, font: 77 });
  assert.equal(markupScale({ width: 64, height: 48 }).stroke, 2);
  assert.equal(isMark(line(5), size), false);
  assert.equal(isMark(line(50), size), true);
  assert.equal(isMark({ tool: 'text', colour: red, at: { x: 1, y: 1 }, text: '  ' }, size), false);
  assert.equal(isMark({ tool: 'pen', colour: red, points: [{ x: 1, y: 1 }] }, size), true);
});

test('each shape is drawn as a dark outline under its colour; an arrow has a head and text is outlined', () => {
  const calls: string[] = [];
  const context = new Proxy({} as Record<string, unknown>, {
    get: (target, key: string) => key in target ? target[key] : (...args: unknown[]) => { calls.push(`${key}(${args.map(value => typeof value === 'number' ? Math.round(value) : value).join(',')})`); },
    set: (target, key: string, value) => { target[key] = value; if (key === 'strokeStyle' || key === 'fillStyle') calls.push(`${key}=${value}`); return true; },
  });
  drawShapes(context as never, [
    { tool: 'arrow', colour: red, from: { x: 0, y: 0 }, to: { x: 100, y: 0 } },
    { tool: 'text', colour: '#ffffff', at: { x: 10, y: 20 }, text: 'Knee' },
  ], { width: 300, height: 300 });
  const arrowStrokes = calls.filter(call => call === 'stroke()');
  assert.equal(arrowStrokes.length, 2);
  assert.deepEqual(calls.filter(call => call.startsWith('strokeStyle') || call.startsWith('fillStyle')), ['strokeStyle=rgba(0, 0, 0, 0.7)', `strokeStyle=${red}`, 'strokeStyle=rgba(0, 0, 0, 0.7)', 'fillStyle=#ffffff']);
  // Two moveTo/lineTo pairs for the head after the shaft, on each pass.
  assert.equal(calls.filter(call => call.startsWith('moveTo(100,0)')).length, 4);
  assert.ok(calls.includes('strokeText(Knee,10,20)'));
  assert.ok(calls.includes('fillText(Knee,10,20)'));
});

// Issue #293: two pictures in one compare still.

test('a compare still lines two panels up at the smaller common size, side by side or stacked, with a gap', () => {
  const phone = { width: 1080, height: 1920 };
  const demo = { width: 720, height: 960 };
  const side = compareGeometry([phone, demo], 'side');
  // Side by side at the demo's 960 px height: the phone frame shrinks by half, the demo keeps its pixels.
  assert.deepEqual(side.placements, [
    { x: 0, y: 0, width: 540, height: 960, scale: 0.5 },
    { x: 548, y: 0, width: 720, height: 960, scale: 1 },
  ]);
  assert.deepEqual([side.width, side.height], [1268, 960]);
  const stacked = compareGeometry([phone, demo], 'stacked');
  assert.deepEqual(stacked.placements[0], { x: 0, y: 0, width: 720, height: 1280, scale: 720 / 1080 });
  assert.deepEqual(stacked.placements[1], { x: 0, y: 1286, width: 720, height: 960, scale: 1 });
  assert.deepEqual([stacked.width, stacked.height], [720, 2246]);
  // Two frames of the same video are never resized.
  assert.deepEqual(compareGeometry([phone, phone], 'side').placements.map(placement => placement.scale), [1, 1]);
});

test('portrait footage compares side by side and landscape footage stacks', () => {
  assert.equal(defaultCompareLayout([{ width: 1080, height: 1920 }, { width: 1080, height: 1920 }]), 'side');
  assert.equal(defaultCompareLayout([{ width: 1920, height: 1080 }, { width: 1920, height: 1080 }]), 'stacked');
});

test('marks carry into their panel and follow it when the layout changes', () => {
  const size = { width: 100, height: 200 };
  const circle: Shape = { tool: 'ellipse', colour: red, from: { x: 10, y: 20 }, to: { x: 30, y: 40 } };
  const label: Shape = { tool: 'text', colour: red, at: { x: 50, y: 100 }, text: 'Knee' };
  const side = compareGeometry([size, size], 'side');
  const placed = [...placeShapes([circle], side.placements[0]), ...placeShapes([label], side.placements[1])];
  assert.deepEqual(placed[0], circle);
  assert.deepEqual(placed[1], { ...label, at: { x: 152, y: 100 } });
  const move = (shapes: Shape[], from: CompareLayout, to: CompareLayout) => unowned(carryShapes(ruler, shapes, pair([size, size], from), pair([size, size], to)));
  const moved = move(placed, 'side', 'stacked');
  assert.deepEqual(moved[0], circle);
  assert.deepEqual(moved[1], { ...label, at: { x: 50, y: 302 } });
  // And back again, exactly.
  assert.deepEqual(move(moved, 'stacked', 'side'), placed);
  // A freehand line that starts in the gap goes with the nearer panel.
  const pen: Shape = { tool: 'pen', colour: red, points: [{ x: 101, y: 10 }, { x: 140, y: 10 }] };
  assert.deepEqual(move([pen], 'side', 'stacked')[0], { ...pen, points: [{ x: 101, y: 10 }, { x: 140, y: 10 }] });
  // Shrunk panels shrink their marks.
  const half = compareGeometry([{ width: 200, height: 400 }, size], 'side');
  assert.deepEqual(placeShapes([circle], half.placements[0])[0], { ...circle, from: { x: 5, y: 10 }, to: { x: 15, y: 20 } });
});

test('marks on a compare still keep the size they had on the picture alone', () => {
  const phone = { width: 1080, height: 1920 };
  for (const layout of ['side', 'stacked'] as const) assert.deepEqual(markupScale(compareMarkSize([phone, phone], layout)), markupScale(phone));
  // Beside a demo of another shape, the frame's marks keep their size while the frame keeps its pixels.
  const landscapeDemo = { width: 1920, height: 1080 };
  assert.deepEqual(markupScale(compareMarkSize([phone, landscapeDemo], 'stacked')), markupScale(phone));
  // Beside a smaller demo the frame shrinks, and its marks shrink with it.
  const small = compareGeometry([phone, { width: 720, height: 960 }], 'side').placements[0];
  assert.deepEqual(compareMarkSize([phone, { width: 720, height: 960 }], 'side'), small);
  assert.ok(markupScale(small).font < markupScale(phone).font);
});

// Issue #81: angles, and adjusting the marks already on a still.

const angle = (...points: [number, number][]): Shape => ({ tool: 'angle', colour: red, points: points.map(([x, y]) => ({ x, y })) });

test('an angle reads 0°, 90° and 180° at its middle point, either way round, and the same in every compare layout', () => {
  const cases: [Shape, number][] = [
    [angle([100, 50], [50, 50], [90, 50]), 0],
    [angle([50, 10], [50, 50], [90, 50]), 90],
    [angle([90, 50], [50, 50], [50, 10]), 90],
    [angle([10, 50], [50, 50], [90, 50]), 180],
    [angle([10, 10], [50, 50], [90, 90]), 180],
  ];
  // The second picture is twice the first one's size, so it is shrunk by half to fit.
  const panels = [{ width: 100, height: 200 }, { width: 200, height: 400 }];
  for (const [shape, degrees] of cases) {
    assert.ok(Math.abs(angleDegrees((shape as { points: { x: number; y: number }[] }).points) - degrees) < 1e-9);
    let marks: Shape[] = [];
    let from = pair(panels, 'side');
    marks = [...placeShapes([shape], from.placements[0]), ...placeShapes([shape], from.placements[1])];
    for (const layout of ['side', 'stacked', 'overlay', 'side'] as const) {
      const still = pair(panels, layout);
      marks = carryShapes(ruler, marks, from, still);
      from = still;
      assert.deepEqual(stillAngles(marks, still), [[degrees], [degrees]], layout);
    }
  }
});

test('an angle belongs to the picture its middle point is in, and the difference needs exactly one in each', () => {
  const panels = [{ width: 100, height: 200 }, { width: 100, height: 200 }];
  const still = { ...compareGeometry(panels, 'side'), compare: { layout: 'side' as const, panels } };
  // The first point has strayed into the left picture.
  const right = angle([90, 50], [150, 50], [150, 10]), left = angle([10, 50], [50, 50], [90, 90]);
  assert.deepEqual(stillAngles([right, left], still), [[135], [90]]);
  assert.equal(angleDifference([[135], [90]]), 45);
  assert.equal(angleDifference([[135, 20], [90]]), null);
  assert.equal(angleDifference([[], [90]]), null);
  assert.equal(angleDifference([[90]]), null);
  // It moves with the joint it measures.
  const stacked = pair(panels, 'stacked');
  assert.deepEqual(unowned(carryShapes(ruler, [right], still, stacked))[0], angle([-12, 252], [48, 252], [48, 212]));
  // A spotlight goes with its middle, whichever corner it was drawn from.
  const spotlight: Shape = { tool: 'spotlight', colour: red, from: { x: 122, y: 90 }, to: { x: 42, y: 10 } };
  assert.deepEqual(unowned(carryShapes(ruler, [spotlight], still, stacked))[0], spotlight);
});

test("an angle's degrees sit outside it and inside its picture", () => {
  const labels = { font: 10, areas: [{ x: 0, y: 0, width: 98, height: 200 }, { x: 100, y: 0, width: 100, height: 200 }] };
  const points = (shape: Shape) => (shape as { points: { x: number; y: number }[] }).points;
  // Opening down and to the right, so the degrees go up and to the left.
  const label = angleLabelAt(points(angle([190, 100], [150, 100], [150, 140])), labels);
  assert.ok(label.x < 150 && label.y < 100);
  const edge = angleLabelAt(points(angle([140, 5], [102, 5], [102, 60])), labels);
  assert.ok(edge.x >= 112 && edge.y >= 6);
  const straight = angleLabelAt(points(angle([110, 100], [150, 100], [190, 100])), labels);
  assert.equal(straight.x, 150);
  assert.notEqual(straight.y, 100);
  // Low in the picture, they stay above the note along the bottom, and can be picked where they show.
  const still = { width: 320, height: 240 };
  const low = angle([120, 180], [160, 235], [200, 180]);
  const shown = angleLabelAt(points(low), angleLabels(still));
  assert.ok(shown.y + 17 / 2 <= still.height - 17 * 1.4);
  const corner = angle([60, 5], [5, 5], [5, 60]);
  assert.equal(markAt({} as never, [corner], angleLabelAt(points(corner), angleLabels(still)), 0, still), 0);
});

test('the coach is warned about two pictures from different cameras, of different shapes, or from a call', () => {
  const frame = { width: 320, height: 240, timeMs: 83 };
  assert.equal(compareCaution([frame, { ...frame, timeMs: 1016 }], false), null);
  assert.match(compareCaution([frame, { ...frame, timeMs: null }], false)!, /another camera/);
  assert.match(compareCaution([frame, { width: 240, height: 320, timeMs: 1016 }], false)!, /different shapes/);
  assert.match(compareCaution([frame, { width: 640, height: 480, timeMs: 1016 }], true)!, /during a call/);
});

test('Shift keeps a line vertical, horizontal or at 45°, as long as the pointer is far along it', () => {
  const from = { x: 100, y: 100 }, still = { width: 200, height: 160 };
  assert.deepEqual(snapLine(from, { x: 190, y: 112 }, still), { x: 190, y: 100 });
  assert.deepEqual(snapLine(from, { x: 94, y: 20 }, still), { x: 100, y: 20 });
  assert.deepEqual(snapLine(from, { x: 50, y: 160 }, still), { x: 45, y: 155 });
  // It stops at the edge, still at 45°.
  assert.deepEqual(snapLine(from, { x: 200, y: 150 }, still), { x: 160, y: 160 });
  assert.deepEqual(snapLine({ x: 1800, y: 720 }, { x: 400, y: 720 }, { width: 1920, height: 720 }), { x: 400, y: 720 });
  // From a start outside the picture it stops at the far edge, or follows the pointer when it would end outside.
  assert.deepEqual(snapLine({ x: -100, y: 80 }, { x: 310, y: 90 }, { width: 300, height: 240 }), { x: 300, y: 80 });
  assert.deepEqual(snapLine({ x: -100, y: 80 }, { x: 10, y: 140 }, { width: 320, height: 240 }), { x: 10, y: 140 });
  // A spotlight stays a circle, and in the picture.
  assert.deepEqual(squareCorner(from, { x: 60, y: 90 }, still), { x: 60, y: 60 });
  assert.deepEqual(squareCorner(from, { x: 190, y: 110 }, still), { x: 160, y: 160 });
  // One that starts outside runs past the edge rather than leave the picture.
  assert.deepEqual(squareCorner({ x: -100, y: 50 }, { x: 10, y: 60 }, { width: 200, height: 100 }), { x: 10, y: 160 });
});

test('every kind of mark can be picked, moved and reshaped', () => {
  const still = { width: 300, height: 300 };
  const context = ruler;
  const spotlight: Shape = { tool: 'spotlight', colour: red, from: { x: 0, y: 0 }, to: { x: 280, y: 280 } };
  const circle: Shape = { tool: 'ellipse', colour: red, from: { x: 40, y: 40 }, to: { x: 140, y: 140 } };
  const text: Shape = { tool: 'text', colour: red, at: { x: 200, y: 250 }, text: 'Knee' };
  const pen: Shape = { tool: 'pen', colour: red, points: [{ x: 200, y: 20 }, { x: 240, y: 20 }, { x: 240, y: 60 }] };
  const shapes = [spotlight, circle, text, pen, angle([150, 200], [100, 200], [100, 150])];
  const at = (x: number, y: number) => markAt(context, shapes, { x, y }, 8, still);
  assert.equal(at(90, 42), 1);
  // Inside a circle and the spotlight round it, the smaller one.
  assert.equal(at(90, 90), 1);
  assert.equal(at(180, 120), 0);
  assert.equal(at(235, 255), 2);
  assert.equal(at(243, 40), 3);
  assert.equal(at(125, 204), 4);
  assert.equal(at(295, 5), null);

  assert.deepEqual(moveMark(pen, 5, -5), { ...pen, points: [{ x: 205, y: 15 }, { x: 245, y: 15 }, { x: 245, y: 55 }] });
  const drag = (shape: Shape, handle: number, x: number, y: number, snap = false) => reshapeMark(context, shape, handle, { x, y }, still, snap);
  assert.deepEqual(drag(circle, 1, 160, 20), { ...circle, from: { x: 40, y: 20 }, to: { x: 160, y: 140 } });
  assert.deepEqual(drag(pen, 2, 280, 40), { ...pen, points: [{ x: 200, y: 20 }, { x: 280, y: 20 }, { x: 280, y: 40 }] });
  assert.deepEqual(drag(shapes[4], 1, 90, 210), angle([150, 200], [90, 210], [100, 150]));
  assert.deepEqual(drag(line(100), 1, 90, 8, true), line(90));
  assert.deepEqual(markHandles(context, text, still), [{ x: 240, y: 250 }]);
  const wider = drag(text, 0, 280, 250);
  assert.deepEqual(wider, { ...text, scale: 2 });
  assert.deepEqual(markHandles(context, wider, still), [{ x: 280, y: 250 }]);

  // A label running off the right edge is resized from the edge.
  const long: Shape = { ...text, at: { x: 280, y: 250 } };
  assert.deepEqual(markHandles(context, long, still), [{ x: 300, y: 250 }]);
  assert.deepEqual(drag(long, 0, 290, 250), { ...long, scale: 0.75 });
  assert.deepEqual(drag(long, 0, 320, 250), { ...long, scale: 1.5 });
  // Any corner of a spotlight leaves the opposite one where it is.
  assert.deepEqual(drag(spotlight, 3, 80, 260), { ...spotlight, from: { x: 280, y: 0 }, to: { x: 20, y: 260 } });
  // A dot has no size, so its handle moves it.
  const dot: Shape = { tool: 'pen', colour: red, points: [{ x: 50, y: 50 }] };
  assert.deepEqual(drag(dot, 2, 60, 70), { ...dot, points: [{ x: 60, y: 70 }] });
  // An angle cannot be squeezed to nothing, but one a smaller layout has already shrunk can still be moved.
  const small = angle([105, 100], [100, 100], [100, 60]);
  assert.equal(isAdjusted(shapes[4], small, still), false);
  assert.equal(isAdjusted(small, moveMark(small, 10, 0), still), true);
  assert.equal(isAdjusted(small, angle([100, 100], [100, 100], [100, 60]), still), false);
  // Nor can a mark that is partly outside the picture be reshaped out of it: a box can hold the pointer while the circle in it is gone.
  const outside = (tool: 'line' | 'ellipse' | 'spotlight', from: [number, number], to: [number, number]): Shape => ({ tool, colour: red, from: { x: from[0], y: from[1] }, to: { x: to[0], y: to[1] } });
  const keeps = (shape: Shape, handle: number, x: number, y: number, snap = false) => isAdjusted(shape, drag(shape, handle, x, y, snap), still);
  const corner = outside('spotlight', [-160, 298], [20, 118]);
  assert.equal(keeps(corner, 2, 10, 299), false);
  assert.equal(keeps(corner, 2, 60, 100), true);
  assert.equal(keeps(outside('ellipse', [-160, 360], [40, 160]), 2, 10, 290), false);
  assert.equal(keeps(outside('line', [-100, 100], [60, 60]), 1, 30, 10, true), false);
  assert.equal(keeps(outside('line', [-100, 100], [60, 60]), 1, 90, 110, true), true);
  // A move can leave little of a mark in the picture, but not nothing. A dot has no length to lose.
  const clipped = outside('line', [-28, 240], [7, 275]);
  assert.equal(isMoved(clipped, moveMark(clipped, 0, 35), still), false);
  assert.equal(isMoved(clipped, moveMark(clipped, -5, 0), still), true);
  assert.equal(isMoved(dot, moveMark(dot, 5, 5), still), true);

  // A short line's handles leave its middle to move it by, even under a finger.
  const short = line(30);
  assert.equal(handleAt(context, short, { x: 2, y: 0 }, 22, still), 0);
  assert.equal(handleAt(context, short, { x: 15, y: 0 }, 22, still), -1);
});

test('an angle reads at 12 pixels on a phone, even in two landscape pictures side by side', () => {
  const panels = [{ width: 1920, height: 1080 }, { width: 1920, height: 1080 }];
  const still = { ...compareGeometry(panels, 'side'), compare: { layout: 'side' as const, panels } };
  assert.ok(angleLabels(still).font / still.width * 360 >= 11.9);
  // One picture's are the size of its other text.
  assert.equal(angleLabels(panels[0]).font, markupScale(panels[0]).font);
});

// Issue #86: one still over the other.

const phone = { width: 1080, height: 1920 }, landscape = { width: 640, height: 360 };
const over = (panels: readonly ComparePanel[], top: Partial<TopStill>) => pair([panels[0], { ...panels[1], top: { ...TOP_STILL, ...top } }], 'overlay');

test('an overlay is the size of its first still, with the second fitted inside it whatever its size or orientation', () => {
  const upright = over([phone, landscape], {});
  assert.deepEqual([upright.width, upright.height], [1080, 1920]);
  assert.deepEqual(upright.placements[1], { x: 0, y: 656.25, width: 1080, height: 607.5, scale: 1.6875, flip: false });
  assert.deepEqual(over([landscape, phone], {}).placements[1], { x: 218.75, y: 0, width: 202.5, height: 360, scale: 0.1875, flip: false });
  // Marks are the size they are on the first still alone.
  assert.deepEqual(compareMarkSize([phone, landscape], 'overlay'), upright.placements[0]);
});

test('marks stay on their own still through an overlay, moved, resized and flipped with it, and come back exactly', () => {
  const circle: Shape = { tool: 'ellipse', colour: red, from: { x: 10, y: 20 }, to: { x: 30, y: 40 } };
  const label: Shape = { tool: 'text', colour: red, at: { x: 500, y: 100 }, text: 'Knee' };
  const close = (actual: unknown, expected: unknown) => assert.deepEqual(JSON.parse(JSON.stringify(actual), (_key, value) => typeof value === 'number' ? Math.round(value * 1e6) / 1e6 : value), JSON.parse(JSON.stringify(expected), (_key, value) => typeof value === 'number' ? Math.round(value * 1e6) / 1e6 : value));
  for (const panels of [[phone, phone], [phone, landscape], [landscape, phone]]) {
    for (const layout of ['side', 'stacked'] as const) {
      const apart = pair(panels, layout);
      const placed = [...placeShapes([circle], apart.placements[0]), ...placeShapes([circle, label], apart.placements[1])];
      const plain = over(panels, {}), adjusted = over(panels, { x: 40, y: -30, scale: 1.5, flip: true });
      const laid = carryShapes(ruler, placed, apart, plain);
      assert.deepEqual(laid.map(shape => shape.panel), [0, 1, 1]);
      const [first, second] = carryShapes(ruler, laid, plain, adjusted);
      close(first, laid[0]);
      // Flipped, the circle is as far from the second still's right edge as it was from its left.
      const { x, width, scale } = adjusted.placements[1];
      close((second as typeof circle).from.x, x + width - 10 * scale);
      close(unowned(carryShapes(ruler, carryShapes(ruler, laid, plain, adjusted), adjusted, apart)), placed);
    }
  }
});

test('a mark keeps its still from layout to layout until it is moved by hand, and is never carried out of sight unsaid', () => {
  const small = over([phone, phone], { x: 300, y: 500, scale: 0.4 });
  const apart = pair([phone, phone], 'side');
  const drawn: Shape = { tool: 'line', colour: red, from: { x: 700, y: 1500 }, to: { x: 900, y: 1500 } };
  const from = (shape: Shape) => (shape as typeof drawn).from;
  // Drawn on the overlay, it is the first still's.
  const [first] = carryShapes(ruler, [drawn], small, apart);
  assert.deepEqual([first.panel, from(first)], [0, from(drawn)]);
  // The second still's, dragged until it starts well outside that still, comes back to where it was.
  const [placed] = [placedByHand(ruler, { ...drawn, from: { x: 20, y: 1500 }, panel: 1 }, small)];
  assert.equal(placed.panel, 1);
  const [back] = carryShapes(ruler, carryShapes(ruler, [placed], small, apart), apart, small);
  assert.deepEqual([back.panel, Math.round(from(back).x)], [1, 20]);
  // Dragged clear of its still, it is the first's, and stays put when the top still moves away.
  const clear = placedByHand(ruler, { ...moveMark(drawn, -600, -1200), panel: 1 }, small);
  assert.equal(clear.panel, 0);
  assert.deepEqual(carryShapes(ruler, [clear], small, over([phone, phone], { x: 540 })), [clear]);
  // Moved while the two are apart, its place decides.
  assert.equal(placedByHand(ruler, { ...drawn, panel: 1 }, apart).panel, undefined);
  // So it does when a tab from before overlays moved it, and left the owner it had.
  const second = apart.placements[1].x;
  assert.equal(carryShapes(ruler, [{ ...drawn, from: { x: second + 100, y: 300 }, to: { x: second + 300, y: 300 }, panel: 0 }], apart, small)[0].panel, 1);

  // Out of the picture with its still, a mark is known to be out of sight, and a spotlight no longer darkens the picture.
  const spotlight: Shape = { tool: 'spotlight', colour: red, from: { x: 700, y: 100 }, to: { x: 1000, y: 400 }, panel: 1 };
  const plain = over([phone, phone], {}), away = over([phone, phone], { x: 540 });
  const fills = (shape: Shape) => {
    let count = 0;
    drawShapes(new Proxy({ canvas: phone, fillRect: () => { count += 1; } }, { get: (target, key) => key in target ? target[key as keyof typeof target] : () => undefined }) as never, [shape], phone);
    return count;
  };
  assert.deepEqual([isSeen(ruler, spotlight, plain), fills(spotlight)], [true, 1]);
  const [gone] = carryShapes(ruler, [spotlight], plain, away);
  assert.deepEqual([isSeen(ruler, gone, away), fills(gone)], [false, 0]);
  // An angle just past the edge still shows its degrees; far past it, nothing.
  const angle = (x: number): Shape => ({ tool: 'angle', colour: red, points: [{ x: x - 200, y: 600 }, { x, y: 800 }, { x: x - 200, y: 1000 }], panel: 1 });
  assert.deepEqual([-10, -400].map(x => isSeen(ruler, angle(x), away)), [true, false]);
  // A line just past the edge still shows some of its width.
  const upright = (x: number): Shape => ({ tool: 'line', colour: red, from: { x, y: 100 }, to: { x, y: 900 } });
  assert.deepEqual([-1, -20].map(x => isSeen(ruler, upright(x), away)), [true, false]);
});

test('the top still can be moved and resized, and never out of reach', () => {
  const still = over([phone, phone], {});
  assert.deepEqual(moveTop(TOP_STILL, 5000, -20, phone), { ...TOP_STILL, x: 540, y: -20 });
  // A corner dragged half of the way to the middle halves it.
  assert.equal(resizeTop(still, 2, -270, -480).scale, 0.5);
  assert.equal(resizeTop(still, 0, 5000, 5000).scale, 0.2);
  assert.equal(resizeTop(still, 0, -50000, -50000).scale, 5);
  assert.deepEqual(topHandles(over([phone, phone], { scale: 2 }), 8), [{ x: 8, y: 8 }, { x: 1072, y: 8 }, { x: 1072, y: 1912 }, { x: 8, y: 1912 }]);
});

test('an overlay names its stills, and warns when one is flipped', () => {
  const frames = [{ ...landscape, timeMs: 83 }, { ...landscape, timeMs: 1016 }];
  const panels = overlayPanels(frames);
  assert.deepEqual(panels.map(panel => panel.tag), ['0:00.08', '0:01.01']);
  assert.equal(overlayPanels([frames[0], { ...landscape, timeMs: null }])[1].tag, 'Demo');
  // What the coach set before is kept.
  assert.deepEqual(overlayPanels(panels.map(panel => ({ ...panel, tag: '', tint: false }))).map(panel => [panel.tag, panel.tint]), [['', false], ['', false]]);
  const written: string[] = [];
  const context = new Proxy({ canvas: landscape, measureText: () => ({ width: 50 }), fillText: (text: string) => written.push(text) }, { get: (target, key) => key in target ? target[key as keyof typeof target] : () => undefined }) as never;
  drawStill(context, [], { ...landscape, compare: { layout: 'overlay', panels } });
  drawStill(context, [], { ...landscape, compare: { layout: 'side', panels } });
  assert.deepEqual(written, ['0:00.08', '0:01.01']);
  const flipped = [frames[0], { ...frames[1], top: { ...TOP_STILL, flip: true } }];
  assert.match(compareCaution(flipped, false, true)!, /flipped/);
  // Side by side, neither is.
  assert.equal(compareCaution(flipped, false), null);
});

test('two clicks on one spot make no angle, and a flat spotlight is no mark', () => {
  const still = { width: 300, height: 300 };
  assert.equal(isMark(angle([10, 10], [100, 100], [102, 100]), still), false);
  assert.equal(isMark(angle([10, 10], [100, 100]), still), false);
  assert.equal(isMark(angle([10, 10], [100, 100], [10, 10]), still), true);
  assert.equal(isMark({ tool: 'spotlight', colour: red, from: { x: 0, y: 50 }, to: { x: 200, y: 51 } }, still), false);
});

// Issue #87: the way one point travelled, traced through the video.

const path = (points: [number, number, number][], more: Partial<Extract<Shape, { tool: 'path' }>> = {}) => ({ tool: 'path' as const, colour: red, points: points.map(([x, y, timeMs]) => ({ x, y, timeMs })), ...more });

test('each frame has one traced point, the last one clicked, in the order of the video', () => {
  const frame = 1 / 30;
  const click = (index: number, x: number) => ({ x, y: 5, timeMs: Math.round((index + 0.5) * frame * 1000) });
  const clicks = [click(4, 10), click(7, 20), click(10, 30)];
  assert.deepEqual(tracePoints(clicks, frame), clicks);
  // Back to the second frame to correct it, then to one between.
  assert.deepEqual(tracePoints([...clicks, click(7, 22), click(5, 12)], frame).map(point => point.x), [10, 12, 22, 30]);
  // The video has no more frames: another click moves the last point.
  assert.deepEqual(tracePoints([...clicks, click(10, 33)], frame).map(point => point.x), [10, 20, 33]);
});

test('a path is carried, flipped, moved and reshaped with its frame times, and its vertical line stays vertical', () => {
  const travelled = path([[200, 1500, 100], [260, 900, 200], [300, 300, 300]], { drift: true });
  const times = (shape: Shape) => shape.tool === 'path' && shape.points.map(point => point.timeMs);
  const plain = over([phone, phone], {}), flipped = over([phone, phone], { x: 40, y: -20, scale: 0.8, flip: true });
  const top = { ...travelled, panel: 1 as const };
  const [carried] = carryShapes(ruler, [top], plain, flipped) as [typeof top];
  assert.deepEqual(times(carried), [100, 200, 300]);
  // The other way round, and the start is still where it was on its own picture.
  assert.ok(carried.points[0].x > carried.points[2].x);
  const { guide } = pathParts(ruler, carried, 7, angleLabels(flipped));
  assert.equal(guide![0].x, guide![1].x);
  assert.equal(guide![0].x, carried.points[0].x);
  assert.deepEqual(carryShapes(ruler, [carried], flipped, plain).map(shape => times(shape)), [[100, 200, 300]]);
  assert.ok(Math.abs((carryShapes(ruler, [carried], flipped, plain)[0] as typeof top).points[1].x - 260) < 1e-6);
  // Traced on the video, it lands on the mirrored still just as if it had been carried there.
  assert.deepEqual(placePath(travelled.points, phone, flipped.placements[1]).map(({ x, y }) => [x, y].map(value => value.toFixed(3))), carried.points.map(({ x, y }) => [x, y].map(value => value.toFixed(3))));

  assert.deepEqual(reshapeMark(ruler, travelled, 1, { x: 280, y: 910 }, phone, false), { ...travelled, points: [travelled.points[0], { x: 280, y: 910, timeMs: 200 }, travelled.points[2]] });
  assert.deepEqual((moveMark(travelled, 5, -5) as typeof travelled).points[0], { x: 205, y: 1495, timeMs: 100 });
  assert.equal(isMark(path([[1, 1, 0]]), phone), false);
  // A point that never moved can be put back on the one before.
  assert.equal(isAdjusted(path([[50, 50, 0], [90, 50, 33]]), path([[50, 50, 0], [50, 50, 33]]), phone), true);
  // It can be moved, but not out of the picture.
  const stayed = path([[50, 50, 0], [50, 50, 33]]);
  assert.deepEqual([20, -60].map(x => isMoved(stayed, moveMark(stayed, x, 0), phone)), [true, false]);
  // Its vertical line picks it up too, and nothing beside it does.
  assert.equal(markAt(ruler, [travelled], { x: 200, y: 400 }, 10, phone), 0);
  assert.equal(markAt(ruler, [{ ...travelled, drift: false }], { x: 200, y: 400 }, 10, phone), null);
});

test('the names of both ends stay readable and in the picture, and any part of a path that shows counts as seen', () => {
  const labels = angleLabels(phone);
  const names = (points: [number, number, number][]) => pathParts(ruler, path(points), 7, labels).names.map(({ text, x, y, width, font }) => ({ text, left: x - width / 2, right: x + width / 2, top: y - font / 2, bottom: y + font / 2 }));
  // A rep that ends where it began, in the middle and against either edge, or on the floor at the very bottom.
  for (const x of [540, 4, 1076]) for (const y of [2, 900, 1700, 1918]) {
    const [start, end] = names([[x, y, 0], [x, 600, 50], [x, y, 100]]);
    assert.deepEqual([start.text, end.text], ['Start', 'End']);
    assert.ok(start.right <= end.left || end.right <= start.left || start.bottom <= end.top || end.bottom <= start.top, `${x},${y} overlap`);
    for (const name of [start, end]) assert.ok(name.left >= 0 && name.right <= 1080 && name.top >= 0 && name.bottom <= 1920, `${x},${y} leaves the picture`);
  }
  const still = over([phone, phone], {});
  const seen = (shape: Shape) => isSeen(ruler, { ...shape, panel: 1 }, still);
  // Its line is off to the left, but its start, its name or its vertical line reaches into the picture.
  assert.equal(seen(path([[-15, 500, 0], [-90, 900, 50]])), true);
  // A click on that name picks it up.
  const [name] = pathParts(ruler, path([[-15, 500, 0], [-90, 900, 50]]), 7, angleLabels(still)).names;
  assert.ok(name.x > 0);
  assert.equal(markAt(ruler, [{ ...path([[-15, 500, 0], [-90, 900, 50]]), panel: 1 }], name, 10, still), 0);
  assert.equal(seen(path([[-400, 500, 0], [-300, 900, 50]])), false);
  assert.equal(seen(path([[300, 1960, 0], [500, 2100, 50]])), false);
  assert.equal(seen(path([[300, 1960, 0], [500, 2100, 50]], { drift: true })), true);
  // In a stacked pair, the vertical line keeps to its own picture.
  const stacked = pair([phone, phone], 'stacked');
  const { guide } = pathParts(ruler, path([[300, 1000, 0], [320, 1900, 50]], { drift: true }), 7, angleLabels(stacked));
  assert.ok(guide![1].y <= stacked.placements[0].height && guide![0].y < 1000);
});

// Issue #294: the phone layout letterboxes the still in the space it has, and two fingers zoom it.

test('a point on screen lands on the same still pixel whether the still fills its box or is letterboxed in it', () => {
  const still = { width: 270, height: 480 };
  // The Mac: the box is the still's shape, a rounded pixel aside, so the still fills it.
  const mac = { left: 100, top: 50, width: 135, height: 240.4 };
  assert.equal(stillInBox(mac, still).fills, true);
  assert.deepEqual(stillPoint({ x: 100 + 67.5, y: 50 + 120.2 }, mac, still), { x: 135, y: 240 });
  // A phone: a 374×300 box, so the portrait still is 168.75 wide and centred.
  const phone = { left: 8, top: 60, width: 374, height: 300 };
  const fit = stillInBox(phone, still);
  assert.equal(fit.fills, false);
  assert.equal(fit.scaleX, 0.625);
  assert.equal(fit.left, 8 + (374 - 168.75) / 2);
  assert.equal(fit.top, 60);
  assert.deepEqual(stillPoint({ x: fit.left, y: 60 }, phone, still), { x: 0, y: 0 });
  assert.deepEqual(stillPoint({ x: fit.left + 168.75, y: 360 }, phone, still), { x: 270, y: 480 });
  assert.deepEqual(stillPoint({ x: 8 + 187, y: 60 + 150 }, phone, still), { x: 135, y: 240 });
  // A zoomed box is the same box, bigger: the same finger position lands on the same pixel.
  const zoomed = { left: 8 - 374, top: 60 - 300, width: 374 * 3, height: 300 * 3 };
  assert.deepEqual(stillPoint({ x: zoomed.left + 3 * (fit.left - 8 + 100 * 0.625), y: zoomed.top + 3 * 200 * 0.625 }, zoomed, still), { x: 100, y: 200 });
});

test('pinching zooms about the fingers, stays between 1× and the maximum, and never pans the picture off its box', () => {
  const box = { width: 300, height: 400 };
  // Fingers spread from 100 apart to 200 apart around (150, 200): 2×, the middle held still.
  const doubled = pinchZoom(NO_ZOOM, [{ x: 100, y: 200 }, { x: 200, y: 200 }], [{ x: 50, y: 200 }, { x: 250, y: 200 }], box);
  assert.deepEqual(doubled, { scale: 2, x: -150, y: -200 });
  // Moving both fingers pans; the picture point under them follows.
  const panned = pinchZoom(doubled, [{ x: 50, y: 200 }, { x: 250, y: 200 }], [{ x: 20, y: 180 }, { x: 220, y: 180 }], box);
  assert.deepEqual(panned, { scale: 2, x: -180, y: -220 });
  // Panned past the edge, the picture stops at it.
  const edge = pinchZoom(doubled, [{ x: 50, y: 200 }, { x: 250, y: 200 }], [{ x: 400, y: 600 }, { x: 600, y: 600 }], box);
  assert.deepEqual(edge, { scale: 2, x: 0, y: 0 });
  // Pinched in below 1×, it is back to the whole still.
  assert.deepEqual(pinchZoom(doubled, [{ x: 50, y: 200 }, { x: 250, y: 200 }], [{ x: 140, y: 200 }, { x: 160, y: 200 }], box), NO_ZOOM);
  assert.equal(pinchZoom(NO_ZOOM, [{ x: 140, y: 200 }, { x: 160, y: 200 }], [{ x: 0, y: 200 }, { x: 300, y: 200 }], box).scale, MAX_ZOOM);
});

test('after a reload each surface offers only its own client\'s oldest unfinished still upload (#604)', () => {
  const file = new File(['x'], 'still.jpg', { type: 'image/jpeg' });
  const upload = (messageId: string, scope: string, savedAt: number, files = [file]): StillUpload => newStillUpload({ messageId, scope, conversationId: null, files, uploads: [{ position: 0, url: 'https://upload/0' }], landed: [] }, savedAt);
  const messagesA = '/api/client-communication?email=a%40example.com';
  const messagesB = '/api/client-communication?email=b%40example.com';
  const liveA = 'live-session:a@example.com';
  const stored = [upload('live-a', liveA, 3), upload('messages-b', messagesB, 1), upload('messages-a-new', messagesA, 5), upload('messages-a-old', messagesA, 2), upload('empty', messagesA, 0, [])];
  assert.equal(restorableStillUpload(stored, messagesA, 10)?.messageId, 'messages-a-old', 'Messages takes its own client\'s oldest first');
  assert.equal(restorableStillUpload(stored, messagesB, 10)?.messageId, 'messages-b');
  assert.equal(restorableStillUpload(stored, liveA, 10)?.messageId, 'live-a', 'the live tray never takes a Messages upload, or the reverse');
  assert.equal(restorableStillUpload(stored, 'live-session:b@example.com', 10), null, 'another client gets nothing');
});

test('a stored still upload expires with the server\'s 30 minute upload window and is never offered after (#604)', () => {
  const file = new File(['x'], 'still.jpg', { type: 'image/jpeg' });
  const job = { messageId: 'm1', scope: 's', conversationId: null, files: [file], landed: [] };
  const stored = newStillUpload({ ...job, uploads: [{ position: 0, url: 'https://upload/0' }] }, 1_000);
  assert.equal(stored.expiresAt, 1_000 + 30 * 60 * 1000, 'a full window when the server gave no time');
  assert.equal(stillUploadExpired(stored, stored.expiresAt - 1), false);
  assert.equal(stillUploadExpired(stored, stored.expiresAt), true);
  assert.equal(restorableStillUpload([stored], 's', stored.expiresAt - 1)?.messageId, 'm1');
  assert.equal(restorableStillUpload([stored], 's', stored.expiresAt), null);
  // A retried start returns the first start's URLs with less time left: the earliest of the server's times wins.
  const served = newStillUpload({ ...job, uploads: [{ position: 0, url: 'https://upload/0', expiresAt: 9_000 }, { position: 1, url: 'https://upload/1', expiresAt: 5_000 }] }, 1_000);
  assert.equal(served.expiresAt, 5_000);
  // Every image landed: only the confirmation is owed, which the server takes after the window, so the job is kept a day longer.
  const landed = { ...served, landed: [0, 1] };
  assert.equal(stillUploadExpired(landed, 5_000), false);
  assert.equal(stillUploadExpired(landed, 5_000 + STILL_CONFIRM_RETRY_MS - 1), false);
  assert.equal(stillUploadExpired(landed, 5_000 + STILL_CONFIRM_RETRY_MS), true);
});
